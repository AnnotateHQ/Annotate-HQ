"""Once a sample is handed to review, its annotators stop writing to it.

The status machine implies this (only a reviewer can move a sample out of
review or approved), and the annotation routes apply it too. Otherwise an
annotator could rewrite an approved sample, and the approval would vouch for
content nobody had reviewed, with no status change and no log entry.
"""

import pytest
import pytest_asyncio

from tests.helpers import finish_annotating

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
    if "completed" in statuses:
        await finish_annotating(sid)
    for status in statuses:
        r = await actor.put(f"/api/samples/{sid}/status", {"status": status})
        assert r.status_code == 200, r.text


# ── The review lock ──


@pytest.mark.parametrize("status_path", [("review",), ("review", "approved")])
async def test_an_annotator_cannot_write_to_a_sample_under_review(scene, status_path):
    a1, sid, label, owner = scene["a1"], scene["sid"], scene["label"], scene["owner"]
    mine = (await a1.post("/api/annotations", _body(sid, label["id"]))).json()
    await _set_status(owner, sid, "in_progress", "completed", *status_path)

    refused = [
        await a1.post("/api/annotations", _body(sid, label["id"], frame=3)),
        await a1.patch(f"/api/annotations/{mine['id']}", {"frame_number": 9}),
        await a1.delete(f"/api/annotations/{mine['id']}"),
        await a1.put(f"/api/annotations/save/{sid}", {"annotations": []}),
    ]
    assert [r.status_code for r in refused] == [409, 409, 409, 409]
    assert "read-only" in refused[0].json()["detail"]

    # Nothing changed: the annotation the review is looking at is intact.
    still = (await a1.get(f"/api/annotations/{mine['id']}")).json()
    assert still["frame_number"] == 0


async def test_reviewers_and_managers_keep_writing_during_review(scene):
    """Recording corrections is what the review stage is for."""
    sid, label, owner, rev = scene["sid"], scene["label"], scene["owner"], scene["rev"]
    original = (await scene["a1"].post("/api/annotations", _body(sid, label["id"]))).json()
    await _set_status(owner, sid, "in_progress", "completed", "review")

    correction = await rev.post(
        "/api/annotations", _body(sid, label["id"], frame=2, adjudicates_id=original["id"])
    )
    assert correction.status_code == 201, correction.text
    assert (
        await owner.post("/api/annotations", _body(sid, label["id"], frame=5))
    ).status_code == 201


async def test_once_approved_nobody_writes_until_the_review_is_re_opened(scene):
    """An approval vouches for every layer as it is: the reviewer's and a
    manager's own layers are read-only too, with the way to change them."""
    sid, label, owner, rev = scene["sid"], scene["label"], scene["owner"], scene["rev"]
    mine = (await rev.post("/api/annotations", _body(sid, label["id"]))).json()
    await _set_status(owner, sid, "in_progress", "completed", "review")
    await rev.post(f"/api/samples/{sid}/final/build", {})
    await _set_status(rev, sid, "approved")

    refused = [
        await rev.post("/api/annotations", _body(sid, label["id"], frame=3)),
        await rev.patch(f"/api/annotations/{mine['id']}", {"frame_number": 9}),
        await rev.delete(f"/api/annotations/{mine['id']}"),
        await rev.put(f"/api/annotations/save/{sid}", {"annotations": []}),
        await owner.post("/api/annotations", _body(sid, label["id"], frame=5)),
        await rev.post("/api/tracking/runs", {"sample_id": sid}),
    ]
    assert [r.status_code for r in refused] == [409] * 6
    for r in refused:
        assert r.json()["detail"] == (
            "This sample is approved, so it is read-only. Re-open its review to change it."
        )

    await _set_status(rev, sid, "review")
    assert (await rev.post("/api/annotations", _body(sid, label["id"], frame=3))).status_code == 201


async def test_a_sample_sent_back_is_writable_again(scene):
    a1, sid, label, owner, rev = (scene[k] for k in ("a1", "sid", "label", "owner", "rev"))
    await _set_status(owner, sid, "in_progress", "completed", "review")
    assert (await a1.post("/api/annotations", _body(sid, label["id"]))).status_code == 409
    await _set_status(rev, sid, "in_progress")  # the reviewer sends it back
    assert (await a1.post("/api/annotations", _body(sid, label["id"]))).status_code == 201


async def test_before_review_an_annotator_writes_freely(scene):
    a1, sid, label, owner = scene["a1"], scene["sid"], scene["label"], scene["owner"]
    for status in ("in_progress", "completed"):
        await _set_status(owner, sid, status)
        r = await a1.post("/api/annotations", _body(sid, label["id"], frame=1))
        assert r.status_code == 201, r.text
