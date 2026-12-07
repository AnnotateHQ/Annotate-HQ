"""The onboarding runbook, exercised end to end.

This is the sequence a fresh production deployment actually goes through:
create the first superuser, create an organization, get colleagues into it, and
hand them working logins. It is written as a test because the runbook is only
as good as its last verification, and the awkward part is not obvious from the
endpoints alone: a person cannot be invited to an organization until an account
for them exists, and in production nobody can create their own.
"""

from src.config import settings
from tests.helpers import issued_earlier, sign_in

STRONG = "Colleague!passw0rd123"
ROTATED = "Rotated!passw0rd456"


# ── The production posture ──


async def test_registration_is_closed_in_production(client, monkeypatch):
    """The default a real deployment runs with: strangers cannot sign themselves up."""
    monkeypatch.setattr(settings, "allow_registration", False)
    r = await client.post(
        "/api/auth/register",
        json={"email": "stranger@example.com", "password": STRONG, "full_name": "Stranger"},
    )
    assert r.status_code == 403
    assert "administrator" in r.json()["detail"].lower()
    # The frontend asks this to decide whether to show the Register link.
    status_r = await client.get("/api/auth/status")
    assert status_r.json()["registration_open"] is False


async def test_you_cannot_invite_someone_who_has_no_account(superuser, client, monkeypatch):
    """The constraint that shapes the whole runbook.

    Invitations resolve an existing account by email; they do not create one and
    do not send anything. With registration closed, that means an administrator
    has to make the account first, or the invitation has nowhere to land.
    """
    monkeypatch.setattr(settings, "allow_registration", False)
    org = (
        await superuser.post("/api/organizations", {"name": "Clinic", "slug": "clinic-a"})
    ).json()
    r = await superuser.post(
        f"/api/organizations/{org['slug']}/members",
        {"email": "nobody@example.com", "role": "annotator"},
    )
    assert r.status_code == 400
    assert "no account uses this email" in r.json()["detail"].lower()


# ── The runbook itself ──


async def test_the_full_onboarding_sequence(superuser, client, monkeypatch, password):
    """Superuser -> organization -> account -> membership -> their own password.

    Mirrors the documented order of operations exactly, with registration closed
    throughout, which is how a real server runs.
    """
    monkeypatch.setattr(settings, "allow_registration", False)

    # 1. The superuser creates the organization and is its owner by construction.
    org = (
        await superuser.post("/api/organizations", {"name": "Demo Clinic", "slug": "demo-clinic"})
    ).json()
    detail = (await superuser.get(f"/api/organizations/{org['slug']}")).json()
    assert detail["my_role"] == "owner"

    # 2. The superuser creates an account for a colleague, choosing an initial
    #    password. This is the only way in while registration is closed.
    created = await superuser.post(
        "/api/admin/users",
        {
            "email": "Ana@Example.com",
            "full_name": "Ana",
            "password": STRONG,
            "admin_password": password,
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["email"] == "ana@example.com"  # normalised, so the invite matches

    # 3. Now the invitation resolves, because the account exists.
    added = await superuser.post(
        f"/api/organizations/{org['slug']}/members",
        {"email": "ana@example.com", "role": "manager", "password": password},
    )
    assert added.status_code == 201, added.text

    # 4. Ana signs in with the password she was given.
    login = await sign_in(client, "ana@example.com", STRONG)
    assert login.status_code == 200, login.text
    # Dated a few seconds back, so that the password change below clearly
    # comes after it: revocation is judged in whole seconds (a JWT's iat).
    first_token = issued_earlier(login.json()["access_token"])
    auth = {"Authorization": f"Bearer {first_token}"}

    # She can see the organization she was added to, with the role she was given.
    mine = (await client.get("/api/organizations", headers=auth)).json()
    assert [(o["slug"], o["my_role"]) for o in mine] == [("demo-clinic", "manager")]

    # 5. She changes the password she did not choose.
    changed = await client.post(
        "/api/auth/me/password",
        json={"current_password": STRONG, "new_password": ROTATED},
        headers=auth,
    )
    assert changed.status_code == 204, changed.text

    # 6. The handover password stops working, and the token issued under it dies
    #    with it, so the administrator who set it cannot keep using the account.
    assert (await sign_in(client, "ana@example.com", STRONG)).status_code == 401
    assert (await client.get("/api/organizations", headers=auth)).status_code == 401

    # 7. The new password works and the membership survived the rotation.
    relogin = await sign_in(client, "ana@example.com", ROTATED)
    assert relogin.status_code == 200
    fresh = {"Authorization": f"Bearer {relogin.json()['access_token']}"}
    assert [o["slug"] for o in (await client.get("/api/organizations", headers=fresh)).json()] == [
        "demo-clinic"
    ]


async def test_the_open_registration_alternative(superuser, client, monkeypatch):
    """The other route: open sign-up briefly, let people register, then close it."""
    monkeypatch.setattr(settings, "allow_registration", True)
    org = (
        await superuser.post("/api/organizations", {"name": "Open Org", "slug": "open-org"})
    ).json()

    signed_up = await client.post(
        "/api/auth/register",
        json={"email": "self@example.com", "password": STRONG, "full_name": "Self"},
    )
    assert signed_up.status_code == 201, signed_up.text

    # They exist now, so the invitation resolves without an admin-set password.
    added = await superuser.post(
        f"/api/organizations/{org['slug']}/members",
        {"email": "self@example.com", "role": "annotator"},
    )
    assert added.status_code == 201, added.text

    # Closing sign-up afterwards does not disturb anyone already in.
    monkeypatch.setattr(settings, "allow_registration", False)
    assert (await sign_in(client, "self@example.com", STRONG)).status_code == 200


# ── Guard rails worth knowing before you rely on them ──


async def test_an_owner_cannot_hand_out_their_own_rank(superuser):
    """You may only grant roles below your own, so owner is not transferable here."""
    org = (await superuser.post("/api/organizations", {"name": "Rank", "slug": "rank-org"})).json()
    await superuser.post(
        "/api/admin/users",
        {"email": "b@example.com", "full_name": "B", "password": STRONG},
    )
    r = await superuser.post(
        f"/api/organizations/{org['slug']}/members",
        {"email": "b@example.com", "role": "owner"},
    )
    assert r.status_code == 400
    assert "owner" in r.json()["detail"].lower()


async def test_only_a_superuser_can_create_accounts(project, make_user, add_member):
    """The account-creation door is superuser-only; an org owner cannot use it."""
    r = await project["owner"].post(
        "/api/admin/users",
        {"email": "c@example.com", "full_name": "C", "password": STRONG},
    )
    assert r.status_code == 403


async def test_a_weak_handover_password_is_refused(superuser):
    """The password an administrator sets must follow the same rules as any other.

    Two layers refuse it, which is worth knowing when reading logs: the schema
    rejects anything under 12 characters (422), and the strength check rejects a
    long password that still lacks an uppercase letter, a lowercase letter or a
    digit (400).
    """
    too_short = await superuser.post(
        "/api/admin/users",
        {"email": "d@example.com", "full_name": "D", "password": "password"},
    )
    assert too_short.status_code == 422

    long_but_simple = await superuser.post(
        "/api/admin/users",
        {"email": "d@example.com", "full_name": "D", "password": "aaaaaaaaaaaaaaa"},
    )
    assert long_but_simple.status_code == 400
    assert "uppercase" in long_but_simple.json()["detail"].lower()


async def test_creating_another_superuser_requires_re_authentication(superuser):
    """Promoting someone to superuser asks for the caller's own password again."""
    r = await superuser.post(
        "/api/admin/users",
        {
            "email": "e@example.com",
            "full_name": "E",
            "password": STRONG,
            "is_superuser": True,
        },
    )
    assert r.status_code in (400, 403)  # refused without the admin's password
