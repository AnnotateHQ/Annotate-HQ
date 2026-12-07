"""Granting a role that manages asks for the granter's password; taking access
away does not."""


async def _member_row(owner, slug, user_id):
    members = (await owner.get(f"/api/organizations/{slug}")).json()["members"]
    return next((m for m in members if m["user_id"] == user_id), None)


async def test_making_someone_a_manager_asks_for_the_password(project, make_user, password):
    """Otherwise someone with only a borrowed session could add an account of
    their own as admin, which would outlast the session."""
    owner, slug = project["owner"], project["org"]["slug"]
    person = await make_user("Grant")
    for body in ({}, {"password": "Wrong!passw0rd99"}):
        r = await owner.post(
            f"/api/organizations/{slug}/members",
            {"email": person.email, "role": "manager", **body},
        )
        assert r.status_code == 403, r.text
        assert await _member_row(owner, slug, person.id) is None
    r = await owner.post(
        f"/api/organizations/{slug}/members",
        {"email": person.email, "role": "manager", "password": password},
    )
    assert r.status_code == 201, r.text


async def test_promotion_asks_for_the_password_and_demotion_does_not(
    project, make_user, add_member, password
):
    owner, slug = project["owner"], project["org"]["slug"]
    person = await make_user("Promote")
    await add_member(owner, slug, person, "annotator")
    row = await _member_row(owner, slug, person.id)
    url = f"/api/organizations/{slug}/members/{row['id']}"
    assert (await owner.patch(url, {"role": "admin"})).status_code == 403
    assert (await _member_row(owner, slug, person.id))["role"] == "annotator"
    assert (await owner.patch(url, {"role": "admin", "password": password})).status_code == 200
    # Taking access away does not ask.
    assert (await owner.patch(url, {"role": "manager"})).status_code == 200
    assert (await owner.patch(url, {"role": "annotator"})).status_code == 200


async def test_admin_membership_changes_ask_for_the_password(
    superuser, project, make_user, password
):
    slug = project["org"]["slug"]
    person = await make_user("AdminAdd")
    url = f"/api/admin/organizations/{slug}/members"
    body = {"user_id": person.id, "role": "annotator"}
    assert (await superuser.post(url, body)).status_code == 403
    assert (await superuser.post(url, {**body, "admin_password": password})).status_code == 201
    row = await _member_row(project["owner"], slug, person.id)
    patch_url = f"{url}/{row['id']}"
    assert (await superuser.patch(patch_url, {"role": "manager"})).status_code == 403
    r = await superuser.patch(patch_url, {"role": "manager", "admin_password": password})
    assert r.status_code == 200, r.text


async def test_a_wrong_password_on_a_role_change_is_reported_as_wrong(
    project, make_user, add_member
):
    """The message says the password is wrong, not that the change "requires
    your password", since one was just typed."""
    owner, slug = project["owner"], project["org"]["slug"]
    other = await make_user("Promotee")
    await add_member(owner, slug, other, "annotator")
    members = (await owner.get(f"/api/organizations/{slug}")).json()["members"]
    member = next(m for m in members if m["email"] == other.email)
    r = await owner.patch(
        f"/api/organizations/{slug}/members/{member['id']}",
        {"role": "manager", "password": "not-the-password-1A"},
    )
    assert r.status_code == 403, r.text
    assert "Incorrect password" in r.text
    assert "code" not in r.json()
    r = await owner.patch(f"/api/organizations/{slug}/members/{member['id']}", {"role": "manager"})
    assert r.status_code == 403, r.text
    assert "requires your password" in r.text
    # The page asks for the password on this code, not on the words.
    assert r.json()["code"] == "password_required"
    # Adding someone as manager with a wrong password names the add, not a
    # role change, and adds nobody.
    newcomer = await make_user("Newcomer")
    r = await owner.post(
        f"/api/organizations/{slug}/members",
        {"email": newcomer.email, "role": "manager", "password": "not-the-password-1A"},
    )
    assert r.status_code == 403, r.text
    assert "Incorrect password. The member was not added." in r.text
    members = (await owner.get(f"/api/organizations/{slug}")).json()["members"]
    assert all(m["email"] != newcomer.email for m in members)
