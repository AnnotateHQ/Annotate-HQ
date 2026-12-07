import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.session import get_db
from src.dependencies import assert_video_settled, authorize_sample, get_current_user
from src.models.sample import Sample
from src.models.user import User
from src.schemas.review import (
    CommentCreateRequest,
    CommentResponse,
    ReviewCreateRequest,
    ReviewResolveRequest,
    ReviewResponse,
)
from src.services import access, annotation_service
from src.services import review_service as review_svc
from src.services.sample_metrics import hidden_authors

router = APIRouter(prefix="/reviews", tags=["reviews"])

# Every route here requires a role on the sample (annotator, reviewer, or a
# manager of the organization), the same requirement as opening the sample
# itself. Organization membership alone is not enough: a member with no part
# in a sample must not read its issues (frame numbers and regions included)
# or post to them.


def _comment_to_response(comment, user_name: str | None) -> dict:
    return {
        "id": comment.id,
        "review_id": comment.review_id,
        "user_id": comment.user_id,
        "user_name": user_name,
        "text": comment.text,
        "created_at": comment.created_at,
    }


def _review_to_response(review, hidden: set[uuid.UUID] | frozenset = frozenset()) -> dict:
    """Convert a Review ORM object to a response dict with user info, leaving
    out the comments of anyone in ``hidden`` (see _hidden)."""
    comments = [
        _comment_to_response(c, c.user.full_name if c.user else None)
        for c in review.comments or []
        if c.user_id is None or c.user_id not in hidden
    ]
    return {
        "id": review.id,
        "sample_id": review.sample_id,
        "frame_number": review.frame_number,
        "region": review.region,
        "created_by_id": review.created_by_id,
        "created_by_name": review.created_by.full_name if review.created_by else None,
        "resolved": review.resolved,
        "resolved_by_id": review.resolved_by_id,
        "comments": comments,
        "created_at": review.created_at,
    }


def _hidden(sample: Sample, user: User) -> set[uuid.UUID]:
    """Return the users whose issues and comments the caller must not see.

    Annotators work blind on issues as on annotations: someone annotating the
    sample sees their own issues and those of its reviewers and managers, but
    not the other annotators' issues or their comments in a thread."""
    return hidden_authors(sample, user.id)


def _visible(review, hidden: set[uuid.UUID]) -> bool:
    return review.created_by_id is None or review.created_by_id not in hidden


async def _review_for(db: AsyncSession, review_id: uuid.UUID, user: User):
    """Return the issue if the caller may see it, and whose comments to hide.

    Another annotator's issue is reported as not found (404), as their
    annotations are."""
    review = await review_svc.get_review(db, review_id)
    if review is None:
        raise HTTPException(status_code=404, detail="Issue not found")
    sample = await authorize_sample(db, review.sample_id, user, require_assigned=True)
    hidden = _hidden(sample, user)
    if not _visible(review, hidden):
        raise HTTPException(status_code=404, detail="Issue not found")
    return review, hidden


@router.get("", response_model=list[ReviewResponse])
async def list_reviews(
    sample_id: uuid.UUID,
    resolved: bool | None = None,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    sample = await authorize_sample(db, sample_id, current_user, require_assigned=True)
    hidden = _hidden(sample, current_user)
    reviews = await review_svc.list_reviews(db, sample_id, resolved=resolved)
    return [_review_to_response(r, hidden) for r in reviews if _visible(r, hidden)]


@router.post("", response_model=ReviewResponse, status_code=status.HTTP_201_CREATED)
async def create_review(
    body: ReviewCreateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    sample = await authorize_sample(db, body.sample_id, current_user, require_assigned=True)
    # An issue pinned to a frame or a region belongs to the video it was
    # raised on, like an annotation, so it cannot be added while that video
    # is being replaced.
    if body.frame_number is not None or body.region is not None:
        await assert_video_settled(db, sample)
    if body.frame_number is not None:
        try:
            await annotation_service.assert_issue_frame_inside(db, sample, body.frame_number)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    review = await review_svc.create_review(
        db,
        sample_id=body.sample_id,
        created_by_id=current_user.id,
        text=body.text,
        frame_number=body.frame_number,
        region=body.region.model_dump() if body.region else None,
    )
    return _review_to_response(review)


@router.get("/{review_id}", response_model=ReviewResponse)
async def get_review(
    review_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    review, hidden = await _review_for(db, review_id, current_user)
    return _review_to_response(review, hidden)


@router.put("/{review_id}/resolve", response_model=ReviewResponse)
async def resolve_review(
    review_id: uuid.UUID,
    body: ReviewResolveRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    review, hidden = await _review_for(db, review_id, current_user)
    # Only the review author, the sample's reviewer, or manager+ can flip resolved state.
    is_privileged = (
        current_user.is_superuser
        or review.created_by_id == current_user.id
        or await access.sees_all_layers(db, review.sample_id, current_user)
    )
    if not is_privileged:
        raise HTTPException(
            status_code=403, detail="Only the author or a reviewer can resolve this issue"
        )
    updated = await review_svc.resolve_review(db, review, current_user.id, body.resolved)
    return _review_to_response(updated, hidden)


@router.post(
    "/{review_id}/comments", response_model=CommentResponse, status_code=status.HTTP_201_CREATED
)
async def add_comment(
    review_id: uuid.UUID,
    body: CommentCreateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    await _review_for(db, review_id, current_user)
    comment = await review_svc.add_comment(db, review_id, current_user.id, body.text)
    return _comment_to_response(comment, current_user.full_name)


@router.delete("/{review_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_review(
    review_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    review, _ = await _review_for(db, review_id, current_user)
    if review.created_by_id != current_user.id:
        raise HTTPException(status_code=403, detail="Only the author of the issue can delete it")
    await review_svc.delete_review(db, review)
