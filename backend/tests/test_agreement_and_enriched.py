"""Inter-rater agreement (bulk auth + computation) and enriched 'my samples'."""

import pytest_asyncio

from tests.helpers import finish_annotating


@pytest_asyncio.fixture
async def two_annotators(project, make_user, add_member, make_label):
    a1 = await make_user("Ann1")
    a2 = await make_user("Ann2")
    rev = await make_user("Rev")
    for u in (a1, a2, rev):
        await add_member(project["owner"], project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    await project["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    label = await make_label(project["owner"], project["ws"]["id"])
    # both annotators tag the same frame with the same label
    for actor in (a1, a2):
        r = await actor.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": 0,
                "annotation_type": "tag",
                "geometry": {"points": []},
            },
        )
        assert r.status_code == 201, r.text
    return {**project, "a1": a1, "a2": a2, "rev": rev, "sid": sid}


async def test_agreement_requires_privilege(two_annotators):
    sid = two_annotators["sid"]
    # an annotator may not see inter-rater agreement
    assert (await two_annotators["a1"].get(f"/api/agreement/{sid}")).status_code == 403
    # the reviewer may
    assert (await two_annotators["rev"].get(f"/api/agreement/{sid}")).status_code == 200


async def test_agreement_counts_two_annotators(two_annotators):
    sid = two_annotators["sid"]
    r = await two_annotators["rev"].get(f"/api/agreement/{sid}")
    data = r.json()
    assert data["annotator_count"] == 2  # reviewer excluded from the count


async def test_bulk_agreement_only_returns_privileged_multi_rated(two_annotators):
    sid = two_annotators["sid"]
    # reviewer: sample has >=2 annotators -> included
    r = await two_annotators["rev"].post("/api/agreement/bulk", json=[sid])
    assert r.status_code == 200
    assert sid in r.json()
    # annotator: not privileged -> empty result
    r2 = await two_annotators["a1"].post("/api/agreement/bulk", json=[sid])
    assert r2.json() == {}


async def test_annotators_listed_for_reviewer(two_annotators):
    sid = two_annotators["sid"]
    r = await two_annotators["rev"].get(f"/api/agreement/{sid}/annotators")
    assert r.status_code == 200
    assert {a["id"] for a in r.json()} == {two_annotators["a1"].id, two_annotators["a2"].id}
    # names only, no email addresses
    assert all(set(a) == {"id", "full_name"} for a in r.json())


async def test_assignments_list_blind_for_annotator(two_annotators):
    sid = two_annotators["sid"]
    # annotator sees only their own assignment row
    r = await two_annotators["a1"].get(f"/api/agreement/{sid}/assignments")
    assert r.status_code == 200
    assert {a["user_id"] for a in r.json()} == {two_annotators["a1"].id}
    # reviewer sees everyone
    r2 = await two_annotators["rev"].get(f"/api/agreement/{sid}/assignments")
    user_ids = {a["user_id"] for a in r2.json()}
    assert {two_annotators["a1"].id, two_annotators["a2"].id, two_annotators["rev"].id} <= user_ids


async def test_enriched_my_samples_role_and_participants(two_annotators):
    sid = two_annotators["sid"]
    # annotator a1 sees the sample with their role + the full participant roster
    r = await two_annotators["a1"].get("/api/samples/mine/enriched")
    assert r.status_code == 200
    row = next(s for s in r.json() if s["id"] == sid)
    assert row["my_roles"] == ["annotator"]
    roster = {(p["user_id"], p["role"]) for p in row["participants"]}
    assert (two_annotators["a1"].id, "annotator") in roster
    assert (two_annotators["a2"].id, "annotator") in roster
    assert (two_annotators["rev"].id, "reviewer") in roster


async def test_enriched_reviewer_role(two_annotators):
    r = await two_annotators["rev"].get("/api/samples/mine/enriched")
    row = next(s for s in r.json() if s["id"] == two_annotators["sid"])
    assert row["my_roles"] == ["reviewer"]


async def test_spatial_iou_agreement(project, make_user, add_member, make_label):
    """Two annotators draw overlapping boxes with the same label -> mean IoU > 0."""
    a1 = await make_user("Ann1")
    a2 = await make_user("Ann2")
    rev = await make_user("Rev")
    for u in (a1, a2, rev):
        await add_member(project["owner"], project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    await project["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    label = await make_label(project["owner"], project["ws"]["id"])

    async def box(actor, pts):
        r = await actor.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": 0,
                "annotation_type": "bounding_box",
                "geometry": {"points": pts},
            },
        )
        assert r.status_code == 201, r.text

    await box(a1, [[0, 0], [10, 10]])
    await box(a2, [[2, 2], [12, 12]])  # overlaps a1's box

    data = (await rev.get(f"/api/agreement/{sid}")).json()
    assert data["annotator_count"] == 2
    iou = data["spatial_agreement"]["mean_iou"]
    assert iou is not None
    assert 0.0 < iou < 1.0


# ── Authorship survives assignment changes ──
#
# Who annotated something is a fact about the past. Reassigning a sample is an
# administrative act in the present, and an easily-mistaken one, so it must not
# rewrite that history. The /annotators list is what the editor uses to put a
# name on someone else's annotation; when an id is missing from it the UI falls
# back to "Other", which reads as the authorship having been lost.
#
# Queried as the owner throughout: a manager keeps privilege on the endpoint no
# matter how the sample is assigned, so the assertions isolate attribution
# instead of tripping over the caller's own access.


async def test_authorship_survives_a_role_change_to_reviewer(two_annotators):
    sid, a1, a2 = two_annotators["sid"], two_annotators["a1"], two_annotators["a2"]
    owner = two_annotators["owner"]
    # a1 annotated, then is switched to reviewer: an easy mistake to make.
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a2.id], "reviewer_ids": [a1.id]},
    )
    assert r.status_code == 200, r.text
    listed = await owner.get(f"/api/agreement/{sid}/annotators")
    assert listed.status_code == 200
    assert a1.id in {a["id"] for a in listed.json()}


async def test_authorship_survives_being_unassigned(two_annotators):
    sid, a1, a2 = two_annotators["sid"], two_annotators["a1"], two_annotators["a2"]
    owner = two_annotators["owner"]
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a2.id], "reviewer_ids": []},
    )
    assert r.status_code == 200, r.text
    listed = await owner.get(f"/api/agreement/{sid}/annotators")
    assert a1.id in {a["id"] for a in listed.json()}


async def test_authorship_survives_losing_every_assignment(two_annotators):
    sid, owner = two_annotators["sid"], two_annotators["owner"]
    r = await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [], "reviewer_ids": []}
    )
    assert r.status_code == 200, r.text
    listed = await owner.get(f"/api/agreement/{sid}/annotators")
    assert {a["id"] for a in listed.json()} == {two_annotators["a1"].id, two_annotators["a2"].id}


async def test_someone_who_never_annotated_is_not_listed(two_annotators):
    # The list is "who authored annotations here", not "who is assigned".
    listed = await two_annotators["owner"].get(f"/api/agreement/{two_annotators['sid']}/annotators")
    assert two_annotators["rev"].id not in {a["id"] for a in listed.json()}


async def test_the_final_set_is_nobodys_layer(two_annotators):
    """Rows of the final set belong to it, not to a layer of the reviewer who
    built it: the list of layers names the annotators only."""
    sid, owner, rev = two_annotators["sid"], two_annotators["owner"], two_annotators["rev"]
    r = await owner.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200, r.text
    await finish_annotating(sid)
    for status in ("completed", "review"):
        r = await owner.put(f"/api/samples/{sid}/status", {"status": status})
        assert r.status_code == 200, r.text
    r = await rev.post(f"/api/samples/{sid}/final/build", {})
    assert r.status_code == 200, r.text
    label_id = (await rev.get(f"/api/annotations?sample_id={sid}")).json()[0]["label_id"]
    r = await rev.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label_id,
            "frame_number": 5,
            "annotation_type": "tag",
            "geometry": {"points": []},
            "is_final": True,
        },
    )
    assert r.status_code == 201, r.text

    listed = (await rev.get(f"/api/agreement/{sid}/annotators")).json()
    assert {a["id"] for a in listed} == {two_annotators["a1"].id, two_annotators["a2"].id}


async def test_agreement_still_excludes_a_reviewers_own_annotations(two_annotators, make_label):
    # The list of authors grows, but scoring does not: agreement stays annotator against annotator.
    sid, rev, owner = two_annotators["sid"], two_annotators["rev"], two_annotators["owner"]
    label = await make_label(owner, two_annotators["ws"]["id"], name="rev-label")
    r = await rev.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "tag",
            "geometry": {"points": []},
        },
    )
    assert r.status_code == 201, r.text
    agreed = (await rev.get(f"/api/agreement/{sid}")).json()
    assert rev.id not in {a["id"] for a in agreed["annotators"]}
    assert agreed["annotator_count"] == 2


async def test_a_bulk_figure_that_fails_is_logged_and_reported(two_annotators, monkeypatch, caplog):
    """When a sample's figures fail to compute, the sample is reported as
    "computation_failed" and the error is logged."""
    from src.services import agreement_service

    async def broken(db, sample_id, frame_number=None, budget=None):
        raise RuntimeError("shape too odd to measure")

    monkeypatch.setattr(agreement_service, "compute_agreement", broken)
    caplog.set_level("ERROR")
    sid = two_annotators["sid"]
    r = await two_annotators["rev"].post("/api/agreement/bulk", json=[sid])
    assert r.status_code == 200, r.text
    assert r.json() == {sid: {"error": "computation_failed"}}
    assert any("could not be computed" in m for m in caplog.messages)


async def test_my_enriched_samples_come_a_page_at_a_time(two_annotators):
    r = await two_annotators["a1"].get("/api/samples/mine/enriched?limit=1")
    assert r.status_code == 200
    assert len(r.json()) == 1
    r = await two_annotators["a1"].get("/api/samples/mine/enriched?skip=1")
    assert r.status_code == 200
    assert r.json() == []
    r = await two_annotators["a1"].get("/api/samples/mine/enriched?limit=2001")
    assert r.status_code == 422
