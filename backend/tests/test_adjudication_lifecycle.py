"""What happens to a reviewer's decisions when the things around them go away.

Adjudication spans three tables, and each link between them has a deletion
rule chosen by hand: verdicts cascade from the annotation they judge, the
correction link survives its original, and a verdict outlives the reviewer who
recorded it. The rules are declared in a migration. A wrong rule would either
leave rows pointing at things that no longer exist or silently destroy
someone's work as a side effect of an unrelated delete, so each one is tested
here.
"""

import uuid

import pytest_asyncio
from sqlalchemy import delete as sa_delete
from sqlalchemy import func, select

from src.models.adjudication import Adjudication
from src.models.annotation import Annotation
from src.models.user import User
from tests.helpers import PASSWORD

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
async def judged(project, make_user, add_member, make_label):
    """An annotator's annotation, a reviewer's rejection of it, and a correction."""
    owner = project["owner"]
    ann_user = await make_user("Ann")
    rev = await make_user("Rev")
    for u in (ann_user, rev):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [ann_user.id], "reviewer_ids": [rev.id]},
    )
    label = await make_label(owner, project["ws"]["id"])

    original = (await ann_user.post("/api/annotations", _body(sid, label["id"]))).json()
    correction = (
        await rev.post(
            "/api/annotations", _body(sid, label["id"], 4, adjudicates_id=original["id"])
        )
    ).json()
    verdict = (
        await rev.post(
            "/api/adjudications", {"annotation_id": original["id"], "verdict": "rejected"}
        )
    ).json()
    return {
        **project,
        "ann_user": ann_user,
        "rev": rev,
        "sid": sid,
        "label": label,
        "original": original,
        "correction": correction,
        "verdict": verdict,
    }


async def _delete_user(db_session, user_id: str) -> None:
    """Delete the account's row directly in the database.

    The admin route refuses to delete an account that has drawn annotations and
    asks for deactivation instead (test_admin_routes.py). These tests check what
    the database does if such a row is removed anyway.
    """
    await db_session.execute(sa_delete(User).where(User.id == uuid.UUID(str(user_id))))
    await db_session.commit()


async def _count(db_session, model, **where) -> int:
    stmt = select(func.count()).select_from(model)
    for col, val in where.items():
        stmt = stmt.where(getattr(model, col) == val)
    return (await db_session.execute(stmt)).scalar_one()


# ── A verdict cannot outlive what it judges ──


async def test_deleting_the_annotation_takes_its_verdicts_with_it(judged, db_session):
    """An annotator withdrawing their own work leaves no orphan judgement.

    A verdict pointing at an annotation that no longer exists would show up in
    the review panel as a decision about nothing.
    """
    original_id = judged["original"]["id"]
    assert await _count(db_session, Adjudication, annotation_id=original_id) == 1

    assert (await judged["ann_user"].delete(f"/api/annotations/{original_id}")).status_code == 204
    assert await _count(db_session, Adjudication, annotation_id=original_id) == 0


async def test_the_reviewers_correction_survives_the_original(judged, db_session):
    """Deleting the original must not destroy the reviewer's own drawing.

    The link is SET NULL rather than CASCADE for exactly this: the correction is
    work somebody did, and it should degrade to an ordinary annotation of theirs
    rather than disappear because the annotator changed their mind.
    """
    await judged["ann_user"].delete(f"/api/annotations/{judged['original']['id']}")

    still = (
        await db_session.execute(
            select(Annotation).where(Annotation.id == judged["correction"]["id"])
        )
    ).scalar_one_or_none()
    assert still is not None, "the reviewer's correction was destroyed with the original"
    await db_session.refresh(still)
    assert still.adjudicates_id is None, "the link should be cleared, not left dangling"


# ── Deleting further up the tree ──


async def test_deleting_the_sample_clears_its_adjudications(judged, db_session):
    """Nothing about a deleted sample should survive it."""
    assert await _count(db_session, Adjudication) == 1
    r = await judged["owner"].delete(f"/api/samples/{judged['sid']}", {"password": PASSWORD})
    assert r.status_code == 204
    assert await _count(db_session, Adjudication) == 0
    assert await _count(db_session, Annotation, sample_id=judged["sid"]) == 0


async def test_deleting_the_dataset_clears_them_too(judged, db_session):
    """The cascade has to reach through two levels, not just one."""
    r = await judged["owner"].delete(f"/api/datasets/{judged['ds']['id']}", {"password": PASSWORD})
    assert r.status_code == 204
    assert await _count(db_session, Adjudication) == 0


# ── A decision outlives the person who made it ──


async def test_a_verdict_survives_its_reviewer_leaving(judged, db_session, superuser, password):
    """Removing someone's account must not quietly reverse their decisions.

    The reviewer's name is lost with the account, but the judgement stays:
    deleting the account of someone who left must not silently un-reject
    annotations they rejected months earlier.
    """
    await _delete_user(db_session, judged["rev"].id)

    rows = (
        (
            await db_session.execute(
                select(Adjudication).where(Adjudication.annotation_id == judged["original"]["id"])
            )
        )
        .scalars()
        .all()
    )
    assert len(rows) == 1, "the verdict vanished with its author"
    assert rows[0].reviewer_id is None
    assert rows[0].verdict.value == "rejected"


async def test_the_correction_survives_its_author_leaving(judged, db_session, superuser, password):
    """The reviewer's corrections stay too, without an author rather than deleted.

    This matches how other annotations treat a deleted author: the work remains
    and only the attribution is lost.
    """
    await _delete_user(db_session, judged["rev"].id)
    correction = (
        await db_session.execute(
            select(Annotation).where(Annotation.id == judged["correction"]["id"])
        )
    ).scalar_one_or_none()
    assert correction is not None
    await db_session.refresh(correction)
    assert correction.created_by_id is None
    # And it still points at what it corrects, since that annotation is untouched.
    assert str(correction.adjudicates_id) == judged["original"]["id"]
