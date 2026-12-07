"""What authorizing a request costs, and that the roles it looks up stay current
(services/access.py keeps them for the rest of the request)."""

import contextlib

import pytest_asyncio
from sqlalchemy import event
from sqlalchemy.engine import Engine
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

from src.db.engine import async_session_factory
from src.models.sample import Sample
from src.models.sample_assignment import SampleAssignment
from src.services import access


@contextlib.contextmanager
def _counted():
    statements: list[str] = []

    def _count(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(Engine, "before_cursor_execute", _count)
    try:
        yield statements
    finally:
        event.remove(Engine, "before_cursor_execute", _count)


@pytest_asyncio.fixture
async def drawn(project, make_user, add_member, make_label):
    owner, slug = project["owner"], project["org"]["slug"]
    annotator = await make_user("Ann")
    await add_member(owner, slug, annotator, "annotator")
    sid = project["sample"]["id"]
    r = await owner.put(f"/api/samples/{sid}/assignments", {"annotator_ids": [annotator.id]})
    assert r.status_code == 200, r.text
    label = await make_label(owner, project["ws"]["id"])
    r = await annotator.post(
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
    return {**project, "annotator": annotator, "ann_id": r.json()["id"]}


async def test_an_annotation_edit_looks_roles_up_once(drawn):
    """Authorizing an edit costs a few queries: the sample with its
    organization, its assignments, the caller's organization role and their
    sample roles, read again once the sample's lock is taken (a change of
    roles may have been waited for). The workspace's labels and datasets are
    not loaded."""
    with _counted() as statements:
        r = await drawn["annotator"].patch(
            f"/api/annotations/{drawn['ann_id']}", {"geometry": {"points": [[9, 9]]}}
        )
    assert r.status_code == 200, r.text
    role_lookups = [s for s in statements if "FROM sample_assignments" in s]
    assert len(role_lookups) <= 3, role_lookups
    assert not any("FROM labels" in s and "workspace_id IN" in s for s in statements)
    assert len(statements) <= 21, "\n".join(statements)


async def test_a_sample_read_has_its_counts(drawn):
    r = await drawn["annotator"].get(f"/api/samples/{drawn['sample']['id']}")
    assert r.status_code == 200, r.text
    assert r.json()["annotation_counts"] == {"point": 1}


async def test_a_sample_and_its_annotators_are_read_at_the_same_moment(drawn):
    """The sample and its assignments come from one statement. Read in two, a
    colleague's Mark Complete committed between them gave a sample still in
    progress whose annotators had all finished ("Waiting for 0 other
    annotators")."""
    with _counted() as statements:
        r = await drawn["annotator"].get(f"/api/samples/{drawn['sample']['id']}")
    assert r.status_code == 200, r.text
    assert [a["role"] for a in r.json()["assignments"]] == ["annotator"]
    first = next(s for s in statements if "FROM samples" in s)
    assert "sample_assignments" in first, first


async def test_roles_are_looked_up_again_after_a_write(drawn, test_db_url, monkeypatch):
    """The roles kept for a request are dropped by any write in it, so a check
    made after the write sees the new assignment."""
    eng = create_async_engine(test_db_url, poolclass=NullPool)
    try:
        async with async_session_factory(bind=eng) as db:
            sample = await db.get(Sample, drawn["sample"]["id"])
            assert sample is not None
            reviewer_id = drawn["owner"].id
            before = await access.get_sample_roles(db, sample, reviewer_id)
            db.add(SampleAssignment(sample_id=sample.id, user_id=reviewer_id, role="reviewer"))
            await db.flush()
            after = await access.get_sample_roles(db, sample, reviewer_id)
            await db.rollback()
            sample = await db.get(Sample, drawn["sample"]["id"])
            assert sample is not None
            undone = await access.get_sample_roles(db, sample, reviewer_id)
    finally:
        await eng.dispose()
    assert "reviewer" not in before
    assert "reviewer" in after
    assert undone == before


async def test_reading_a_user_does_not_read_their_memberships(drawn):
    """Every request reads the signed-in user; their organisation memberships
    are not read with them."""
    from src.models.user import User

    async with async_session_factory() as db:
        with _counted() as statements:
            user = await db.get(User, drawn["annotator"].id)
        assert user is not None
    assert not any("FROM organization_members" in s for s in statements), statements
