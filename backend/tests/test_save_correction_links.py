"""Correction links made through a save, and the review lock under concurrency.

A correction link (``adjudicates_id``) is a reviewer's statement about someone
else's annotation. The save route accepts links so that a reviewer's own
corrections survive their saves, and checks only the new ones. These tests
cover two narrow paths around that check, and the order of the review lock
check, so that a save cannot land on a sample that has just been handed to
review.
"""

import pytest_asyncio
from sqlalchemy import func, select, update

from src.models.annotation import Annotation
from src.models.sample import Sample, SampleStatus

GEOM = {"points": [[1, 1]]}


def _body(sample_id, label_id, frame=0, **over):
    return {
        "sample_id": sample_id,
        "label_id": label_id,
        "frame_number": frame,
        "annotation_type": "point",
        "geometry": GEOM,
        **over,
    }


@pytest_asyncio.fixture
async def scene(project, make_user, add_member, make_label):
    owner = project["owner"]
    ann = await make_user("Ann")
    rev = await make_user("Rev")
    for u in (ann, rev):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    r = await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [ann.id], "reviewer_ids": [rev.id]}
    )
    assert r.status_code == 200, r.text
    label = await make_label(owner, project["ws"]["id"])
    original = (await ann.post("/api/annotations", _body(sid, label["id"]))).json()
    return {**project, "ann": ann, "rev": rev, "sid": sid, "label": label, "original": original}


async def _corrections(db_session, sid):
    q = select(func.count()).where(
        Annotation.sample_id == sid, Annotation.adjudicates_id.is_not(None)
    )
    return (await db_session.execute(q)).scalar_one()


async def test_a_kept_correction_cannot_be_copied_by_repeating_its_id(scene, db_session):
    """A former reviewer keeps their stored correction, and may save it back.
    Repeating its id must not make each copy a new row that inherits the "not
    new" judgement of the first, or corrections could be created without the
    role."""
    owner, rev, sid, label = scene["owner"], scene["rev"], scene["sid"], scene["label"]
    target = scene["original"]["id"]
    correction = await rev.post(
        "/api/annotations", _body(sid, label["id"], 2, adjudicates_id=target)
    )
    assert correction.status_code == 201, correction.text
    cid = correction.json()["id"]

    # The reviewer is moved to annotating; their correction stays theirs.
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [scene["ann"].id, rev.id], "reviewer_ids": []},
    )
    assert r.status_code == 200, r.text

    keep = _body(sid, label["id"], 2, adjudicates_id=target, id=cid)
    assert (
        await rev.put(f"/api/annotations/save/{sid}", {"annotations": [keep]})
    ).status_code == 200

    copied = await rev.put(f"/api/annotations/save/{sid}", {"annotations": [keep, keep, keep]})
    assert copied.status_code == 403, copied.text
    assert await _corrections(db_session, sid) == 1


async def test_a_reviewer_cannot_correct_a_legacy_row_they_claim_in_the_same_save(
    scene, db_session
):
    """An unowned row (from before ownership was recorded) becomes the saver's.
    The own-work check runs after that claim, so a reviewer cannot name the row
    and a correction of it in one save and end up correcting themselves."""
    rev, sid, label = scene["rev"], scene["sid"], scene["label"]
    mine = (await rev.post("/api/annotations", _body(sid, label["id"], 3))).json()
    await db_session.execute(
        update(Annotation).where(Annotation.id == mine["id"]).values(created_by_id=None)
    )
    await db_session.commit()

    r = await rev.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [
                _body(sid, label["id"], 3, id=mine["id"]),
                _body(sid, label["id"], 3, adjudicates_id=mine["id"]),
            ]
        },
    )
    assert r.status_code == 400, r.text
    assert "own annotation" in r.json()["detail"]


async def test_a_reviewer_still_corrects_an_annotators_work_through_a_save(scene):
    rev, sid, label = scene["rev"], scene["sid"], scene["label"]
    r = await rev.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [_body(sid, label["id"], 5, adjudicates_id=scene["original"]["id"])]},
    )
    assert r.status_code == 200, r.text
    assert r.json()[0]["adjudicates_id"] == scene["original"]["id"]


async def test_the_review_lock_reads_the_status_under_the_samples_lock(
    scene, db_session, monkeypatch
):
    """The sample is handed to review while the save is on its way in: after
    the route loaded the sample, before it checked the status. The check
    therefore takes the sample's lock (which status changes also take) and
    reads the status again under it."""
    from src.services import _locks

    ann, sid, label = scene["ann"], scene["sid"], scene["label"]
    real_lock = _locks.acquire_sample_lock

    async def lock_after_a_reviewer_moved_it(db, sample_id):
        await db_session.execute(
            update(Sample).where(Sample.id == sample_id).values(status=SampleStatus.review)
        )
        await db_session.commit()
        await real_lock(db, sample_id)

    monkeypatch.setattr(_locks, "acquire_sample_lock", lock_after_a_reviewer_moved_it)
    r = await ann.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [_body(sid, label["id"], 0, id=scene["original"]["id"])]},
    )
    assert r.status_code == 409, r.text


async def test_a_correction_whose_original_was_deleted_does_not_block_the_save(scene):
    """The annotator removed the shape the reviewer had corrected, and the
    reviewer's editor still sends the link. Refusing the link would refuse the
    reviewer's whole save (and the status change that saves first) until a
    reload."""
    rev, ann, sid, label = scene["rev"], scene["ann"], scene["sid"], scene["label"]
    target = scene["original"]["id"]
    made = await rev.post("/api/annotations", _body(sid, label["id"], 2, adjudicates_id=target))
    assert made.status_code == 201, made.text
    cid = made.json()["id"]
    # The annotator deletes their shape (a save that no longer names it).
    deleted = await ann.put(
        f"/api/annotations/save/{sid}", {"annotations": [], "known_ids": [target]}
    )
    assert deleted.status_code == 200

    stale = _body(sid, label["id"], 2, adjudicates_id=target, id=cid)
    r = await rev.put(f"/api/annotations/save/{sid}", {"annotations": [stale]})
    assert r.status_code == 200, r.text
    assert r.json()[0]["adjudicates_id"] is None


async def test_a_link_to_another_samples_annotation_is_still_refused(scene, project, make_label):
    rev, sid, label = scene["rev"], scene["sid"], scene["label"]
    owner = project["owner"]
    r = await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "S2"})
    other_sid = r.json()["id"]
    elsewhere = await owner.post("/api/annotations", _body(other_sid, label["id"]))
    assert elsewhere.status_code == 201, elsewhere.text
    r = await rev.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [_body(sid, label["id"], 2, adjudicates_id=elsewhere.json()["id"])]},
    )
    assert r.status_code == 400, r.text


async def test_a_save_keeps_attributes_it_does_not_mention(scene):
    """The editor never loads or sends attributes, so its save must not wipe
    any that a script has written."""
    ann, sid, label = scene["ann"], scene["sid"], scene["label"]
    made = await ann.post("/api/annotations", _body(sid, label["id"], 3, attributes={"k": "v"}))
    assert made.status_code == 201, made.text
    aid = made.json()["id"]
    original = _body(sid, label["id"], 0, id=scene["original"]["id"])
    r = await ann.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [original, _body(sid, label["id"], 3, id=aid)]},
    )
    assert r.status_code == 200, r.text
    kept = next(a for a in r.json() if a["id"] == aid)
    assert kept["attributes"] == {"k": "v"}
