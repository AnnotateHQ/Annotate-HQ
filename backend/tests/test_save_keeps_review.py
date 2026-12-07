"""A save keeps the identity of what it does not remove.

A reviewer's work is attached to annotation ids: a verdict points at the
annotation it judges, and a correction points at the annotation it corrects.
If saving deleted every one of the saver's rows and inserted the set again
under fresh ids, verdicts would cascade away with the rows they point at, and
corrections would have their link set to NULL. Any annotator pressing Save,
with nothing changed, would erase every verdict on their own work, without
any permission check being involved. So a save that names an existing
annotation updates it in place.
"""

import pytest_asyncio

from tests.helpers import save_whole_set

GEOM = {"points": []}


def _body(sample_id, label_id, frame=0, **over):
    return {
        "sample_id": sample_id,
        "label_id": label_id,
        "frame_number": frame,
        "annotation_type": "tag",
        "geometry": GEOM,
        **over,
    }


@pytest_asyncio.fixture
async def scene(project, make_user, add_member, make_label):
    """One annotator with one annotation, one reviewer, on the same sample."""
    ann = await make_user("Ann")
    rev = await make_user("Rev")
    for u in (ann, rev):
        await add_member(project["owner"], project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    await project["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [ann.id], "reviewer_ids": [rev.id]},
    )
    label = await make_label(project["owner"], project["ws"]["id"])
    r = await ann.post("/api/annotations", _body(sid, label["id"]))
    assert r.status_code == 201, r.text
    return {**project, "ann": ann, "rev": rev, "sid": sid, "label": label, "original": r.json()}


# ── The review survives the annotator's save ──


async def test_an_annotators_save_keeps_the_reviewers_verdict(scene):
    ann, rev, sid, label = scene["ann"], scene["rev"], scene["sid"], scene["label"]
    original_id = scene["original"]["id"]
    verdict = await rev.post(
        "/api/adjudications", {"annotation_id": original_id, "verdict": "rejected"}
    )
    assert verdict.status_code in (200, 201), verdict.text

    saved = await save_whole_set(ann, sid, [_body(sid, label["id"], id=original_id)])
    assert saved.status_code == 200, saved.text
    assert saved.json()[0]["id"] == original_id  # the same row, not a replacement

    listed = (await rev.get(f"/api/adjudications?sample_id={sid}")).json()
    assert [(a["annotation_id"], a["verdict"]) for a in listed] == [(original_id, "rejected")]


async def test_an_annotators_save_keeps_the_reviewers_correction_linked(scene):
    ann, rev, sid, label = scene["ann"], scene["rev"], scene["sid"], scene["label"]
    original_id = scene["original"]["id"]
    correction = (
        await rev.post(
            "/api/annotations", _body(sid, label["id"], frame=4, adjudicates_id=original_id)
        )
    ).json()

    assert (
        await save_whole_set(ann, sid, [_body(sid, label["id"], id=original_id)])
    ).status_code == 200

    after = (await rev.get(f"/api/annotations/{correction['id']}")).json()
    assert after["adjudicates_id"] == original_id  # still a correction of that annotation


async def test_an_edit_made_in_a_save_updates_the_row_in_place(scene):
    ann, sid, label = scene["ann"], scene["sid"], scene["label"]
    original_id = scene["original"]["id"]
    saved = await save_whole_set(ann, sid, [_body(sid, label["id"], frame=12, id=original_id)])
    assert saved.status_code == 200, saved.text
    row = saved.json()[0]
    assert (row["id"], row["frame_number"]) == (original_id, 12)
    assert row["created_by_id"] == ann.id


async def test_a_save_mixes_kept_new_and_removed_annotations(scene):
    ann, sid, label = scene["ann"], scene["sid"], scene["label"]
    original_id = scene["original"]["id"]
    second = (await ann.post("/api/annotations", _body(sid, label["id"], frame=2))).json()

    # Keep the original, drop the second, add one the server has never seen
    # (the editor gives a new drawing a local id of its own).
    saved = await save_whole_set(
        ann,
        sid,
        [
            _body(sid, label["id"], id=original_id),
            _body(sid, label["id"], frame=9, id="00000000-0000-4000-8000-000000000001"),
        ],
    )
    assert saved.status_code == 200, saved.text
    ids = [row["id"] for row in saved.json()]
    assert ids[0] == original_id
    # A new drawing keeps the editor's own id when no other row uses it, so
    # that a save repeated after a lost reply updates it instead of adding a copy.
    assert ids[1] == "00000000-0000-4000-8000-000000000001"
    assert ids[1] not in (original_id, second["id"])

    remaining = {a["id"] for a in (await ann.get(f"/api/annotations?sample_id={sid}")).json()}
    assert remaining == set(ids)  # the dropped one is gone


async def test_an_entry_without_an_id_is_a_new_row(scene):
    """No id means no row to keep: the known row left out is replaced."""
    ann, sid, label = scene["ann"], scene["sid"], scene["label"]
    saved = await save_whole_set(ann, sid, [_body(sid, label["id"])])
    assert saved.status_code == 200, saved.text
    assert saved.json()[0]["id"] != scene["original"]["id"]


# ── An id is not a way in ──


async def test_naming_someone_elses_annotation_does_not_touch_it(scene):
    """The reviewer saves an entry with the annotator's id. It is stored as a
    new row of the reviewer's own; the annotator's row is neither updated nor
    taken over."""
    ann, rev, sid, label = scene["ann"], scene["rev"], scene["sid"], scene["label"]
    original_id = scene["original"]["id"]

    saved = await save_whole_set(rev, sid, [_body(sid, label["id"], frame=30, id=original_id)])
    assert saved.status_code == 200, saved.text
    mine = saved.json()[0]
    assert mine["id"] != original_id
    assert mine["created_by_id"] == rev.id

    untouched = (await ann.get(f"/api/annotations/{original_id}")).json()
    assert (untouched["frame_number"], untouched["created_by_id"]) == (0, ann.id)


# ── Who may mark an annotation as a correction ──


async def test_an_annotator_cannot_mark_an_annotation_as_a_correction(scene):
    """The link says "this is the reviewer's corrected version" and exports
    present it that way, so it is not accepted from everyone assigned to the
    sample."""
    ann, sid, label = scene["ann"], scene["sid"], scene["label"]
    original_id = scene["original"]["id"]
    created = await ann.post(
        "/api/annotations", _body(sid, label["id"], frame=5, adjudicates_id=original_id)
    )
    assert created.status_code == 403
    saved = await save_whole_set(
        ann,
        sid,
        [
            _body(sid, label["id"], id=original_id),
            _body(sid, label["id"], frame=5, adjudicates_id=original_id),
        ],
    )
    assert saved.status_code == 403


async def test_a_reviewer_cannot_correct_their_own_annotation(scene):
    rev, sid, label = scene["rev"], scene["sid"], scene["label"]
    own = (await rev.post("/api/annotations", _body(sid, label["id"], frame=6))).json()
    r = await rev.post(
        "/api/annotations", _body(sid, label["id"], frame=7, adjudicates_id=own["id"])
    )
    assert r.status_code == 400


async def test_a_link_already_stored_keeps_travelling_in_saves(scene):
    """The reviewer's set sends its links with every save. Re-sending one that
    is already stored is not creating one, and must keep working."""
    rev, sid, label = scene["rev"], scene["sid"], scene["label"]
    original_id = scene["original"]["id"]
    correction = (
        await rev.post(
            "/api/annotations", _body(sid, label["id"], frame=4, adjudicates_id=original_id)
        )
    ).json()
    saved = await save_whole_set(
        rev,
        sid,
        [_body(sid, label["id"], frame=4, id=correction["id"], adjudicates_id=original_id)],
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()[0]["id"] == correction["id"]
    assert saved.json()[0]["adjudicates_id"] == original_id


# ── Free-form attributes have a ceiling ──


async def test_oversized_attributes_are_refused(scene):
    ann, sid, label = scene["ann"], scene["sid"], scene["label"]
    r = await ann.post(
        "/api/annotations", _body(sid, label["id"], frame=1, attributes={"note": "x" * 20_000})
    )
    assert r.status_code == 422
    ok = await ann.post(
        "/api/annotations", _body(sid, label["id"], frame=1, attributes={"occluded": True})
    )
    assert ok.status_code == 201
