"""Per-annotation ownership: who may see, edit, and delete whose work.

Blind multi-rater annotation depends on these guards: an annotator must never
be able to read or touch a colleague's layer, while reviewers and managers may.
"""

import pytest_asyncio


@pytest_asyncio.fixture
async def two_annotators(project, make_user, add_member, make_label):
    """a1 and a2 assigned to the same sample; a1 owns one annotation."""
    owner, slug = project["owner"], project["org"]["slug"]
    a1 = await make_user("Ann1")
    a2 = await make_user("Ann2")
    rev = await make_user("Rev")
    for u in (a1, a2, rev):
        await add_member(owner, slug, u, "annotator")
    sid = project["sample"]["id"]
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200
    label = await make_label(owner, project["ws"]["id"])
    r = await a1.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "point",
            "geometry": {"points": [[5, 5]]},
        },
    )
    assert r.status_code == 201, r.text
    return {**project, "a1": a1, "a2": a2, "rev": rev, "ann_id": r.json()["id"], "label": label}


async def test_annotator_cannot_read_anothers_annotation(two_annotators):
    # Hidden, not just refused: a 404 leaks nothing about what a1 annotated.
    r = await two_annotators["a2"].get(f"/api/annotations/{two_annotators['ann_id']}")
    assert r.status_code == 404


async def test_annotator_cannot_edit_anothers_annotation(two_annotators):
    r = await two_annotators["a2"].patch(
        f"/api/annotations/{two_annotators['ann_id']}",
        {"geometry": {"points": [[9, 9]]}},
    )
    assert r.status_code == 403


async def test_annotator_cannot_delete_anothers_annotation(two_annotators):
    r = await two_annotators["a2"].delete(f"/api/annotations/{two_annotators['ann_id']}")
    assert r.status_code == 403


async def test_reviewer_cannot_delete_annotators_annotation(two_annotators):
    """A reviewer disagreeing records an adjudication; it does not delete the work.

    Deleting an annotator's annotation would destroy the evidence inter-rater
    agreement is computed from and leave no trace of who decided what.
    Disagreement is recorded rather than applied (see test_adjudications.py);
    the annotation itself only ever changes at the hands of the person who
    drew it.
    """
    r = await two_annotators["rev"].delete(f"/api/annotations/{two_annotators['ann_id']}")
    assert r.status_code == 403
    assert "final set" in r.text.lower()
    # Still there, still the annotator's.
    still = await two_annotators["a1"].get(f"/api/annotations/{two_annotators['ann_id']}")
    assert still.status_code == 200


async def test_owner_can_edit_own_annotation(two_annotators):
    r = await two_annotators["a1"].patch(
        f"/api/annotations/{two_annotators['ann_id']}",
        {"geometry": {"points": [[7, 7]]}},
    )
    assert r.status_code == 200


async def test_geometry_bomb_rejected(two_annotators):
    # A deeply nested / oversized geometry must be refused before it costs memory.
    huge = {"points": [[i, i] for i in range(60_000)]}
    r = await two_annotators["a1"].post(
        "/api/annotations",
        {
            "sample_id": two_annotators["sample"]["id"],
            "label_id": two_annotators["label"]["id"],
            "frame_number": 1,
            "annotation_type": "polygon",
            "geometry": huge,
        },
    )
    assert r.status_code in (400, 413, 422)


async def test_outsider_cannot_create_annotation(project, make_user, make_label):
    label = await make_label(project["owner"], project["ws"]["id"])
    outsider = await make_user("Outsider")
    r = await outsider.post(
        "/api/annotations",
        {
            "sample_id": project["sample"]["id"],
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
        },
    )
    assert r.status_code == 403
