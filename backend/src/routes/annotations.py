import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src import error_codes
from src.db.session import get_db
from src.dependencies import assert_writable, authorize_sample, get_current_user
from src.models.annotation import Annotation
from src.models.sample import SampleStatus
from src.models.user import User
from src.schemas.annotation import (
    AnnotationCreate,
    AnnotationResponse,
    AnnotationSaveRequest,
    AnnotationUpdate,
)
from src.schemas.common import MAX_INT32
from src.services import access, annotation_service
from src.services.errors import Refusal

router = APIRouter(prefix="/annotations", tags=["annotations"])


@router.get("", response_model=list[AnnotationResponse])
async def list_annotations(
    sample_id: uuid.UUID = Query(...),
    frame_number: int | None = Query(None, ge=0, le=MAX_INT32),
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    # Only people with a role on the sample (or a superuser) may read.
    # Reviewers and managers see every layer; assigned annotators see only
    # their own (blind annotation).
    await authorize_sample(db, sample_id, user, require_assigned=True)
    include_all = await access.sees_all_layers(db, sample_id, user)
    rows = await annotation_service.list_annotations_json(
        db, sample_id, frame_number, user_id=user.id, include_all=include_all
    )
    return Response("[" + ",".join(rows) + "]", media_type="application/json")


@router.post("", response_model=AnnotationResponse, status_code=201)
async def create_annotation(
    payload: AnnotationCreate,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    sample = await authorize_sample(db, payload.sample_id, user, require_assigned=True)
    await assert_writable(db, sample, user)
    # Corrections and the final set are for those who see every layer: the
    # sample's reviewers, and managers not annotating it.
    may_adjudicate = payload.adjudicates_id is None or await access.sees_all_layers(
        db, sample.id, user
    )
    may_finalize = payload.is_final and await access.sees_all_layers(db, sample.id, user)
    try:
        return await annotation_service.create_annotation(
            db,
            payload,
            user_id=user.id,
            may_adjudicate=may_adjudicate,
            may_finalize=may_finalize,
            final_frozen=sample.status == SampleStatus.approved,
        )
    except annotation_service.FinalSetFrozen as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except annotation_service.LabelRefused:
        # Answered with its code by the refusal handler (main.py); it is also
        # a ValueError, which the next clause would answer without the code.
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


async def _authorize_annotation(
    db: AsyncSession, annotation_id: uuid.UUID, user: User, *, action: str | None = None
):
    """Load an annotation, authorize sample access, and enforce ownership.

    Other annotators' annotations are hidden (404) on read, or refused (403)
    on write. ``action`` (e.g. "edit", "delete") names the attempted write and
    is None for a read.
    """
    ann = await annotation_service.get_annotation(db, annotation_id)
    if not ann:
        raise HTTPException(status_code=404, detail="Annotation not found")
    sample = await authorize_sample(db, ann.sample_id, user, require_assigned=True)
    if action is not None:
        # A write takes the sample's lock first, then reloads the row and
        # decides on its state under the lock. Deciding before taking the lock
        # would let a concurrent save delete the row in between, or give an
        # unowned row to its own author after this caller was allowed to edit it.
        await assert_writable(db, sample, user)
        ann = (
            await db.execute(
                select(Annotation)
                .where(Annotation.id == annotation_id)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        if ann is None:
            raise HTTPException(status_code=404, detail="Annotation not found")
    # Final set rows are visible to everyone who sees every layer, whoever
    # created them (a row whose creator's account was deleted names nobody).
    # Only the reviewer who created a row may change it, and nobody may once
    # the sample is approved.
    if ann.is_final:
        if not await access.sees_all_layers(db, sample.id, user):
            if action is None:
                raise HTTPException(status_code=404, detail="Annotation not found")
            raise HTTPException(status_code=403, detail=f"Cannot {action} the final set")
        if action is not None:
            if ann.created_by_id != user.id:
                raise HTTPException(
                    status_code=403,
                    detail="Another reviewer is editing this sample's final set. Take it over first.",
                )
            if sample.status == SampleStatus.approved:
                raise HTTPException(status_code=409, detail=annotation_service.FINAL_SET_FROZEN)
    if ann.created_by_id is not None and ann.created_by_id != user.id:
        privileged = await access.sees_all_layers(db, ann.sample_id, user)
        if not privileged:
            # An annotator cannot see a colleague's work, so it is reported as
            # not found.
            if action is None:
                raise HTTPException(status_code=404, detail="Annotation not found")
            raise HTTPException(
                status_code=403, detail=f"Cannot {action} another annotator's annotations"
            )
        # Privileged callers may read another user's annotation, but not change
        # it. An annotation is only ever modified by the person who drew it: a
        # reviewer editing one in place would silently change the record of what
        # an annotator did, corrupting both the audit trail and inter-rater
        # agreement, which compares annotators against each other. Review builds
        # the final set from their work instead.
        if action is not None:
            raise HTTPException(
                status_code=403,
                detail=(
                    f"Cannot {action} another user's annotation. The final set (Final tab) "
                    "is built from their work instead."
                ),
            )
    return ann


@router.get("/{annotation_id}", response_model=AnnotationResponse)
async def get_annotation(
    annotation_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    return await _authorize_annotation(db, annotation_id, user)


@router.patch("/{annotation_id}", response_model=AnnotationResponse)
async def update_annotation(
    annotation_id: uuid.UUID,
    payload: AnnotationUpdate,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    await _authorize_annotation(db, annotation_id, user, action="edit")
    try:
        return await annotation_service.update_annotation(db, annotation_id, payload)
    except annotation_service.LabelRefused:
        # Answered with its code by the refusal handler (main.py); it is also
        # a ValueError, which the next clause would answer without the code.
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.delete("/{annotation_id}", status_code=204)
async def delete_annotation(
    annotation_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    await _authorize_annotation(db, annotation_id, user, action="delete")
    await annotation_service.delete_annotation(db, annotation_id)


@router.put("/save/{sample_id}", response_model=list[AnnotationResponse])
async def save_all(
    sample_id: uuid.UUID,
    body: AnnotationSaveRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    # The editor sends what it knew to be on the server (known_ids), so a save
    # cannot delete work it never saw.
    payloads = body.annotations
    if too_large := annotation_service.save_too_large(payloads):
        raise HTTPException(status_code=400, detail=too_large)
    # Every payload must target the sample in the URL.
    for p in payloads:
        if p.sample_id != sample_id:
            raise HTTPException(
                status_code=400,
                detail="All payload sample_id values must match the URL sample_id",
            )
    sample = await authorize_sample(db, sample_id, user, require_assigned=True)
    await assert_writable(db, sample, user)
    # Corrections and the final set are a reviewer's or a manager's.
    may_adjudicate = not any(
        p.adjudicates_id is not None for p in payloads
    ) or await access.sees_all_layers(db, sample.id, user)
    may_finalize = any(p.is_final for p in payloads) and await access.sees_all_layers(
        db, sample.id, user
    )
    try:
        return await annotation_service.save_all_annotations(
            db,
            sample_id,
            payloads,
            user_id=user.id,
            may_adjudicate=may_adjudicate,
            may_finalize=may_finalize,
            final_frozen=sample.status == SampleStatus.approved,
            known_ids=set(body.known_ids),
            force=body.force,
            known_versions=body.known_versions,
            changes_only=body.changes_only,
        )
    except annotation_service.FinalSetFrozen as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except annotation_service.StaleSave as exc:
        raise Refusal(
            409,
            {
                "code": error_codes.STALE_SAVE,
                "message": (
                    "These annotations were changed since this page loaded them, in "
                    "another tab or on another device. Saving would put the older "
                    "version back."
                ),
                "changed": exc.changed,
                "deleted": exc.deleted,
            },
            error_codes.STALE_SAVE,
        ) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except annotation_service.LabelRefused:
        # Answered with its code by the refusal handler (main.py); it is also
        # a ValueError, which the next clause would answer without the code.
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
