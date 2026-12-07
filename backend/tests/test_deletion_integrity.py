"""What survives a delete, and what goes with it.

Deletes cascade through most of the schema, and adjudication adds a table and
two foreign keys to it, so the question is not only whether a delete works but
whether it takes the right things. Each key here encodes a judgement: a verdict
is meaningless without the annotation it judges, but a reviewer's drawing is
their own work and outlives both the verdict and the original it corrected.
"""

import uuid

import pytest_asyncio
from sqlalchemy import delete as sa_delete
from sqlalchemy import func, select

from src.models.adjudication import Adjudication
from src.models.annotation import Annotation
from src.models.user import User
from tests.helpers import PASSWORD

GEOM = {"points": []}


def _body(sid, label_id, frame=0, **over):
    return {
        "sample_id": sid,
        "label_id": label_id,
        "frame_number": frame,
        "annotation_type": "tag",
        "geometry": GEOM,
        **over,
    }


@pytest_asyncio.fixture
async def judged(project, make_user, add_member, make_label):
    """An annotator's annotation, a reviewer's correction of it, and a verdict."""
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
            "/api/annotations", _body(sid, label["id"], frame=5, adjudicates_id=original["id"])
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


async def test_deleting_the_original_keeps_the_reviewers_drawing(judged, db_session):
    """The correction is the reviewer's own work and must outlive what it corrected.

    SET NULL rather than CASCADE on adjudicates_id: losing the original should
    orphan the link, not destroy a second person's annotation.
    """
    await judged["ann_user"].delete(f"/api/annotations/{judged['original']['id']}")

    survivor = (
        await db_session.execute(
            select(Annotation).where(Annotation.id == judged["correction"]["id"])
        )
    ).scalar_one_or_none()
    assert survivor is not None, "the reviewer's correction was destroyed with the original"
    await db_session.refresh(survivor)
    assert survivor.adjudicates_id is None  # link cleared, drawing intact


async def test_deleting_the_original_takes_its_verdict(judged, db_session):
    """A verdict about a row that no longer exists is not worth keeping."""
    await judged["ann_user"].delete(f"/api/annotations/{judged['original']['id']}")

    left = (
        await db_session.execute(
            select(func.count(Adjudication.id)).where(
                Adjudication.annotation_id == judged["original"]["id"]
            )
        )
    ).scalar_one()
    assert left == 0


async def test_deleting_the_sample_removes_verdicts_too(judged, db_session):
    """Adjudications hang off annotations, which hang off the sample.

    Worth asserting rather than assuming: the cascade reaches the adjudications
    table through a chain, and a missing link would surface as a foreign-key
    error on an ordinary sample delete.
    """
    r = await judged["owner"].delete(f"/api/samples/{judged['sid']}", {"password": PASSWORD})
    assert r.status_code == 204, r.text

    assert (await db_session.execute(select(func.count(Adjudication.id)))).scalar_one() == 0
    assert (
        await db_session.execute(
            select(func.count(Annotation.id)).where(Annotation.sample_id == judged["sid"])
        )
    ).scalar_one() == 0


async def test_deleting_the_dataset_removes_everything_beneath_it(judged, db_session):
    """The whole chain in one go, with adjudications at the end of it."""
    r = await judged["owner"].delete(f"/api/datasets/{judged['ds']['id']}", {"password": PASSWORD})
    assert r.status_code == 204, r.text
    assert (await db_session.execute(select(func.count(Adjudication.id)))).scalar_one() == 0
    assert (await db_session.execute(select(func.count(Annotation.id)))).scalar_one() == 0


async def _delete_user(db_session, user_id) -> None:
    """Delete the account's row directly in the database.

    The admin route refuses to delete an account that has drawn annotations and
    asks for deactivation instead (test_admin_routes.py). These tests check what
    the database does if such a row is removed anyway.
    """
    await db_session.execute(sa_delete(User).where(User.id == uuid.UUID(str(user_id))))
    await db_session.commit()


async def test_deleting_the_reviewer_keeps_their_verdict_anonymous(
    judged, db_session, superuser, client, password
):
    """A verdict is a fact about the work; the account leaving does not undo it.

    reviewer_id is SET NULL, matching how annotation authorship survives a
    deleted account, so history stays readable with the name dropped.
    """
    await _delete_user(db_session, judged["rev"].id)

    row = (
        await db_session.execute(
            select(Adjudication).where(Adjudication.id == judged["verdict"]["id"])
        )
    ).scalar_one_or_none()
    assert row is not None, "the verdict vanished with the reviewer's account"
    await db_session.refresh(row)
    assert row.reviewer_id is None
    assert row.verdict.value == "rejected"  # the decision itself is intact


async def test_deleting_the_reviewer_keeps_their_correction(
    judged, db_session, superuser, client, password
):
    """The reviewer's drawing survives too, without an owner, as an annotator's would."""
    await _delete_user(db_session, judged["rev"].id)
    correction = (
        await db_session.execute(
            select(Annotation).where(Annotation.id == judged["correction"]["id"])
        )
    ).scalar_one_or_none()
    assert correction is not None
    await db_session.refresh(correction)
    assert correction.created_by_id is None
    # str(): the column returns a UUID, while the API returned its string form.
    assert (
        str(correction.adjudicates_id) == judged["original"]["id"]
    )  # still marks what it corrects
