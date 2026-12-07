"""Per-sample open-issue (unresolved review) counts surfaced on sample responses."""


async def _open_review(actor, sid, text="problem"):
    r = await actor.post("/api/reviews", {"sample_id": sid, "text": text})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def test_issue_count_zero_by_default(project):
    r = await project["owner"].get(f"/api/samples/{project['sample']['id']}")
    assert r.status_code == 200
    assert r.json()["issue_count"] == 0


async def test_issue_count_counts_open_reviews(project):
    owner, sid = project["owner"], project["sample"]["id"]
    await _open_review(owner, sid)
    await _open_review(owner, sid)
    assert (await owner.get(f"/api/samples/{sid}")).json()["issue_count"] == 2


async def test_resolved_reviews_are_excluded(project):
    owner, sid = project["owner"], project["sample"]["id"]
    rid = await _open_review(owner, sid)
    await _open_review(owner, sid)
    assert (await owner.put(f"/api/reviews/{rid}/resolve", {"resolved": True})).status_code == 200
    assert (await owner.get(f"/api/samples/{sid}")).json()["issue_count"] == 1


async def test_issue_count_in_sample_list_and_enriched(project, make_user, add_member):
    owner, sid = project["owner"], project["sample"]["id"]
    await _open_review(owner, sid)
    # appears in the dataset sample listing
    listing = await owner.get(f"/api/samples?dataset_id={project['ds']['id']}")
    row = next(s for s in listing.json() if s["id"] == sid)
    assert row["issue_count"] == 1
    # appears in the assignee's enriched "my samples"
    annotator = await make_user("Ann")
    await add_member(owner, project["org"]["slug"], annotator, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [annotator.id], "reviewer_ids": []}
    )
    mine = await annotator.get("/api/samples/mine/enriched")
    erow = next(s for s in mine.json() if s["id"] == sid)
    assert erow["issue_count"] == 1
