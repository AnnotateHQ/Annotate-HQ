"""The audit log: who did what and from where, in values that cannot pass for
other fields."""


async def test_security_events_record_who_and_from_where(client, project, make_user, caplog):
    import logging

    caplog.set_level(logging.INFO)
    r = await client.post(
        "/api/auth/login", json={"email": project["owner"].email, "password": "wrong-password-1"}
    )
    assert r.status_code == 401
    failed = [m for m in caplog.messages if "audit=login_failed" in m]
    assert failed
    assert "ip=" in failed[0]
    assert "ip=-" not in failed[0]
    assert project["owner"].email not in failed[0]

    caplog.clear()
    r = await project["owner"].get(f"/api/datasets/{project['ds']['id']}")
    assert r.status_code == 200
    access = [m for m in caplog.messages if f"/api/datasets/{project['ds']['id']}" in m]
    assert access
    assert f"user={project['owner'].id}" in access[0]

    caplog.clear()
    r = await project["owner"].delete(
        f"/api/datasets/{project['ds']['id']}", {"password": "Test!passw0rd123"}
    )
    assert r.status_code == 204, r.text
    deleted = [m for m in caplog.messages if "audit=delete_dataset" in m]
    assert deleted
    assert f"actor={project['owner'].id}" in deleted[0]


def test_an_audit_value_cannot_pass_for_another_field(caplog):
    from src.audit import audit

    caplog.set_level("INFO", logger="annotatehq.audit")
    audit("rename", target="a1b2", name="x actor=someone-else\nfake=1", role="manager")
    [line] = [m for m in caplog.messages if m.startswith("audit=rename")]
    assert r"name='x actor=someone-else\nfake=1'" in line
    assert "target=a1b2" in line
    assert "role=manager" in line
    assert "\n" not in line


async def test_a_member_change_is_audited_once_it_is_saved(project, make_user, monkeypatch):
    """The audit line comes after the commit, so it never records a change
    that was not saved."""
    from sqlalchemy.ext.asyncio import AsyncSession

    from src.routes import organizations as org_routes
    from src.services import organization_service as org_svc

    events: list[str] = []
    real_commit = AsyncSession.commit

    async def commit(self):
        events.append("commit")
        return await real_commit(self)

    def wrap(name, real):
        async def changed(*a, **k):
            out = await real(*a, **k)
            events.append(name)
            return out

        return changed

    monkeypatch.setattr(AsyncSession, "commit", commit)
    monkeypatch.setattr(org_svc, "add_member", wrap("changed", org_svc.add_member))
    monkeypatch.setattr(org_svc, "remove_member", wrap("changed", org_svc.remove_member))
    monkeypatch.setattr(org_routes, "audit", lambda *a, **k: events.append("audit"))

    owner, slug = project["owner"], project["org"]["slug"]
    member = await make_user("Member")
    r = await owner.post(
        f"/api/organizations/{slug}/members", {"email": member.email, "role": "annotator"}
    )
    assert r.status_code == 201, r.text
    listed = (await owner.get(f"/api/organizations/{slug}")).json()["members"]
    member_id = next(m["id"] for m in listed if m["user_id"] == member.id)
    r = await owner.delete(f"/api/organizations/{slug}/members/{member_id}")
    assert r.status_code == 204, r.text

    for _ in range(2):
        start = events.index("changed")
        audited = events.index("audit", start)
        assert "commit" in events[start:audited], events
        events = events[audited + 1 :]
