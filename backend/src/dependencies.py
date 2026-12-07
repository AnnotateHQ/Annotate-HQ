import uuid
from typing import TypeVar
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.exc import InvalidRequestError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from src import error_codes
from src.audit import set_request_user
from src.config import settings
from src.db.session import get_db
from src.models.dataset import Dataset, VideoStatus
from src.models.detection import DetectionRun
from src.models.organization import MANAGE_ROLES
from src.models.sample import Sample, SampleStatus
from src.models.segment import SegmentRun
from src.models.tracking import TrackingRun
from src.models.user import User
from src.models.workspace import Workspace
from src.services import access, media_words, sam2_gateway
from src.services import dataset_service as ds_svc
from src.services import workspace_service as ws_svc
from src.services._locks import acquire_live_sample_lock
from src.services.auth_service import (
    decode_token,
    get_user_by_id,
    issued_before_password_change,
)
from src.services.errors import Refusal
from src.services.reauth import confirm_password, current_session_id
from src.services.sample_metrics import (
    attach_annotation_counts,
    attach_issue_counts,
    attach_sent_back,
)
from src.services.token_revocation import session_ended


class _SessionBearer(HTTPBearer):
    """FastAPI's bearer check, with the code of a missing session on its 401."""

    def make_not_authenticated_error(self) -> HTTPException:
        refused = super().make_not_authenticated_error()
        return Refusal(
            refused.status_code,
            refused.detail,
            error_codes.NOT_AUTHENTICATED,
            headers=refused.headers,
        )


bearer_scheme = _SessionBearer()


async def get_current_user(
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    db: AsyncSession = Depends(get_db, scope="function"),
) -> User:
    payload = decode_token(credentials.credentials, expected_type="access")
    if payload is None:
        raise Refusal(
            status.HTTP_401_UNAUTHORIZED,
            "Invalid or expired token",
            error_codes.NOT_AUTHENTICATED,
        )
    user = await get_user_by_id(db, payload["sub"])
    if user is None or not user.is_active:
        raise Refusal(
            status.HTTP_401_UNAUTHORIZED,
            "User not found or inactive",
            error_codes.NOT_AUTHENTICATED,
        )
    # Reject tokens issued before the last password change (the token contains
    # the account's password stamp, which must still be current). The rule
    # lives with the token code so that the refresh route applies exactly the
    # same one.
    if issued_before_password_change(payload, user):
        raise Refusal(
            status.HTTP_401_UNAUTHORIZED,
            # The message is neutral because the stamp also moves when the
            # email changes.
            "Token no longer valid: the account's sign-in details changed. Sign in again.",
            error_codes.NOT_AUTHENTICATED,
        )
    # Signed out, or ended because a copy of its refresh token was found.
    if await session_ended(payload):
        raise Refusal(
            status.HTTP_401_UNAUTHORIZED,
            "Session ended. Sign in again.",
            error_codes.NOT_AUTHENTICATED,
        )
    # The sign-in session this request belongs to, for what is counted per
    # session (wrong re-entered passwords, services/reauth.py). A token with no
    # session id uses its own id (jti) instead.
    current_session_id.set(str(payload.get("sid") or payload.get("jti") or ""))
    # The account, for the request's log lines (src/audit.py).
    set_request_user(user.id)
    # Return the connection to the pool. Reading the user opened a
    # transaction, and an open transaction keeps its connection for as long as
    # the request lasts, including waits on the AI service and on slow clients;
    # a handful of those could use up the pool and stall everyone else's
    # sign-in. Nothing has been written yet and the user object stays loaded;
    # the route's first query takes a connection again.
    await db.commit()
    return user


def require_same_site(request: Request) -> None:
    """Refuse a cookie-authenticated call that the browser reports as coming from another site.

    The refresh cookie is SameSite=Strict, so a browser that honours the
    attribute never attaches it to a request another site started. This is a
    second check, for browsers that do not: a modern browser states where a
    request came from in Sec-Fetch-Site, and every browser sends Origin on a
    POST. Only the host is compared, because the proxy in front of the API
    rewrites the scheme and drops the port on its way in. A request with
    neither header does not come from a browser and has no ambient cookie, so
    it passes.

    Guards the three routes that read or set the cookie: login, refresh and
    logout. Data routes never need it; they authenticate with the Bearer
    header, which another site cannot make a browser attach.
    """
    if request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(status_code=403, detail="Cross-site request refused")
    origin = request.headers.get("origin")
    if origin is None:
        return
    # "null" (a sandboxed frame, a redirect chain) parses to no host, so it
    # is refused with every other mismatch. The configured origins count as
    # this site too: a proxy that rewrites the Host header (some CDNs do by
    # default) would otherwise refuse every sign-in.
    allowed = {request.url.hostname} | {urlsplit(o).hostname for o in settings.cors_origins}
    if urlsplit(origin).hostname not in allowed - {None}:
        raise HTTPException(status_code=403, detail="Cross-site request refused")


# ── Resource-level authorization helpers ──


async def _assert_org_access(
    db: AsyncSession, org_id: uuid.UUID, user: User, *, require_manage: bool
) -> None:
    """Superusers pass unconditionally; everyone else must be an org member
    (and a manager or higher when ``require_manage``)."""
    if user.is_superuser:
        return
    role = await access.member_role(db, org_id, user.id)
    if role is None:
        raise Refusal(403, "Not a member of this organization", error_codes.NOT_MEMBER)
    if require_manage and role not in MANAGE_ROLES:
        raise Refusal(
            403,
            "Insufficient permissions: manager role or higher required",
            error_codes.INSUFFICIENT_ROLE,
        )


async def authorize_organization(
    db: AsyncSession,
    org_id: uuid.UUID,
    user: User,
    *,
    require_manage: bool = False,
) -> None:
    """Org-level access check: caller must be a member (a manager or higher when
    ``require_manage``). Used by org-wide endpoints like the statistics export."""
    await _assert_org_access(db, org_id, user, require_manage=require_manage)


async def authorize_workspace(
    db: AsyncSession,
    workspace_id: uuid.UUID,
    user: User,
    *,
    require_manage: bool = False,
) -> Workspace:
    """Authorize access to a workspace and return it (404 if missing)."""
    ws = await ws_svc.get_workspace(db, workspace_id)
    if ws is None:
        raise Refusal(404, "Workspace not found", error_codes.WORKSPACE_NOT_FOUND)
    await _assert_org_access(db, ws.organization_id, user, require_manage=require_manage)
    return ws


async def authorize_dataset(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    user: User,
    *,
    require_manage: bool = False,
) -> Dataset:
    """Authorize access to a dataset and return it (404 if missing)."""
    ds = await ds_svc.get_dataset(db, dataset_id)
    if ds is None:
        raise Refusal(404, "Dataset not found", error_codes.DATASET_NOT_FOUND)
    org_id = await access.organization_of_dataset(db, ds.id)
    if org_id is None:
        raise Refusal(404, "Workspace not found", error_codes.WORKSPACE_NOT_FOUND)
    await _assert_org_access(db, org_id, user, require_manage=require_manage)
    return ds


async def authorize_sample(
    db: AsyncSession,
    sample_id: uuid.UUID,
    user: User,
    *,
    require_manage: bool = False,
    require_assigned: bool = False,
    with_counts: bool = False,
) -> Sample:
    """Authorize access to a sample and return it (404 if missing).

    ``require_assigned`` restricts access to users who have a role ON the sample
    (annotator or reviewer) or a management role, so a plain annotator who is
    not assigned to this sample cannot open or act on it. Superusers always pass.

    The sample comes with its assignments. ``with_counts`` adds what a
    SampleResponse shows besides its columns (annotation and open issue
    counts, sent back for changes): three more queries, for the routes that
    return the sample.
    """
    # The sample and its assignments are read in one statement, so they come
    # from the same moment. Read apart, a Mark Complete committed between the
    # two reads gave a sample still in progress whose annotators had all
    # finished.
    row = (
        (
            await db.execute(
                select(Sample, Workspace.organization_id)
                .join(Dataset, Dataset.id == Sample.dataset_id)
                .join(Workspace, Workspace.id == Dataset.workspace_id)
                .where(Sample.id == sample_id)
                .options(joinedload(Sample.assignments))
            )
        )
        .unique()
        .first()
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Sample not found")
    sample, org_id = row
    access.remember_organization(db, sample.dataset_id, org_id)
    await _assert_org_access(db, org_id, user, require_manage=require_manage)
    if require_assigned and not user.is_superuser:
        roles = await access.get_sample_roles(db, sample, user.id)
        if not roles:
            raise HTTPException(status_code=403, detail="You are not assigned to this sample")
    if with_counts:
        await attach_annotation_counts(db, [sample])
        await attach_issue_counts(db, [sample])
        await attach_sent_back(db, [sample])
    return sample


async def get_current_superuser(
    current_user: User = Depends(get_current_user),
) -> User:
    """Dependency that rejects non-superuser requests with 403."""
    if not current_user.is_superuser:
        raise HTTPException(status_code=403, detail="Superuser access required")
    return current_user


async def assert_video_settled(db: AsyncSession, sample: Sample) -> None:
    """Refuse an annotation write (or an issue pinned to a frame) while the
    dataset's video is being replaced or re-timed: annotations are frame
    numbers and positions on one video, and a save made then would be
    attached to frames of the video that is being replaced.

    A new upload clears the stream (hls_path) when it starts; a frame-rate
    change keeps it until the new one is swapped in, but moves every frame.
    So the write is refused while the video is being processed and either no
    stream is left or the run changes the frame rate (the rate it will
    produce, from target_fps, against the rate of the stream being played,
    fps, the same rule the reprocess route uses). A quality change keeps the
    frames, so saves go through during one, on any dataset.

    The dataset row keeps a shared lock until the save commits, so an upload
    or a reprocess starting now (they lock the row) waits for the save, and
    then sees its annotations.
    """
    row = (
        await db.execute(
            select(
                Dataset.video_status,
                Dataset.hls_path,
                Dataset.fps,
                Dataset.source_fps,
                Dataset.target_fps,
                Dataset.media_kind,
            )
            .where(Dataset.id == sample.dataset_id)
            .with_for_update(read=True)
        )
    ).first()
    if row is None or row[0] not in (VideoStatus.uploading, VideoStatus.processing):
        return
    _, hls_path, fps, source_fps, target_fps, kind = row
    if hls_path is not None and not ds_svc.changes_frame_rate(fps, source_fps, target_fps):
        return
    # The message names the actual case: no stream yet (a first upload, or a
    # new video replacing the last one), or the same video moving to another
    # frame rate.
    what = "is being processed" if hls_path is None else "is being re-timed to another frame rate"
    w = media_words.words(kind)
    raise HTTPException(
        status_code=409,
        detail=(
            f"This dataset's {w.video} {what}. Annotations, and issues pinned to a "
            f"{w.frame}, can be saved once it is ready."
        ),
    )


async def authorize_all_layers(
    db: AsyncSession, sample_id: uuid.UUID, user: User, refusal: str
) -> Sample:
    """Return the sample if the caller sees every annotator's layer of it (its
    reviewers, and managers and superusers not annotating it); raise 403 with
    ``refusal`` otherwise."""
    sample = await authorize_sample(db, sample_id, user)
    if not await access.sees_all_layers(db, sample.id, user):
        raise HTTPException(status_code=403, detail=refusal)
    return sample


# Once a sample is handed to review, its annotators stop writing to it: an
# approval vouches for what was there, and it must not change under it.
_REVIEW_LOCKED = {
    SampleStatus.review: "under review",
    SampleStatus.approved: "approved",
}


#: The refusal of any write on an approved sample to someone who sees every
#: layer of it (its reviewers and managers), who can re-open its review.
APPROVED_READ_ONLY = "This sample is approved, so it is read-only. Re-open its review to change it."


async def assert_writable(db: AsyncSession, sample: Sample, user: User) -> None:
    """Refuse an annotation write on a sample that is under review, unless the
    caller sees every layer of it (its reviewers, and managers not annotating
    it), and any annotation write on an approved sample. Reviewers keep
    writing during the review: building and adjusting the final set is what
    the review stage is for. Whoever annotates it, a manager or superuser
    included, is locked like any annotator: their work is what the final set
    is built from. Once approved, nobody's layer changes: the approval vouches
    for every layer as it is, until the review is re-opened.

    Takes the sample's lock first and reads the status and the caller's roles
    again under it. Status and assignment changes take the same lock, so the
    answer stays true until this request's transaction ends, and single-row
    edits and deletes queue behind a save of the same sample instead of
    racing it.
    """
    # The sample may have been deleted while this waited for its lock.
    await acquire_live_sample_lock(db, sample.id)
    # The caller's roles were looked up before the wait, and may have changed
    # during it: they are read again.
    access.forget(db)
    await assert_video_settled(db, sample)
    try:
        await db.refresh(sample, attribute_names=["status", "assigned_to_id", "reviewer_id"])
    except InvalidRequestError as exc:
        # Its dataset was deleted while this waited (deleting a dataset locks
        # the dataset row, not each sample).
        raise HTTPException(status_code=404, detail="Sample not found") from exc
    if not user.is_superuser and not await access.get_sample_roles(db, sample, user.id):
        raise HTTPException(status_code=403, detail="You are not assigned to this sample")
    state = _REVIEW_LOCKED.get(sample.status)
    if state is None:
        return
    if await access.sees_all_layers(db, sample.id, user):
        if sample.status == SampleStatus.approved:
            raise HTTPException(status_code=409, detail=APPROVED_READ_ONLY)
        return
    raise HTTPException(
        status_code=409,
        detail=(
            f"This sample is {state} and read-only for its annotators. "
            "A reviewer can send it back for changes."
        ),
    )


async def assert_may_track(db: AsyncSession, sample: Sample, user: User) -> None:
    """Refuse unless the caller may start or change an AI run (Track, Detect,
    TotalSegmentator) on the sample.

    The rules are those of a save: the caller has a role on the sample, a
    sample under review is read-only for those who annotate it, and an
    approved one for everyone. The shapes are theirs, and an approval vouches
    for what was there."""
    roles = await access.get_sample_roles(db, sample, user.id)
    if not roles and not user.is_superuser:
        raise HTTPException(status_code=403, detail="You are not assigned to this sample")
    sees_all = access.roles_can_see_all_layers(roles, is_superuser=user.is_superuser)
    if sample.status == SampleStatus.approved and sees_all:
        raise HTTPException(status_code=409, detail=APPROVED_READ_ONLY)
    if sample.status in (SampleStatus.review, SampleStatus.approved) and not sees_all:
        raise HTTPException(
            status_code=409,
            detail="This sample is under review and read-only for its annotators.",
        )


RunT = TypeVar("RunT", TrackingRun, DetectionRun, SegmentRun)


async def run_to_stop(
    db: AsyncSession, model: type[RunT], run_id: uuid.UUID, user: User, *, missing: str
) -> RunT:
    """Return an AI run the caller may stop.

    That is their own run, any run on a sample where they see every layer
    (its reviewers and managers), or any run for a superuser, so a runaway
    run of someone who has left can be stopped. Anyone else's run gets a 404
    with ``missing``, as for one that does not exist."""
    run = await db.get(model, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail=missing)
    await authorize_sample(db, run.sample_id, user)
    if (
        run.created_by_id != user.id
        and not user.is_superuser
        and not await access.sees_all_layers(db, run.sample_id, user)
    ):
        raise HTTPException(status_code=404, detail=missing)
    return run


async def release_transaction(db: AsyncSession) -> None:
    """End the read-only transaction before waiting on another service, so the
    request does not keep a pooled database connection through the wait (up
    to ten minutes for a large upload)."""
    await db.commit()


async def confirm_deletion(
    user: User, password: str | None, *, missing: str = "Incorrect password, deletion refused"
) -> None:
    """Refuse a deletion (403) unless ``password`` is the caller's own.

    The message is ``missing`` when no password was given."""
    if not password:
        raise HTTPException(status_code=403, detail=missing)
    if not await confirm_password(user, password):
        raise HTTPException(status_code=403, detail="Incorrect password, deletion refused")


async def confirm_model_deletion(user: User, password: str | None) -> None:
    """confirm_deletion for an AI model, which cannot be rebuilt without its
    training run. With no password the message asks for one, since
    "Incorrect password" would suggest that one had been typed."""
    await confirm_deletion(user, password, missing="Enter your password to delete this model.")


def upload_length(request: Request) -> int:
    """Return the declared size (Content-Length) of an uploaded model file.

    The header is required and must be at most 2 GB, because the file is
    passed on to the AI service as it arrives."""
    said = request.headers.get("content-length", "")
    if not said.isdigit() or int(said) == 0:
        raise HTTPException(411, "Send the file with its size.")
    if int(said) > sam2_gateway.UPLOAD_MAX_BYTES:
        raise HTTPException(413, "The file is larger than 2 GB.")
    return int(said)
