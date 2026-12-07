"""Organization lifecycle + membership management."""


async def _make_org(actor, slug="acme"):
    return await actor.post("/api/organizations", {"name": "Acme", "slug": slug})


async def test_create_org_makes_creator_owner(make_user):
    owner = await make_user("Owner")
    r = await _make_org(owner, slug=f"acme-{owner.id[:8]}")
    assert r.status_code == 201
    slug = r.json()["slug"]
    detail = await owner.get(f"/api/organizations/{slug}")
    assert detail.status_code == 200
    assert detail.json()["my_role"] == "owner"
    assert any(m["user_id"] == owner.id and m["role"] == "owner" for m in detail.json()["members"])


async def test_duplicate_slug_rejected(make_user):
    owner = await make_user("Owner")
    slug = f"dup-{owner.id[:8]}"
    assert (await _make_org(owner, slug)).status_code == 201
    assert (await _make_org(owner, slug)).status_code == 409


async def test_invalid_slug_rejected(make_user):
    owner = await make_user("Owner")
    r = await owner.post("/api/organizations", {"name": "X", "slug": "Has Spaces!"})
    assert r.status_code == 422


async def test_non_member_cannot_view_org(make_user):
    owner = await make_user("Owner")
    slug = f"priv-{owner.id[:8]}"
    await _make_org(owner, slug)
    outsider = await make_user("Outsider")
    assert (await outsider.get(f"/api/organizations/{slug}")).status_code == 403


async def test_list_orgs_includes_my_role(make_user):
    owner = await make_user("Owner")
    await _make_org(owner, slug=f"list-{owner.id[:8]}")
    r = await owner.get("/api/organizations")
    assert r.status_code == 200
    assert all("my_role" in o for o in r.json())


async def test_add_and_remove_member(project, make_user):
    owner, slug = project["owner"], project["org"]["slug"]
    member = await make_user("Member")
    r = await owner.post(
        f"/api/organizations/{slug}/members", {"email": member.email, "role": "annotator"}
    )
    assert r.status_code == 201
    detail = (await owner.get(f"/api/organizations/{slug}")).json()
    row = next(m for m in detail["members"] if m["user_id"] == member.id)
    # remove uses the membership row id
    r = await owner.delete(f"/api/organizations/{slug}/members/{row['id']}")
    assert r.status_code == 204
    detail2 = (await owner.get(f"/api/organizations/{slug}")).json()
    assert all(m["user_id"] != member.id for m in detail2["members"])


async def test_cannot_invite_as_owner(project, make_user):
    owner, slug = project["owner"], project["org"]["slug"]
    member = await make_user("Member")
    r = await owner.post(
        f"/api/organizations/{slug}/members", {"email": member.email, "role": "owner"}
    )
    assert r.status_code == 400  # ownership transfer is a separate operation


async def test_cannot_assign_role_at_or_above_own(project, make_user, password):
    owner, slug = project["owner"], project["org"]["slug"]
    admin = await make_user("Admin")
    other = await make_user("Other")
    # owner can create an admin
    assert (
        await owner.post(
            f"/api/organizations/{slug}/members",
            {"email": admin.email, "role": "admin", "password": password},
        )
    ).status_code == 201
    # an admin cannot create another admin (equal rank)
    r = await admin.post(
        f"/api/organizations/{slug}/members", {"email": other.email, "role": "admin"}
    )
    assert r.status_code == 400


async def test_update_member_role(project, make_user, password):
    owner, slug = project["owner"], project["org"]["slug"]
    member = await make_user("Member")
    await owner.post(
        f"/api/organizations/{slug}/members", {"email": member.email, "role": "annotator"}
    )
    detail = (await owner.get(f"/api/organizations/{slug}")).json()
    row = next(m for m in detail["members"] if m["user_id"] == member.id)
    r = await owner.patch(
        f"/api/organizations/{slug}/members/{row['id']}",
        {"role": "manager", "password": password},
    )
    assert r.status_code == 200
    detail2 = (await owner.get(f"/api/organizations/{slug}")).json()
    assert next(m for m in detail2["members"] if m["user_id"] == member.id)["role"] == "manager"


async def test_plain_member_cannot_add_members(project, make_user, add_member):
    owner, slug = project["owner"], project["org"]["slug"]
    member = await make_user("Member")
    await add_member(owner, slug, member, "annotator")
    victim = await make_user("Victim")
    r = await member.post(
        f"/api/organizations/{slug}/members", {"email": victim.email, "role": "annotator"}
    )
    assert r.status_code == 403


async def test_owner_can_rename_org_slug_stays(project, make_user, add_member):
    """Renaming changes the display name only; the slug (the URL identifier
    everything routes on) never moves, so nothing else breaks."""
    owner, slug = project["owner"], project["org"]["slug"]
    r = await owner.patch(f"/api/organizations/{slug}", {"name": "New Name"})
    assert r.status_code == 200
    detail = (await owner.get(f"/api/organizations/{slug}")).json()
    assert detail["name"] == "New Name"
    assert detail["slug"] == slug

    annotator = await make_user("Ann")
    await add_member(owner, slug, annotator, "annotator")
    r = await annotator.patch(f"/api/organizations/{slug}", {"name": "Nope"})
    assert r.status_code == 403


async def test_the_logo_address_is_not_set_through_the_api(project):
    """Nothing shows an organization's logo, so an address sent for it,
    which nothing checks, is not stored."""
    owner, slug = project["owner"], project["org"]["slug"]
    r = await owner.patch(
        f"/api/organizations/{slug}", {"name": "Renamed", "logo_url": "javascript:alert(1)"}
    )
    assert r.status_code == 200, r.text
    assert r.json()["logo_url"] is None


async def test_member_emails_only_visible_to_roster_managers(project, make_user, add_member):
    """Owner/admin/manager see member emails; annotators and reviewers get names only."""
    owner, slug = project["owner"], project["org"]["slug"]
    annotator = await make_user("Ann")
    manager = await make_user("Mgr")
    await add_member(owner, slug, annotator, "annotator")
    await add_member(owner, slug, manager, "manager")

    for privileged in (owner, manager):
        members = (await privileged.get(f"/api/organizations/{slug}")).json()["members"]
        assert all(m["email"] for m in members)

    members = (await annotator.get(f"/api/organizations/{slug}")).json()["members"]
    assert all(m["email"] is None for m in members)
    assert all(m["full_name"] for m in members)


async def test_owner_deletes_org_with_content(project, make_user, add_member, password):
    """The whole tree (members, workspaces, datasets, samples) goes with the org.
    The ORM leaves the cascade to Postgres rather than setting the children's
    foreign keys to null."""
    owner, slug = project["owner"], project["org"]["slug"]
    member = await make_user("Member")
    await add_member(owner, slug, member, "annotator")
    r = await owner.delete(f"/api/organizations/{slug}", json={"password": password})
    assert r.status_code == 204
    assert (await owner.get(f"/api/organizations/{slug}")).status_code == 404
    # The members' accounts survive; only the membership went away.
    assert (await member.get("/api/auth/me")).status_code == 200


async def test_non_owner_cannot_delete_org(project, make_user, add_member, password):
    owner, slug = project["owner"], project["org"]["slug"]
    manager = await make_user("Manager")
    await add_member(owner, slug, manager, "manager")
    r = await manager.delete(f"/api/organizations/{slug}", json={"password": password})
    assert r.status_code == 403
    assert "owner" in r.json()["detail"].lower()


async def test_deleting_an_org_requires_the_owners_password(project, password):
    """The most destructive request an owner can make, so it asks for the
    password, as a transfer of ownership does. A live session alone would let
    anyone at their unattended browser send it."""
    owner, slug = project["owner"], project["org"]["slug"]
    for body in (None, {"password": "not-my-password"}):
        r = await owner.delete(f"/api/organizations/{slug}", json=body)
        assert r.status_code == 403, r.text
        assert (await owner.get(f"/api/organizations/{slug}")).status_code == 200  # still there
    r = await owner.delete(f"/api/organizations/{slug}", json={"password": password})
    assert r.status_code == 204


async def _member_row(actor, slug, user_id):
    detail = (await actor.get(f"/api/organizations/{slug}")).json()
    return next(m for m in detail["members"] if m["user_id"] == user_id)


async def test_owner_transfers_ownership(project, make_user, add_member, password):
    """New owner gets the owner role; the old owner steps down to admin."""
    owner, slug = project["owner"], project["org"]["slug"]
    successor = await make_user("Successor")
    await add_member(owner, slug, successor, "admin")
    row = await _member_row(owner, slug, successor.id)

    r = await owner.post(
        f"/api/organizations/{slug}/transfer-ownership",
        {"new_owner_member_id": row["id"], "password": password},
    )
    assert r.status_code == 200, r.text
    assert (await _member_row(owner, slug, successor.id))["role"] == "owner"
    assert (await _member_row(owner, slug, owner.id))["role"] == "admin"
    # The new owner now has the owner-only powers.
    r = await owner.delete(f"/api/organizations/{slug}", json={"password": password})
    assert r.status_code == 403


async def test_transfer_requires_correct_password(project, make_user, add_member):
    owner, slug = project["owner"], project["org"]["slug"]
    successor = await make_user("Successor")
    await add_member(owner, slug, successor, "annotator")
    row = await _member_row(owner, slug, successor.id)

    r = await owner.post(
        f"/api/organizations/{slug}/transfer-ownership",
        {"new_owner_member_id": row["id"], "password": "wrong-password"},
    )
    assert r.status_code == 403
    assert (await _member_row(owner, slug, owner.id))["role"] == "owner"


async def test_non_owner_cannot_transfer_ownership(project, make_user, add_member, password):
    owner, slug = project["owner"], project["org"]["slug"]
    admin = await make_user("Admin")
    await add_member(owner, slug, admin, "admin")
    row = await _member_row(owner, slug, admin.id)

    r = await admin.post(
        f"/api/organizations/{slug}/transfer-ownership",
        {"new_owner_member_id": row["id"], "password": password},
    )
    assert r.status_code == 403


async def test_members_are_listed_by_role_then_name(project, make_user, add_member, password):
    """Members are listed by role, then name, so the dataset page's
    "+ annotator" list and Settings > Members are in an order people can
    follow, not the database's."""
    owner, slug = project["owner"], project["org"]["slug"]
    for name, role in [
        ("zoe", "annotator"),
        ("Bruno", "manager"),
        ("adam", "annotator"),
        ("Yves", "admin"),
        ("Carla", "annotator"),
        ("anna", "manager"),
    ]:
        await add_member(owner, slug, await make_user(name), role)

    members = (await owner.get(f"/api/organizations/{slug}")).json()["members"]
    assert [(m["role"], m["full_name"]) for m in members] == [
        ("owner", "Owner"),
        ("admin", "Yves"),
        ("manager", "anna"),
        ("manager", "Bruno"),
        ("annotator", "adam"),
        ("annotator", "Carla"),
        ("annotator", "zoe"),
    ]


# ── Adding a member who has no account ──


async def test_adding_an_email_with_no_account_explains_what_to_do(project):
    r = await project["owner"].post(
        f"/api/organizations/{project['org']['slug']}/members",
        {"email": "nobody-here@example.com", "role": "annotator"},
    )
    assert r.status_code == 400
    assert r.json()["detail"] == (
        "No account uses this email yet. Ask them to register at Annotate HQ first, then add them."
    )


async def test_where_nobody_can_register_the_advice_names_the_administrator(project, monkeypatch):
    """Registration is closed on a server by default, so "Ask them to register"
    would send people to a page that refuses them."""
    from src.config import settings

    monkeypatch.setattr(settings, "allow_registration", False)
    r = await project["owner"].post(
        f"/api/organizations/{project['org']['slug']}/members",
        {"email": "nobody-here@example.com", "role": "annotator"},
    )
    assert r.status_code == 400
    assert r.json()["detail"] == (
        "No account uses this email yet. A platform administrator can create it "
        "(Admin Panel > Create user), then you can add them."
    )
