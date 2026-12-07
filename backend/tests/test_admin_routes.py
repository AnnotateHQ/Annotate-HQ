"""Admin routes: every endpoint is superuser-only, and the dangerous ones have
extra guards. This surface manages accounts and deletes whole organizations, so
a missing check here means account takeover or data loss.
"""

import uuid

import pytest
from sqlalchemy import update

from src.models.review import Review, ReviewComment
from src.models.tracking import TrackedObject
from tests.helpers import PASSWORD


async def test_all_admin_endpoints_reject_regular_users(make_user):
    user = await make_user()
    assert (await user.get("/api/admin/users")).status_code == 403
    assert (
        await user.post(
            "/api/admin/users",
            {"email": "x@example.com", "password": "Test!passw0rd123", "full_name": "X"},
        )
    ).status_code == 403
    assert (await user.patch(f"/api/admin/users/{user.id}", {"full_name": "Y"})).status_code == 403
    assert (await user.delete(f"/api/admin/users/{user.id}")).status_code == 403


async def test_admin_endpoints_reject_anonymous(client):
    assert (await client.get("/api/admin/users")).status_code == 401


async def test_superuser_lists_and_creates_users(superuser, password):
    r = await superuser.get("/api/admin/users")
    assert r.status_code == 200
    page = r.json()
    # Paginated envelope: a page of items plus the platform total.
    assert set(page) == {"items", "total"}
    assert page["total"] >= len(page["items"]) >= 1
    assert any(u["email"] == superuser.email for u in page["items"])

    made = {"email": "made-by-admin@example.com", "password": password, "full_name": "Made"}
    # A new account is a new way in: the acting admin's password is asked for.
    r = await superuser.post("/api/admin/users", made)
    assert r.status_code == 403
    r = await superuser.post("/api/admin/users", {**made, "admin_password": password})
    assert r.status_code == 201
    assert r.json()["email"] == "made-by-admin@example.com"


async def test_superuser_cannot_demote_self(superuser):
    r = await superuser.patch(f"/api/admin/users/{superuser.id}", {"is_superuser": False})
    assert r.status_code == 400


async def test_granting_superuser_requires_reauth(superuser, make_user, password):
    """Granting superuser rights is the highest-stakes action on the platform, so
    it asks the granting admin for their password, both on update and on create."""
    target = await make_user("Target")

    # No password → refused; wrong password → refused; nothing changed.
    for body in (
        {"is_superuser": True},
        {"is_superuser": True, "admin_password": "wrong-password"},
    ):
        r = await superuser.patch(f"/api/admin/users/{target.id}", body)
        assert r.status_code == 403
    users = (await superuser.get("/api/admin/users")).json()["items"]
    assert next(u for u in users if u["id"] == target.id)["is_superuser"] is False

    # Correct password → granted.
    r = await superuser.patch(
        f"/api/admin/users/{target.id}", {"is_superuser": True, "admin_password": password}
    )
    assert r.status_code == 200
    assert r.json()["is_superuser"] is True

    # Revoking it asks too: a borrowed session could otherwise strip every
    # other admin of their rights.
    r = await superuser.patch(f"/api/admin/users/{target.id}", {"is_superuser": False})
    assert r.status_code == 403
    r = await superuser.patch(
        f"/api/admin/users/{target.id}", {"is_superuser": False, "admin_password": password}
    )
    assert r.status_code == 200
    assert r.json()["is_superuser"] is False

    # Creating a superuser account directly also re-authenticates.
    r = await superuser.post(
        "/api/admin/users",
        {
            "email": "newsuper@example.com",
            "password": password,
            "full_name": "NS",
            "is_superuser": True,
        },
    )
    assert r.status_code == 403
    r = await superuser.post(
        "/api/admin/users",
        {
            "email": "newsuper@example.com",
            "password": password,
            "full_name": "NS",
            "is_superuser": True,
            "admin_password": password,
        },
    )
    assert r.status_code == 201
    assert r.json()["is_superuser"] is True


async def test_admin_lists_all_finetune_models_enriched(superuser, make_user, project, monkeypatch):
    """Superusers see every model on the platform, tagged with the workspace and
    org it lives in; regular users are refused."""
    from fastapi.responses import JSONResponse

    from src.services import sam2_gateway

    ws_id = project["ws"]["id"]

    async def fake_get(path, timeout=None):
        return JSONResponse(
            {
                "models": [
                    {"model_id": "m1", "name": "hand v2", "workspace_id": ws_id},
                    {"model_id": "m2", "name": "stray", "workspace_id": "not-a-uuid"},
                ]
            }
        )

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)

    user = await make_user()
    assert (await user.get("/api/admin/finetune-models")).status_code == 403

    r = await superuser.get("/api/admin/finetune-models")
    assert r.status_code == 200
    models = {m["model_id"]: m for m in r.json()["models"]}
    assert models["m1"]["workspace_name"] == project["ws"]["name"]
    assert models["m1"]["organization_name"] == project["org"]["name"]
    assert models["m2"]["workspace_name"] is None


async def test_superuser_deletes_a_user(superuser, make_user, password):
    victim = await make_user("Victim")
    # Deleting an account requires the superuser to re-enter their own password.
    r = await superuser.delete(f"/api/admin/users/{victim.id}")
    assert r.status_code == 422  # no password supplied
    r = await superuser._client.request(
        "DELETE",
        f"/api/admin/users/{victim.id}",
        json={"admin_password": password},
        headers=superuser._h,
    )
    assert r.status_code == 204
    # The deleted user's token no longer works.
    assert (await victim.get("/api/auth/me")).status_code == 401


async def test_an_account_with_annotations_is_deactivated_not_deleted(
    superuser, project, make_user, add_member, make_label, password
):
    """Deleting the account would leave its annotations with no owner, and
    unowned annotations are shown to every annotator on the sample and replaced
    by the next one who saves. So a departure would break blind annotation and
    lose the departed person's work in one go."""
    owner = project["owner"]
    author = await make_user("Author")
    await add_member(owner, project["org"]["slug"], author, "annotator")
    sid = project["sample"]["id"]
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [author.id], "reviewer_ids": []}
    )
    label = await make_label(owner, project["ws"]["id"])
    drawn = await author.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "tag",
            "geometry": {"points": []},
        },
    )
    assert drawn.status_code == 201, drawn.text

    r = await superuser.delete(f"/api/admin/users/{author.id}", json={"admin_password": password})
    assert r.status_code == 409
    assert "Deactivate" in r.json()["detail"]

    # Deactivation is the way out: the account can no longer sign in, and its
    # work stays attributed to it.
    r = await superuser.patch(
        f"/api/admin/users/{author.id}", {"is_active": False, "admin_password": password}
    )
    assert r.status_code == 200
    assert (await author.get("/api/auth/me")).status_code == 401
    kept = (await owner.get(f"/api/annotations/{drawn.json()['id']}")).json()
    assert kept["created_by_id"] == author.id


async def test_admin_org_delete_requires_password_reauth(superuser, project, password):
    slug = project["org"]["slug"]
    # Wrong password: refused, org still there.
    r = await superuser._client.request(
        "DELETE",
        f"/api/admin/organizations/{slug}",
        json={"admin_password": "not-the-password"},
        headers=superuser._h,
    )
    assert r.status_code in (400, 401, 403)
    assert (await project["owner"].get(f"/api/organizations/{slug}")).status_code == 200
    # Correct password: gone.
    r = await superuser._client.request(
        "DELETE",
        f"/api/admin/organizations/{slug}",
        json={"admin_password": password},
        headers=superuser._h,
    )
    assert r.status_code == 204
    assert (await project["owner"].get(f"/api/organizations/{slug}")).status_code == 404


async def test_an_account_with_review_work_is_deactivated_not_deleted(
    superuser, password, project, make_user, add_member
):
    """Verdicts, issues and comments are a reviewer's work, as annotations are
    an annotator's. Deleting the account would leave them all without an author."""
    owner, sid = project["owner"], project["sample"]["id"]
    reviewer = await make_user("Reviewer")
    await add_member(owner, project["org"]["slug"], reviewer, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [], "reviewer_ids": [reviewer.id]}
    )
    issue = await reviewer.post("/api/reviews", {"sample_id": sid, "text": "Boundary is off"})
    assert issue.status_code == 201, issue.text

    r = await superuser.delete(f"/api/admin/users/{reviewer.id}", json={"admin_password": password})
    assert r.status_code == 409, r.text
    assert "issue" in r.json()["detail"]


async def test_an_account_with_only_tracked_objects_is_deactivated_not_deleted(
    superuser, password, project, make_user, make_label, db_session
):
    """Tracked shapes not added yet are seen only by their object's owner."""
    tracker = await make_user("Tracker")
    label = await make_label(project["owner"], project["ws"]["id"])
    db_session.add(
        TrackedObject(
            sample_id=uuid.UUID(project["sample"]["id"]),
            owner_id=uuid.UUID(tracker.id),
            label_id=uuid.UUID(label["id"]),
            number=1,
            start_frame=0,
        )
    )
    await db_session.commit()

    r = await superuser.delete(f"/api/admin/users/{tracker.id}", json={"admin_password": password})
    assert r.status_code == 409, r.text
    assert "1 tracked object(s)" in r.json()["detail"]


async def test_an_account_with_no_work_can_still_be_deleted(superuser, password, make_user):
    empty = await make_user("Mistaken Invite")
    r = await superuser.delete(f"/api/admin/users/{empty.id}", json={"admin_password": password})
    assert r.status_code in (200, 204), r.text


async def test_an_issue_thread_without_an_author_still_loads(
    project, make_user, add_member, db_session
):
    """Issues and comments can have an empty author link (ON DELETE SET NULL,
    for accounts deleted before the rule above). The sample's issue list still
    loads and validates for them."""
    owner, sid = project["owner"], project["sample"]["id"]
    reviewer = await make_user("Departing Reviewer")
    await add_member(owner, project["org"]["slug"], reviewer, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [], "reviewer_ids": [reviewer.id]}
    )
    issue = await reviewer.post("/api/reviews", {"sample_id": sid, "text": "Boundary is off"})
    assert issue.status_code == 201, issue.text
    rid = issue.json()["id"]
    assert (
        await reviewer.post(f"/api/reviews/{rid}/comments", {"text": "frame 12"})
    ).status_code == 201

    await db_session.execute(update(Review).where(Review.id == rid).values(created_by_id=None))
    await db_session.execute(
        update(ReviewComment).where(ReviewComment.review_id == rid).values(user_id=None)
    )
    await db_session.commit()

    listed = await owner.get(f"/api/reviews?sample_id={sid}")
    assert listed.status_code == 200, listed.text
    [kept] = listed.json()
    assert kept["created_by_id"] is None
    assert kept["created_by_name"] is None
    assert [c["user_id"] for c in kept["comments"]] == [None, None]
    assert (await owner.get(f"/api/reviews/{rid}")).status_code == 200


@pytest.mark.parametrize(
    "change",
    [{"new_password": "Takeover!passw0rd9"}, {"email": "attacker@example.com"}],
    ids=["password", "email"],
)
async def test_a_superuser_cannot_change_their_own_login_through_the_admin_route(superuser, change):
    """The account page asks for the current password before either change, so
    the admin route refuses both for the caller's own account. Otherwise a
    borrowed superuser session could take over the account."""
    me = (await superuser.get("/api/auth/me")).json()
    r = await superuser.patch(f"/api/admin/users/{me['id']}", change)
    assert r.status_code == 400, r.text
    assert "account page" in r.json()["detail"]


async def test_saving_your_own_row_unchanged_still_works(superuser):
    """The edit dialog always sends the email; an unchanged one is not a change."""
    me = (await superuser.get("/api/auth/me")).json()
    r = await superuser.patch(
        f"/api/admin/users/{me['id']}", {"email": me["email"], "full_name": "Renamed Admin"}
    )
    assert r.status_code == 200, r.text


async def test_two_simultaneous_admin_adds_of_one_person_give_one_member(
    superuser, project, make_user, password
):
    """Both requests pass the "already a member?" check before either writes,
    and the database's unique constraint then refuses the second. That refusal
    is answered with the same 409 a plain duplicate gets."""
    import asyncio

    person = await make_user("Twice")
    slug = project["org"]["slug"]
    body = {"user_id": person.id, "role": "annotator", "admin_password": password}
    first, second = await asyncio.gather(
        superuser.post(f"/api/admin/organizations/{slug}/members", body),
        superuser.post(f"/api/admin/organizations/{slug}/members", body),
    )
    assert sorted([first.status_code, second.status_code]) == [201, 409], (first.text, second.text)


@pytest.mark.parametrize(
    "change",
    [
        {"new_password": "Takeover!passw0rd9"},
        {"email": "taken-over@example.com"},
        {"is_active": False},
    ],
    ids=["password", "email", "deactivate"],
)
async def test_changing_someones_access_needs_the_admins_password(
    superuser, make_user, password, change
):
    """A new password or email hands the account to whoever chose them, and
    deactivation locks its owner out, so each asks for the admin's password."""
    target = await make_user("Target")
    for refused in (change, {**change, "admin_password": "wrong-password"}):
        r = await superuser.patch(f"/api/admin/users/{target.id}", refused)
        assert r.status_code == 403, r.text
    # Nothing changed: the account still signs in with its own password.
    assert (await target.get("/api/auth/me")).status_code == 200

    r = await superuser.patch(
        f"/api/admin/users/{target.id}", {**change, "admin_password": password}
    )
    assert r.status_code == 200, r.text


async def test_renaming_needs_no_password_but_reactivating_does(superuser, make_user, password):
    target = await make_user("Renamed")
    r = await superuser.patch(f"/api/admin/users/{target.id}", {"full_name": "New Name"})
    assert r.status_code == 200, r.text
    await superuser.patch(
        f"/api/admin/users/{target.id}", {"is_active": False, "admin_password": password}
    )
    # Reactivating gives sign-in back to whoever knows that account's password.
    r = await superuser.patch(f"/api/admin/users/{target.id}", {"is_active": True})
    assert r.status_code == 403, r.text
    r = await superuser.patch(
        f"/api/admin/users/{target.id}", {"is_active": True, "admin_password": password}
    )
    assert r.status_code == 200
    assert r.json()["is_active"] is True
    # The edit dialog sends the unchanged email back every time.
    r = await superuser.patch(
        f"/api/admin/users/{target.id}", {"email": target.email, "full_name": "Again"}
    )
    assert r.status_code == 200, r.text


# ── Transfer of an organization's ownership by the platform administrator ──


async def _roles(actor, slug):
    org = (await actor.get(f"/api/organizations/{slug}")).json()
    return {m["user_id"]: m["role"] for m in org["members"]}


async def test_the_platform_administrator_can_make_a_member_owner(
    superuser, project, make_user, add_member, password
):
    """Besides the owner, the platform administrator may transfer an
    organization's ownership, so an organization whose owner has left can get
    a new one."""
    owner, slug = project["owner"], project["org"]["slug"]
    admin = await make_user("Org Admin")
    await add_member(owner, slug, admin, "admin")
    url = f"/api/admin/organizations/{slug}/transfer-ownership"

    for refused in ({}, {"admin_password": "wrong-password"}):
        r = await superuser.post(url, {"new_owner_id": admin.id, **refused})
        assert r.status_code == 403, r.text
    assert (
        await owner.post(url, {"new_owner_id": admin.id, "admin_password": password})
    ).status_code == 403

    r = await superuser.post(url, {"new_owner_id": admin.id, "admin_password": password})
    assert r.status_code == 200, r.text
    roles = await _roles(admin, slug)
    assert roles[admin.id] == "owner"
    assert roles[owner.id] == "admin"
    assert list(roles.values()).count("owner") == 1


async def test_only_a_member_can_be_made_owner(superuser, project, make_user, password):
    stranger = await make_user("Stranger")
    slug = project["org"]["slug"]
    r = await superuser.post(
        f"/api/admin/organizations/{slug}/transfer-ownership",
        {"new_owner_id": stranger.id, "admin_password": password},
    )
    assert r.status_code == 400
    assert "not a member" in r.json()["detail"]
    r = await superuser.post(
        "/api/admin/organizations/no-such-org/transfer-ownership",
        {"new_owner_id": stranger.id, "admin_password": password},
    )
    assert r.status_code == 404


async def test_an_organization_whose_owner_is_gone_gets_a_new_one(
    superuser, project, make_user, add_member, password, db_session
):
    from sqlalchemy import delete

    from src.models.organization import MemberRole, OrganizationMember

    owner, slug = project["owner"], project["org"]["slug"]
    admin = await make_user("Org Admin")
    await add_member(owner, slug, admin, "admin")
    await db_session.execute(
        delete(OrganizationMember).where(OrganizationMember.role == MemberRole.owner)
    )
    await db_session.commit()

    r = await superuser.post(
        f"/api/admin/organizations/{slug}/transfer-ownership",
        {"new_owner_id": admin.id, "admin_password": password},
    )
    assert r.status_code == 200, r.text
    assert await _roles(admin, slug) == {admin.id: "owner"}


async def test_a_weak_new_password_is_reported_before_the_admins_password_is_checked(
    superuser, make_user
):
    """Edit user checks the new password's strength before the admin's password,
    as Create user does. A weak new password is reported even when the admin's
    password is mistyped, and the attempt does not use up one of the five
    password tries."""
    target = await make_user("Target")
    r = await superuser.patch(
        f"/api/admin/users/{target.id}",
        {"new_password": "alllowercaseletters", "admin_password": "WrongAdminPass1"},
    )
    assert r.status_code == 400, r.text
    assert "Password must" in r.json()["detail"]


# ── Accounts that own an organization; searching the admin lists ──


async def test_an_account_that_owns_an_organization_is_not_deleted(superuser, make_user):
    owner = await make_user("Owner")
    r = await owner.post("/api/organizations", {"name": "Kept", "slug": f"kept-{owner.id[:8]}"})
    assert r.status_code == 201
    r = await superuser.delete(f"/api/admin/users/{owner.id}", json={"admin_password": PASSWORD})
    assert r.status_code == 409, r.text
    assert "owns 1 organization" in r.json()["detail"]


async def test_admin_user_search_matches_email_or_name_and_counts_what_it_found(
    superuser, make_user
):
    quarterly = await make_user("Quarterly Report")
    under = await make_user("Under_score")
    await make_user("Underxscore")
    percent = await make_user("100% Sure")

    async def search(q, **extra):
        r = await superuser.get("/api/admin/users", params={"q": q, **extra})
        assert r.status_code == 200, r.text
        return r.json()

    found = await search("QUARTER")
    assert [u["id"] for u in found["items"]] == [quarterly.id]
    assert found["total"] == 1
    # By email, in other capitals; its "_" is a character, not a wildcard.
    found = await search(under.email.upper())
    assert [u["id"] for u in found["items"]] == [under.id]
    assert found["total"] == 1
    # "_" and "%" in a search are themselves, not wildcards.
    found = await search("r_s")
    assert [u["id"] for u in found["items"]] == [under.id]
    found = await search("%")
    assert [u["id"] for u in found["items"]] == [percent.id]
    assert found["total"] == 1
    # The total counts the matches, not the page.
    found = await search("score", limit=1)
    assert len(found["items"]) == 1
    assert found["total"] == 2
    # No search, or an empty one: everyone (the superuser and four more).
    for q in (None, "  "):
        r = await superuser.get("/api/admin/users", params={"q": q} if q else {})
        assert r.json()["total"] == 5


async def test_admin_organization_search_matches_name_or_slug(superuser, make_user):
    a, b = await make_user("A"), await make_user("B")
    north = (
        await a.post("/api/organizations", {"name": "Northwind Clinic", "slug": "nw-c"})
    ).json()
    south = (await b.post("/api/organizations", {"name": "Southwind Lab", "slug": "sw-lab"})).json()

    async def search(q, **extra):
        r = await superuser.get("/api/admin/organizations", params={"q": q, **extra})
        assert r.status_code == 200, r.text
        return r.json()

    found = await search("WIND")
    assert {o["id"] for o in found["items"]} == {north["id"], south["id"]}
    assert found["total"] == 2
    found = await search("nw-")  # the slug alone
    assert [o["id"] for o in found["items"]] == [north["id"]]
    assert found["total"] == 1
    found = await search("wind", limit=1)
    assert len(found["items"]) == 1
    assert found["total"] == 2
    assert (await search("%"))["total"] == 0


async def test_admin_organizations_of_one_member_with_their_role(superuser, make_user, add_member):
    """The Assign dialog asks for one person's organizations instead of
    reading every organization, 500 at a time, to find them."""
    a, b, person = await make_user("A"), await make_user("B"), await make_user("Person")
    north = (await a.post("/api/organizations", {"name": "North", "slug": "north-1"})).json()
    await a.post("/api/organizations", {"name": "Elsewhere", "slug": "elsewhere-1"})
    south = (await b.post("/api/organizations", {"name": "South", "slug": "south-1"})).json()
    await add_member(a, north["slug"], person, "annotator")
    await add_member(b, south["slug"], person, "manager")

    async def listing(**params):
        r = await superuser.get("/api/admin/organizations", params=params)
        assert r.status_code == 200, r.text
        return r.json()

    found = await listing(member_id=person.id)
    assert {o["id"]: o["member_role"] for o in found["items"]} == {
        north["id"]: "annotator",
        south["id"]: "manager",
    }
    assert found["total"] == 2
    # Combined with a search, and paged: the total counts what both keep.
    found = await listing(member_id=person.id, q="SOUTH")
    assert [o["id"] for o in found["items"]] == [south["id"]]
    assert found["total"] == 1
    found = await listing(member_id=person.id, limit=1)
    assert len(found["items"]) == 1
    assert found["total"] == 2
    # Without it, every organization, and no member_role.
    found = await listing()
    assert found["total"] == 3
    assert all(o["member_role"] is None for o in found["items"])
    assert (await listing(member_id=str(uuid.uuid4())))["total"] == 0


async def test_two_admin_edits_giving_one_address_at_once_answer_200_and_409(
    superuser, make_user, password
):
    """Both can pass the route's check before either is saved; the database
    keeps one address on one account, and the second edit is told why."""
    import asyncio

    for _ in range(3):
        a, b = await make_user("A"), await make_user("B")
        new = f"same{uuid.uuid4().hex[:6]}@example.com"
        ra, rb = await asyncio.gather(
            superuser.patch(f"/api/admin/users/{a.id}", {"email": new, "admin_password": password}),
            superuser.patch(f"/api/admin/users/{b.id}", {"email": new, "admin_password": password}),
        )
        assert sorted([ra.status_code, rb.status_code]) == [200, 409], (ra.text, rb.text)
