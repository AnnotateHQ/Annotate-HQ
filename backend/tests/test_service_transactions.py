"""Services leave the caller's transaction to the caller: a refusal undoes the
service's own insert only, and a computation ends the transaction only when
the caller asks it to."""

import uuid

import pytest
from sqlalchemy import false, select

from src.models.organization import Organization
from src.models.workspace import Workspace
from src.services import agreement_service, organization_service, workspace_service


async def test_a_workspace_slug_taken_undoes_only_the_new_workspace(project, db_session):
    ws = await db_session.get(Workspace, uuid.UUID(project["ws"]["id"]))
    assert ws is not None
    ws.description = "changed in the same transaction"
    await db_session.flush()

    with pytest.raises(ValueError, match="slug already exists"):
        await workspace_service.create_workspace(
            db_session, ws.organization_id, "Again", project["ws"]["slug"]
        )
    assert db_session.in_transaction()
    again = await db_session.execute(
        select(Workspace.description)
        .where(Workspace.id == ws.id)
        .execution_options(populate_existing=True)
    )
    assert again.scalar_one() == "changed in the same transaction"
    await db_session.rollback()


async def test_an_organization_slug_taken_meanwhile_undoes_only_the_new_one(
    project, db_session, monkeypatch
):
    """Two creates at once both pass the check for the slug; the unique
    constraint decides, and the loser's other work stays."""
    org = await db_session.get(Organization, uuid.UUID(project["org"]["id"]))
    assert org is not None
    org.description = "changed in the same transaction"
    await db_session.flush()

    real = organization_service.select
    monkeypatch.setattr(organization_service, "select", lambda *what: real(*what).where(false()))
    with pytest.raises(ValueError, match="slug already exists"):
        await organization_service.create_organization(
            db_session, uuid.UUID(project["owner"].id), "Again", project["org"]["slug"]
        )
    monkeypatch.setattr(organization_service, "select", real)
    assert db_session.in_transaction()
    again = await db_session.execute(
        select(Organization.description)
        .where(Organization.id == org.id)
        .execution_options(populate_existing=True)
    )
    assert again.scalar_one() == "changed in the same transaction"
    await db_session.rollback()


async def test_agreement_ends_the_transaction_only_when_asked(
    project, make_user, add_member, make_label, db_session
):
    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    raters = [await make_user(f"Rater {i}") for i in range(2)]
    for rater in raters:
        await add_member(owner, project["org"]["slug"], rater, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [rater.id for rater in raters], "reviewer_ids": []},
    )
    assert r.status_code == 200, r.text
    for rater in raters:
        r = await rater.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": 0,
                "annotation_type": "point",
                "geometry": {"points": [[1, 1]]},
            },
        )
        assert r.status_code == 201, r.text

    figures = await agreement_service.compute_agreement(db_session, uuid.UUID(sid))
    assert figures["annotator_count"] == 2
    assert db_session.in_transaction()

    released: list[bool] = []

    async def release() -> None:
        released.append(True)
        await db_session.commit()

    await agreement_service.compute_agreement(db_session, uuid.UUID(sid), release=release)
    assert released
    assert not db_session.in_transaction()


def test_every_refusal_of_a_service_gives_its_status_the_same_way():
    from src.services.detection_service import DetectionRefused
    from src.services.errors import ServiceRefused
    from src.services.sample_service import SampleUpdateRefused
    from src.services.segment_service import SegmentRefused
    from src.services.tracking_service import TrackingRefused

    for refusal in (DetectionRefused, SampleUpdateRefused, SegmentRefused, TrackingRefused):
        exc = refusal("Not now.", 409)
        assert isinstance(exc, ServiceRefused)
        assert (str(exc), exc.status) == ("Not now.", 409)
    assert refusal("Bad.").status == 400
    assert isinstance(SampleUpdateRefused("x", 400), ValueError)
