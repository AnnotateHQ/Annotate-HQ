"""Reviewer adjudication: decisions recorded, never applied over someone's work.

The invariant under test throughout: an annotation is only ever modified by the
person who drew it. A reviewer who disagrees records a verdict and, if they want
to show what it should have been, draws their own version linked to the original.
That keeps inter-rater agreement a comparison of what annotators actually did,
and keeps the audit trail accurate about who did it.
"""

import pytest_asyncio

GEOM = {"points": []}


def _ann_body(sample_id, label_id, frame=0, **over):
    return {
        "sample_id": sample_id,
        "label_id": label_id,
        "frame_number": frame,
        "annotation_type": "tag",
        "geometry": GEOM,
        **over,
    }


@pytest_asyncio.fixture
async def review_setup(project, make_user, add_member, make_label):
    """One annotator with an annotation, one reviewer, on the same sample."""
    ann_user = await make_user("Ann")
    rev = await make_user("Rev")
    for u in (ann_user, rev):
        await add_member(project["owner"], project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    await project["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [ann_user.id], "reviewer_ids": [rev.id]},
    )
    label = await make_label(project["owner"], project["ws"]["id"])
    r = await ann_user.post("/api/annotations", _ann_body(sid, label["id"]))
    assert r.status_code == 201, r.text
    return {
        **project,
        "ann_user": ann_user,
        "rev": rev,
        "sid": sid,
        "label": label,
        "annotation": r.json(),
    }


# ── The original is never touched ──


async def test_reviewer_cannot_edit_another_users_annotation(review_setup):
    aid = review_setup["annotation"]["id"]
    r = await review_setup["rev"].patch(f"/api/annotations/{aid}", {"frame_number": 7})
    assert r.status_code == 403
    assert "final set" in r.text.lower()
    # And it really is unchanged, not merely refused.
    after = (await review_setup["ann_user"].get(f"/api/annotations/{aid}")).json()
    assert after["frame_number"] == 0


async def test_reviewer_cannot_delete_another_users_annotation(review_setup):
    aid = review_setup["annotation"]["id"]
    r = await review_setup["rev"].delete(f"/api/annotations/{aid}")
    assert r.status_code == 403
    assert (await review_setup["ann_user"].get(f"/api/annotations/{aid}")).status_code == 200


async def test_a_manager_is_bound_by_the_same_rule(review_setup):
    # Managers administer the project, but they cannot change someone else's work either.
    aid = review_setup["annotation"]["id"]
    r = await review_setup["owner"].patch(f"/api/annotations/{aid}", {"frame_number": 7})
    assert r.status_code == 403


async def test_the_author_can_still_edit_their_own(review_setup):
    aid = review_setup["annotation"]["id"]
    r = await review_setup["ann_user"].patch(f"/api/annotations/{aid}", {"frame_number": 3})
    assert r.status_code == 200
    assert r.json()["frame_number"] == 3


# ── Recording verdicts ──


async def test_reviewer_accepts_an_annotation(review_setup):
    r = await review_setup["rev"].post(
        "/api/adjudications",
        {"annotation_id": review_setup["annotation"]["id"], "verdict": "accepted"},
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["verdict"] == "accepted"
    assert body["reviewer_id"] == review_setup["rev"].id
    assert body["correction_id"] is None


async def test_reviewer_rejects_with_a_note(review_setup):
    r = await review_setup["rev"].post(
        "/api/adjudications",
        {
            "annotation_id": review_setup["annotation"]["id"],
            "verdict": "rejected",
            "note": "Wrong structure entirely",
        },
    )
    assert r.status_code == 201, r.text
    assert r.json()["note"] == "Wrong structure entirely"
    # Rejection is a judgement, not a deletion: the annotation is still there.
    aid = review_setup["annotation"]["id"]
    assert (await review_setup["ann_user"].get(f"/api/annotations/{aid}")).status_code == 200


async def test_a_correction_is_the_reviewers_own_annotation(review_setup):
    """Correcting is drawing your own version, not recording a verdict.

    The link lives on the reviewer's annotation, so a correction exists exactly
    when such an annotation does. Nothing has to be posted to /adjudications for
    it, which is why the two can never disagree.
    """
    rev, sid = review_setup["rev"], review_setup["sid"]
    original_id = review_setup["annotation"]["id"]
    mine = (
        await rev.post(
            "/api/annotations",
            _ann_body(sid, review_setup["label"]["id"], frame=4, adjudicates_id=original_id),
        )
    ).json()
    assert mine["adjudicates_id"] == original_id
    # The annotator's original is intact and still theirs.
    original = (await review_setup["ann_user"].get(f"/api/annotations/{original_id}")).json()
    assert original["created_by_id"] == review_setup["ann_user"].id
    assert original["frame_number"] == 0


async def test_re_deciding_replaces_rather_than_stacks(review_setup):
    aid = review_setup["annotation"]["id"]
    rev = review_setup["rev"]
    first = await rev.post("/api/adjudications", {"annotation_id": aid, "verdict": "accepted"})
    second = await rev.post("/api/adjudications", {"annotation_id": aid, "verdict": "rejected"})
    assert second.status_code == 201, second.text
    assert second.json()["id"] == first.json()["id"]  # same row, new verdict
    listed = (await rev.get(f"/api/adjudications?sample_id={review_setup['sid']}")).json()
    assert len(listed) == 1
    assert listed[0]["verdict"] == "rejected"


# ── Who may adjudicate ──


async def test_an_annotator_cannot_adjudicate(review_setup, make_user, add_member):
    other = await make_user("Other")
    await add_member(review_setup["owner"], review_setup["org"]["slug"], other, "annotator")
    await review_setup["owner"].put(
        f"/api/samples/{review_setup['sid']}/assignments",
        {
            "annotator_ids": [review_setup["ann_user"].id, other.id],
            "reviewer_ids": [review_setup["rev"].id],
        },
    )
    r = await other.post(
        "/api/adjudications",
        {"annotation_id": review_setup["annotation"]["id"], "verdict": "rejected"},
    )
    assert r.status_code == 403


async def test_you_cannot_adjudicate_your_own_annotation(review_setup):
    rev, sid = review_setup["rev"], review_setup["sid"]
    mine = (await rev.post("/api/annotations", _ann_body(sid, review_setup["label"]["id"]))).json()
    r = await rev.post("/api/adjudications", {"annotation_id": mine["id"], "verdict": "accepted"})
    assert r.status_code == 400


async def test_a_final_set_row_cannot_be_adjudicated(review_setup):
    """As a correction cannot target it: the final set is edited by whoever
    has it, not judged."""
    owner, sid = review_setup["owner"], review_setup["sid"]
    built = await owner.post(f"/api/samples/{sid}/final/build", {})
    assert built.status_code == 200, built.text
    final = await owner.post(
        "/api/annotations", _ann_body(sid, review_setup["label"]["id"], frame=4, is_final=True)
    )
    assert final.status_code == 201, final.text
    r = await review_setup["rev"].post(
        "/api/adjudications", {"annotation_id": final.json()["id"], "verdict": "rejected"}
    )
    assert r.status_code == 400, r.text
    assert "Final-set" in r.json()["detail"]


async def test_a_verdicts_note_is_cleaned(review_setup):
    r = await review_setup["rev"].post(
        "/api/adjudications",
        {
            "annotation_id": review_setup["annotation"]["id"],
            "verdict": "rejected",
            "note": "  Wrong\u200b structure ",
        },
    )
    assert r.status_code == 201, r.text
    assert r.json()["note"] == "Wrong structure"


async def test_annotators_cannot_read_the_verdict_list(review_setup):
    r = await review_setup["ann_user"].get(f"/api/adjudications?sample_id={review_setup['sid']}")
    assert r.status_code == 403


# ── The link survives the editor's save cycle ──


async def test_correction_link_survives_a_save(review_setup):
    """Saving replaces a user's whole set, so the link has to be sent in the payload."""
    rev, sid, label = review_setup["rev"], review_setup["sid"], review_setup["label"]
    original_id = review_setup["annotation"]["id"]
    mine = (
        await rev.post(
            "/api/annotations",
            _ann_body(sid, label["id"], frame=4, adjudicates_id=original_id),
        )
    ).json()
    # The editor re-saves the reviewer's set: rows are deleted and recreated.
    saved = await rev.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [_ann_body(sid, label["id"], frame=4, adjudicates_id=original_id)],
            "known_ids": [mine["id"]],
        },
    )
    assert saved.status_code == 200, saved.text
    new_row = saved.json()[0]
    assert new_row["id"] != mine["id"]  # genuinely a new row
    assert new_row["adjudicates_id"] == original_id
    # A rejection recorded on the same annotation reports the live correction.
    await rev.post("/api/adjudications", {"annotation_id": original_id, "verdict": "rejected"})
    listed = (await rev.get(f"/api/adjudications?sample_id={sid}")).json()
    assert listed[0]["correction_id"] == new_row["id"]  # resolves to the live row


async def test_a_save_does_not_touch_the_annotators_original(review_setup):
    rev, sid, label = review_setup["rev"], review_setup["sid"], review_setup["label"]
    await rev.put(
        f"/api/annotations/save/{sid}", {"annotations": [_ann_body(sid, label["id"], frame=9)]}
    )
    original = (
        await review_setup["ann_user"].get(f"/api/annotations/{review_setup['annotation']['id']}")
    ).json()
    assert original["created_by_id"] == review_setup["ann_user"].id


# ── Withdrawing ──


async def test_withdrawing_a_verdict_keeps_the_reviewers_drawing(review_setup):
    rev, sid, label = review_setup["rev"], review_setup["sid"], review_setup["label"]
    original_id = review_setup["annotation"]["id"]
    mine = (
        await rev.post(
            "/api/annotations",
            _ann_body(sid, label["id"], frame=4, adjudicates_id=original_id),
        )
    ).json()
    adj = (
        await rev.post("/api/adjudications", {"annotation_id": original_id, "verdict": "rejected"})
    ).json()
    assert (await rev.delete(f"/api/adjudications/{adj['id']}")).status_code == 204
    # Withdrawing retracts the judgement only. The reviewer's own drawing, and
    # the correction it stands for, are their work and are left alone.
    still_there = await rev.get(f"/api/annotations/{mine['id']}")
    assert still_there.status_code == 200
    assert still_there.json()["adjudicates_id"] == original_id
    assert (await rev.get(f"/api/adjudications?sample_id={sid}")).json() == []


async def test_only_the_author_of_a_verdict_can_withdraw_it(review_setup, make_user, add_member):
    other_rev = await make_user("Rev2")
    await add_member(review_setup["owner"], review_setup["org"]["slug"], other_rev, "annotator")
    await review_setup["owner"].put(
        f"/api/samples/{review_setup['sid']}/assignments",
        {
            "annotator_ids": [review_setup["ann_user"].id],
            "reviewer_ids": [review_setup["rev"].id, other_rev.id],
        },
    )
    adj = (
        await review_setup["rev"].post(
            "/api/adjudications",
            {"annotation_id": review_setup["annotation"]["id"], "verdict": "accepted"},
        )
    ).json()
    r = await other_rev.delete(f"/api/adjudications/{adj['id']}")
    assert r.status_code == 403


# ── Agreement is untouched ──


async def test_adjudication_does_not_disturb_agreement(review_setup, make_user, add_member):
    """Agreement scoring still compares the annotators and leaves out the reviewer."""
    owner, sid, label = review_setup["owner"], review_setup["sid"], review_setup["label"]
    second = await make_user("Ann2")
    await add_member(owner, review_setup["org"]["slug"], second, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {
            "annotator_ids": [review_setup["ann_user"].id, second.id],
            "reviewer_ids": [review_setup["rev"].id],
        },
    )
    await second.post("/api/annotations", _ann_body(sid, label["id"]))
    before = (await review_setup["rev"].get(f"/api/agreement/{sid}")).json()

    mine = (
        await review_setup["rev"].post("/api/annotations", _ann_body(sid, label["id"], frame=4))
    ).json()
    await review_setup["rev"].post(
        "/api/adjudications",
        {
            "annotation_id": review_setup["annotation"]["id"],
            "verdict": "corrected",
            "correction_id": mine["id"],
        },
    )
    after = (await review_setup["rev"].get(f"/api/agreement/{sid}")).json()
    assert after["annotator_count"] == before["annotator_count"] == 2
    assert {a["id"] for a in after["annotators"]} == {a["id"] for a in before["annotators"]}


async def test_a_correction_link_cannot_point_off_the_sample(review_setup, make_label):
    """The link can also be set on create, so the check is a constraint on the column.

    A save sends adjudicates_id so that the link survives the save, which makes
    the annotation endpoints a second way to set the field besides
    /adjudications. A link to another sample's annotation would be a dangling
    correction.
    """
    rev, owner = review_setup["rev"], review_setup["owner"]
    other_sample = (
        await owner.post(
            f"/api/samples?dataset_id={review_setup['ds']['id']}", {"name": "Elsewhere"}
        )
    ).json()
    label = review_setup["label"]
    stray = (
        await owner.post("/api/annotations", _ann_body(other_sample["id"], label["id"]))
    ).json()
    r = await rev.post(
        "/api/annotations",
        _ann_body(review_setup["sid"], label["id"], adjudicates_id=stray["id"]),
    )
    assert r.status_code == 400
    assert "not on this sample" in r.text
