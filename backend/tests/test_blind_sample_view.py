"""What a sample tells someone who is annotating it blind.

Blind annotation hides colleagues' annotations, so the sample must not reveal
what they add up to either: counts per type across every annotator, the total
time, and the frame whoever worked last was on. Someone annotating blind is
shown their own figures instead. Who else is assigned stays visible,
deliberately: knowing the names does not bias anyone's annotations.
"""

import pytest_asyncio

GEOM = {"points": []}


def _body(sample_id, label_id, frame=0, kind="tag", **over):
    return {
        "sample_id": sample_id,
        "label_id": label_id,
        "frame_number": frame,
        "annotation_type": kind,
        "geometry": GEOM,
        **over,
    }


@pytest_asyncio.fixture
async def scene(project, make_user, add_member, make_label):
    """The owner (a manager), two annotators and a reviewer on one sample."""
    a1 = await make_user("Ann One")
    a2 = await make_user("Ann Two")
    rev = await make_user("Rev")
    for u in (a1, a2, rev):
        await add_member(project["owner"], project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    r = await project["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text
    label = await make_label(project["owner"], project["ws"]["id"])
    return {**project, "a1": a1, "a2": a2, "rev": rev, "sid": sid, "label": label}


async def _set_status(actor, sid, *statuses):
    for status in statuses:
        r = await actor.put(f"/api/samples/{sid}/status", {"status": status})
        assert r.status_code == 200, r.text


# ── The blind view of a sample ──


async def _draw(actor, sid, label_id, kinds):
    for i, kind in enumerate(kinds):
        r = await actor.post("/api/annotations", _body(sid, label_id, frame=i, kind=kind))
        assert r.status_code == 201, r.text


async def test_a_blind_annotator_sees_only_their_own_counts(scene):
    """Eight polygons drawn, "polygon: 20" on the sample: that difference is
    exactly what blind annotation exists to keep from an annotator."""
    a1, a2, sid, label = scene["a1"], scene["a2"], scene["sid"], scene["label"]
    await _draw(a1, sid, label["id"], ["tag"])
    await _draw(a2, sid, label["id"], ["tag", "tag", "tag"])

    for path in (f"/api/samples/{sid}", "/api/samples/mine", "/api/samples/mine/enriched"):
        body = (await a1.get(path)).json()
        row = body if isinstance(body, dict) else next(s for s in body if s["id"] == sid)
        assert row["annotation_counts"] == {"tag": 1}, path
    listed = (await a1.get(f"/api/samples?dataset_id={scene['ds']['id']}")).json()
    assert listed[0]["annotation_counts"] == {"tag": 1}

    # The people who see every layer see every count.
    for privileged in (scene["rev"], scene["owner"]):
        assert (await privileged.get(f"/api/samples/{sid}")).json()["annotation_counts"] == {
            "tag": 4
        }


async def test_a_blind_annotator_sees_their_own_time_and_position(scene):
    a1, a2, sid = scene["a1"], scene["a2"], scene["sid"]
    mine = await a1.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 30, "last_frame": 5})
    theirs = await a2.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 60, "last_frame": 40})
    assert mine.status_code == theirs.status_code == 200
    # The reply to their own time report gives their own time as the total.
    assert theirs.json() == {"my_seconds": 60, "total_seconds": 60}

    sample = (await a1.get(f"/api/samples/{sid}")).json()
    # Their own half minute, and the frame they were on, which is also where
    # their editor reopens (not where a colleague left off).
    assert (sample["time_spent_seconds"], sample["last_frame"]) == (30, 5)
    enriched = next(
        s for s in (await a1.get("/api/samples/mine/enriched")).json() if s["id"] == sid
    )
    assert (enriched["time_spent_seconds"], enriched["last_frame"]) == (30, 5)

    total = (await scene["owner"].get(f"/api/samples/{sid}")).json()
    assert total["time_spent_seconds"] == 90


async def test_an_annotator_who_has_not_started_sees_zero_not_the_teams_total(scene):
    a1, a2, sid = scene["a1"], scene["a2"], scene["sid"]
    await a2.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 600, "last_frame": 77})
    sample = (await a1.get(f"/api/samples/{sid}")).json()
    assert (sample["time_spent_seconds"], sample["last_frame"]) == (0, 0)
    assert sample["annotation_counts"] == {}


async def test_the_roster_stays_visible_to_annotators(scene):
    """Annotators see who else is on a sample: knowing that biases nothing."""
    sample = (await scene["a1"].get(f"/api/samples/{scene['sid']}")).json()
    assert {entry["user_id"] for entry in sample["assignments"]} == {
        scene["a1"].id,
        scene["a2"].id,
        scene["rev"].id,
    }


async def test_the_dataset_time_table_is_the_managers(scene):
    """Every person's time on every sample is for the people who manage the
    dataset. Anyone else gets their own rows, which is all their statistics
    page needs."""
    a1, a2, sid, ds = scene["a1"], scene["a2"], scene["sid"], scene["ds"]["id"]
    await a1.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 30, "last_frame": 0})
    await a2.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 60, "last_frame": 0})

    own = (await a1.get(f"/api/samples/time-logs?dataset_id={ds}")).json()
    assert [(row["user_id"], row["seconds"]) for row in own] == [(a1.id, 30)]
    everyone = (await scene["owner"].get(f"/api/samples/time-logs?dataset_id={ds}")).json()
    assert {row["user_id"] for row in everyone} == {a1.id, a2.id}
