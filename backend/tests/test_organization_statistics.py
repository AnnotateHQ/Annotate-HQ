"""The statistics page's figures in one request (GET /api/samples/statistics).

Asked dataset by dataset (samples, status durations, time logs: three
requests each), an organization with about forty datasets would go over the
person's request limit on every load. The one request gives the same data
under the same rules as the per-dataset routes: managers see everything,
anyone else the samples they annotate or review and their own time, and blind
samples show the caller's own figures.
"""

import pytest_asyncio


@pytest_asyncio.fixture
async def scene(project, make_user, add_member, make_label):
    """Two workspaces, three datasets; an annotator on one sample of the
    first dataset, which also has a sample nobody is assigned to."""
    owner, org = project["owner"], project["org"]
    a1 = await make_user("Ann One")
    a2 = await make_user("Ann Two")
    for u in (a1, a2):
        await add_member(owner, org["slug"], u, "annotator")
    sid = project["sample"]["id"]
    r = await owner.put(f"/api/samples/{sid}/assignments", {"annotator_ids": [a1.id, a2.id]})
    assert r.status_code == 200, r.text
    ds1 = project["ds"]["id"]
    other = (await owner.post(f"/api/samples?dataset_id={ds1}", {"name": "S2"})).json()
    ws2 = (
        await owner.post(
            f"/api/workspaces?organization_id={org['id']}",
            {"name": "WS2", "slug": f"ws2-{owner.id[:8]}", "kind": "video"},
        )
    ).json()
    ds2 = (await owner.post(f"/api/datasets?workspace_id={ws2['id']}", {"name": "DS2"})).json()
    ds3 = (await owner.post(f"/api/datasets?workspace_id={ws2['id']}", {"name": "DS3"})).json()
    s3 = (await owner.post(f"/api/samples?dataset_id={ds2['id']}", {"name": "S3"})).json()
    label = await make_label(owner, project["ws"]["id"])
    await a1.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 30, "last_frame": 0})
    await a2.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 60, "last_frame": 0})
    for i in range(3):
        r = await a2.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": i,
                "annotation_type": "tag",
                "geometry": {"points": []},
            },
        )
        assert r.status_code == 201, r.text
    return {
        **project,
        "a1": a1,
        "a2": a2,
        "sid": sid,
        "other": other["id"],
        "s3": s3["id"],
        "datasets": [ds1, ds2["id"], ds3["id"]],
    }


async def _stats(actor, org_id):
    return await actor.get(f"/api/samples/statistics?organization_id={org_id}")


async def _per_dataset(actor, dataset_ids):
    """What the three per-dataset routes give, put together."""
    samples, durations, logs = [], {}, []
    for ds in dataset_ids:
        samples += (await actor.get(f"/api/samples?dataset_id={ds}")).json()
        durations[ds] = (await actor.get(f"/api/samples/status-durations?dataset_id={ds}")).json()
        logs += (await actor.get(f"/api/samples/time-logs?dataset_id={ds}")).json()
    return samples, durations, logs


def _by_id(rows):
    return {row["id"]: row for row in rows}


def _hours_rounded(durations):
    # The averages run on until "now", which moves between two requests.
    return {
        ds: {
            "sample_count": d["sample_count"],
            "avg_hours": {k: round(v, 1) for k, v in d["avg_hours"].items()},
        }
        for ds, d in durations.items()
    }


async def test_one_request_gives_a_manager_what_the_per_dataset_routes_give(scene):
    owner, org_id = scene["owner"], scene["org"]["id"]
    r = await _stats(owner, org_id)
    assert r.status_code == 200, r.text
    body = r.json()
    samples, durations, logs = await _per_dataset(owner, scene["datasets"])

    assert sorted(d["id"] for d in body["datasets"]) == sorted(scene["datasets"])
    assert _by_id(body["samples"]) == _by_id(samples)
    assert {scene["sid"], scene["other"], scene["s3"]} == set(_by_id(body["samples"]))
    assert _hours_rounded(body["status_durations"]) == _hours_rounded(durations)
    key = lambda row: (row["sample_id"], row["user_id"])  # noqa: E731
    assert sorted(body["time_logs"], key=key) == sorted(logs, key=key)
    assert {row["user_id"] for row in body["time_logs"]} == {scene["a1"].id, scene["a2"].id}


async def test_an_annotator_gets_their_own_samples_and_time_with_blind_figures(scene):
    a1, org_id = scene["a1"], scene["org"]["id"]
    body = (await _stats(a1, org_id)).json()
    samples, durations, logs = await _per_dataset(a1, scene["datasets"])

    assert list(_by_id(body["samples"])) == [scene["sid"]]
    assert _by_id(body["samples"]) == _by_id(samples)
    # Annotating blind: their own counts and time, not the team's.
    row = body["samples"][0]
    assert row["annotation_counts"] == {}
    assert row["time_spent_seconds"] == 30
    assert [(t["user_id"], t["seconds"]) for t in body["time_logs"]] == [(a1.id, 30)]
    assert body["time_logs"] == logs
    assert _hours_rounded(body["status_durations"]) == _hours_rounded(durations)


async def test_someone_outside_the_organization_is_refused(scene, make_user):
    stranger = await make_user("Stranger")
    r = await _stats(stranger, scene["org"]["id"])
    assert r.status_code == 403


async def test_another_organizations_datasets_are_not_included(scene, make_user):
    outsider = await make_user("Outsider")
    org = (await outsider.post("/api/organizations", {"name": "Other", "slug": "other-o"})).json()
    ws = (
        await outsider.post(
            f"/api/workspaces?organization_id={org['id']}", {"name": "W", "slug": "w-other"}
        )
    ).json()
    await outsider.post(f"/api/datasets?workspace_id={ws['id']}", {"name": "Not yours"})
    body = (await _stats(scene["owner"], scene["org"]["id"])).json()
    assert "Not yours" not in {d["name"] for d in body["datasets"]}


async def test_an_organization_past_the_cap_is_told_to_use_the_export(scene, monkeypatch):
    """The response includes every sample of the organization, so past the cap
    it is refused with a message instead of being built."""
    from src.routes import samples as samples_route

    monkeypatch.setattr(samples_route, "STATISTICS_MAX_SAMPLES", 2)
    r = await _stats(scene["owner"], scene["org"]["id"])
    assert r.status_code == 422
    assert "statistics export" in r.json()["detail"]


async def test_one_workspace_gives_only_its_own_datasets_and_samples(scene):
    owner, org_id = scene["owner"], scene["org"]["id"]
    ws1 = scene["ws"]["id"]
    r = await owner.get(f"/api/samples/statistics?organization_id={org_id}&workspace_id={ws1}")
    assert r.status_code == 200, r.text
    body = r.json()
    samples, durations, logs = await _per_dataset(owner, [scene["datasets"][0]])
    assert [d["id"] for d in body["datasets"]] == [scene["datasets"][0]]
    assert _by_id(body["samples"]) == _by_id(samples)
    assert scene["s3"] not in _by_id(body["samples"])
    assert _hours_rounded(body["status_durations"]) == _hours_rounded(durations)
    key = lambda row: (row["sample_id"], row["user_id"])  # noqa: E731
    assert sorted(body["time_logs"], key=key) == sorted(logs, key=key)


async def test_a_workspace_of_another_organization_gives_nothing(scene, make_user):
    outsider = await make_user("Outsider")
    org = (await outsider.post("/api/organizations", {"name": "Other", "slug": "other-w"})).json()
    ws = (
        await outsider.post(
            f"/api/workspaces?organization_id={org['id']}", {"name": "W", "slug": "w-other-w"}
        )
    ).json()
    await outsider.post(f"/api/datasets?workspace_id={ws['id']}", {"name": "Not yours"})
    r = await scene["owner"].get(
        f"/api/samples/statistics?organization_id={scene['org']['id']}&workspace_id={ws['id']}"
    )
    assert r.status_code == 200, r.text
    assert r.json() == {
        "datasets": [],
        "samples": [],
        "status_durations": {},
        "time_logs": [],
        "status_since": {},
        "work": [],
    }


async def test_a_manager_gets_who_worked_on_what_and_when_each_status_began(scene):
    """For the Current state window: each person's annotations, last frame and
    last work on each sample, and when each sample got its status."""
    owner, org_id, sid = scene["owner"], scene["org"]["id"], scene["sid"]
    await scene["a1"].put(f"/api/samples/{sid}/time", {"time_spent_seconds": 40, "last_frame": 7})
    r = await owner.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200, r.text
    body = (await _stats(owner, org_id)).json()

    work = {(w["sample_id"], w["user_id"]): w for w in body["work"]}
    assert work[(sid, scene["a2"].id)]["annotations"] == 3
    assert work[(sid, scene["a2"].id)]["last_at"]
    assert (sid, scene["a1"].id) not in work  # drew nothing
    logs = {(t["sample_id"], t["user_id"]): t for t in body["time_logs"]}
    assert logs[(sid, scene["a1"].id)]["last_frame"] == 7
    assert logs[(sid, scene["a1"].id)]["last_at"]
    assert set(body["status_since"]) == {sid}


async def test_a_blind_annotator_gets_only_their_own_work_and_dates_of_their_samples(scene):
    a2, org_id, sid = scene["a2"], scene["org"]["id"], scene["sid"]
    await scene["owner"].put(f"/api/samples/{scene['s3']}/status", {"status": "in_progress"})
    await scene["owner"].put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    body = (await _stats(a2, org_id)).json()
    assert [(w["user_id"], w["annotations"]) for w in body["work"]] == [(a2.id, 3)]
    assert {t["user_id"] for t in body["time_logs"]} == {a2.id}
    # Only the samples they are given.
    assert set(body["status_since"]) == {sid}
