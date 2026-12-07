"""Each annotator marks their own part done, and a sample is complete once every
annotator is."""


async def _three(project, make_user, add_member):
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    a1, a2, a3, rev = [await make_user(n) for n in ("A1", "A2", "A3", "R")]
    for p in (a1, a2, a3, rev):
        await add_member(owner, slug, p, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text
    assert (
        await a1.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    ).status_code == 200
    return owner, a1, a2, a3, rev, sid


def _done(sample):
    return {
        a["user_id"]
        for a in sample["assignments"]
        if a["role"] == "annotator" and a["completed_at"]
    }


async def test_a_sample_is_complete_once_every_annotator_is(project, make_user, add_member):
    """If the first annotator to press Mark Complete completed the sample for
    everyone, the review (which locks their work) could start while the
    others were still drawing."""
    owner, a1, a2, _a3, rev, sid = await _three(project, make_user, add_member)
    r = await a1.put(f"/api/samples/{sid}/status", {"status": "completed"})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "in_progress"
    assert _done(r.json()) == {a1.id}
    # Nobody moves it on meanwhile: not the reviewer, not a manager.
    assert (await rev.put(f"/api/samples/{sid}/status", {"status": "review"})).status_code == 400
    r = await owner.put(f"/api/samples/{sid}/status", {"status": "completed"})
    assert r.status_code == 400
    assert "Waiting for 1" in r.json()["detail"]
    # The second, and last, finishes it.
    r = await a2.put(f"/api/samples/{sid}/status", {"status": "completed"})
    assert r.json()["status"] == "completed"
    assert (await rev.put(f"/api/samples/{sid}/status", {"status": "review"})).status_code == 200


async def test_an_annotator_takes_their_done_back(project, make_user, add_member):
    _owner, a1, a2, _a3, _rev, sid = await _three(project, make_user, add_member)
    await a1.put(f"/api/samples/{sid}/status", {"status": "completed"})
    r = await a1.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200
    assert _done(r.json()) == set()
    # Once all were done, one taking it back reopens the sample.
    for who in (a1, a2):
        await who.put(f"/api/samples/{sid}/status", {"status": "completed"})
    r = await a2.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.json()["status"] == "in_progress"
    assert _done(r.json()) == {a1.id}


async def test_sent_back_every_annotator_finishes_again(project, make_user, add_member):
    _owner, a1, a2, _a3, rev, sid = await _three(project, make_user, add_member)
    for who in (a1, a2):
        await who.put(f"/api/samples/{sid}/status", {"status": "completed"})
    await rev.put(f"/api/samples/{sid}/status", {"status": "review"})
    r = await rev.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200
    assert _done(r.json()) == set()


async def test_who_is_assigned_decides_when_it_is_complete(project, make_user, add_member):
    owner, a1, a2, a3, rev, sid = await _three(project, make_user, add_member)
    for who in (a1, a2):
        await who.put(f"/api/samples/{sid}/status", {"status": "completed"})
    # A third annotator added: their part to do, the sample is open again,
    # and the two who had finished stay finished.
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id, a3.id], "reviewer_ids": [rev.id]},
    )
    assert r.json()["status"] == "in_progress"
    assert _done(r.json()) == {a1.id, a2.id}
    # One who will not finish is unassigned: the sample is complete.
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    assert r.json()["status"] == "completed"
