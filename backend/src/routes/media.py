import asyncio
import errno
import logging
import os
import shutil
import time
import uuid
from typing import Any, cast

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, Response
from pydantic import ValidationError
from sqlalchemy import CursorResult, exists, select, update
from sqlalchemy.exc import InvalidRequestError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import ClientDisconnect

from src import error_codes
from src.config import settings
from src.db.session import get_db
from src.dependencies import authorize_dataset, get_current_user
from src.models.annotation import Annotation
from src.models.dataset import Dataset, MediaKind, VideoStatus
from src.models.sample import Sample
from src.models.tracking import TrackedObject
from src.models.user import User
from src.models.workspace import Workspace
from src.schemas.media import ReprocessRequest, SeriesChoice, UploadFields
from src.services import (
    clip_join,
    disk_space,
    media_words,
    one_at_a_time,
    stored_upload,
    upload_stream,
)
from src.services import dataset_service as ds_svc
from src.services import scan_service as scan_svc
from src.services.annotation_space import ANNOTATION_RUNG
from src.services.errors import Refusal
from src.services.media_service import SOUND_FILE
from src.services.media_validation import sanitize_filename
from src.services.upload_stream import StreamedUpload, receive_body
from src.services.video_pipeline import (
    Superseded,
    fenced_update,
    link_or_copy,
    older_streams_differ,
    process_video,
    servable_quality_on_disk,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/media", tags=["media"])


def _storage_refusal(exc: BaseException, thing: str = "video") -> str:
    """Return the message for a user whose video (or scan: ``thing``) the
    server could not store.

    A generic "try again" is not enough: when the app cannot write to its
    video folder (common on a fresh Linux install), trying again can never
    work, so the message explains what went wrong.
    """
    if isinstance(exc, PermissionError):
        return (
            f"The server is not allowed to write into its upload folder, so the {thing} "
            "could not be stored. Trying again will not help: whoever runs the "
            "platform needs to make backend/uploads and backend/hls writable (start "
            "it again with the latest version, which does this by itself)."
        )
    if isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
        return (
            f"The server's disk is full, so the {thing} could not be stored. Free some "
            "space, then upload it again."
        )
    reason = exc.strerror if isinstance(exc, OSError) and exc.strerror else None
    return (
        f"The server could not store the {thing}"
        + (f" ({reason})" if reason else "")
        + ". Upload it again; if it keeps failing, whoever runs the platform should "
        "look at the backend's log."
    )


def _move_into_place(incoming: str, final: str) -> None:
    """Rename a received upload to its final name (same folder, so nothing is copied)."""
    os.replace(incoming, final)


def _revalidated_file(request: Request, path: str, media_type: str, st: os.stat_result) -> Response:
    """Return a stream file that the browser caches but revalidates on every use.

    ``st`` is the file's os.stat result. A replaced video reuses the same file
    names (seg_0000.ts, thumbnail.jpg), so a cached copy could show the old
    video's pictures. When the file has not changed the answer is a 304 with
    no body, so seeking back costs one request, not the whole segment again."""
    etag = f'"{st.st_mtime_ns:x}-{st.st_size:x}"'
    headers = {"Cache-Control": "private, no-cache", "ETag": etag}
    asked = {t.strip() for t in request.headers.get("if-none-match", "").split(",")}
    if etag in asked:
        return Response(status_code=304, headers=headers)
    return FileResponse(path, media_type=media_type, headers=headers, stat_result=st)


def _upload_fields(body: StreamedUpload) -> UploadFields:
    """Validate the upload's form fields as a JSON body would be (a 422 naming
    each bad field). An empty field counts as not sent."""
    sent = {k: v for k, v in body.fields.items() if v and k in UploadFields.model_fields}
    try:
        return UploadFields.model_validate(sent)
    except ValidationError as exc:
        raise RequestValidationError(
            [{**err, "loc": ("body", *err["loc"])} for err in exc.errors(include_url=False)]
        ) from exc


@router.post("/{dataset_id}/reset-status")
async def reset_video_status(
    dataset_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Clear a stuck video status, without ever demoting a video that can be served.

    If a complete set of streams exists on disk, the status becomes ``ready``
    again, with ``stream_quality`` set to what is actually on disk (an aborted
    quality upgrade must not leave the column naming a quality that was never
    encoded). Only when nothing servable exists does the status fall back, to a
    retryable error if the uploaded file is still there, else to ``pending``.
    The UI shows ``pending`` as "upload a video", so using it while the streams
    are intact would make the dataset look lost.
    """
    await authorize_dataset(db, dataset_id, current_user, require_manage=True)
    # The row stays locked for the rest of the request. A processing run that
    # finishes at the same moment waits, then finds that the dataset is no
    # longer its own, instead of writing "ready" between the disk check below
    # and this write.
    ds = (
        await db.execute(
            select(Dataset)
            .where(Dataset.id == dataset_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one()
    if ds.video_status not in (VideoStatus.uploading, VideoStatus.processing, VideoStatus.error):
        return {
            "detail": f"Status is already {ds.video_status.value}",
            "dataset_id": str(dataset_id),
        }

    # After a reset no processing run owns the dataset. A run that is still
    # going (the usual reason for a reset) then writes nothing more and leaves
    # the files alone.
    ds.processing_run = None
    hls_base = os.path.join(settings.hls_dir, str(dataset_id))
    quality = await asyncio.to_thread(servable_quality_on_disk, hls_base)
    if quality is not None:
        ds.video_status = VideoStatus.ready
        ds.hls_path = hls_base
        ds.stream_quality = quality
        ds.video_error = None
        ds.processing_progress = None
        await db.commit()
        return {
            "detail": (
                "Scan restored: its files on disk are intact"
                if ds.media_kind == MediaKind.ct
                else f"Video restored: the {quality} streams on disk are intact"
            ),
            "dataset_id": str(dataset_id),
        }

    ds.processing_progress = None
    if await asyncio.to_thread(stored_upload.has_upload, str(dataset_id)):
        # The first processing was cut off (for example the worker restarted, and
        # jobs are not retried), but the uploaded file is still here. A retryable
        # error lets the manager use Reprocess; "pending" would show only the
        # upload area and make them send the whole file again.
        ds.video_status = VideoStatus.error
        ds.video_error_retryable = True
        ds.video_error = (
            "Processing was interrupted before it finished, and the uploaded file is "
            "still on the server: use Reprocess. If that fails too (an upload cut off "
            f"part way), upload the {media_words.words(ds).video} again."
        )
        await db.commit()
        return {
            "detail": "Processing can be restarted with Reprocess",
            "dataset_id": str(dataset_id),
        }
    if ds.made_from:
        # A video made of clips of other videos (clip_join) has no file until
        # its clips are joined, and Reprocess joins them again.
        ds.video_status = VideoStatus.error
        ds.video_error_retryable = True
        ds.video_error = "Joining the clips was interrupted before it finished: use Reprocess."
        await db.commit()
        return {
            "detail": "Joining the clips can be restarted with Reprocess",
            "dataset_id": str(dataset_id),
        }
    ds.video_status = VideoStatus.pending
    await db.commit()
    return {"detail": "Status reset to pending", "dataset_id": str(dataset_id)}


@router.post(
    "/{dataset_id}/upload",
    openapi_extra={
        "requestBody": {
            "content": {
                "multipart/form-data": {
                    "schema": {
                        "type": "object",
                        "required": ["file"],
                        "properties": {
                            "file": {"type": "string", "format": "binary"},
                            "stream_quality": {"type": "string", "default": ANNOTATION_RUNG},
                            "target_fps": {"type": "number"},
                            "keep_sound": {"type": "boolean", "default": True},
                        },
                    }
                }
            },
            "required": True,
        }
    },
)
async def upload_video(
    dataset_id: uuid.UUID,
    request: Request,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Receive a dataset's video.

    The body is read here, after the caller has been checked, and not as a
    form parameter: FastAPI reads form parameters before it runs any
    dependency, so anyone signed in could otherwise make the server write a
    body of up to the upload limit to its disk, for a dataset they have no
    right to touch, before being refused.
    """
    ds = await authorize_dataset(db, dataset_id, current_user, require_manage=True)
    # One file arriving at a time for a dataset: a second upload sent while
    # the first is arriving is refused before its body is read, rather than
    # written to disk in full and refused afterwards.
    try:
        async with one_at_a_time.claim(f"dataset-upload:{dataset_id}"):
            return await _upload_video(dataset_id, ds, request, background_tasks, db)
    except one_at_a_time.Busy:
        raise HTTPException(
            status_code=409, detail="A file is already being uploaded to this dataset."
        ) from None


async def _upload_video(
    dataset_id: uuid.UUID,
    ds: Dataset,
    request: Request,
    background_tasks: BackgroundTasks,
    db: AsyncSession,
):
    # The kind of file the workspace accepts (video or scan). The error
    # messages below use its wording, and the file's name is checked against
    # it as it arrives. It is read from the workspace rather than the dataset,
    # because a dataset with nothing uploaded yet is recorded as a video.
    workspace_kind = await db.scalar(select(Workspace.kind).where(Workspace.id == ds.workspace_id))
    w = media_words.words(workspace_kind)

    # Prevent concurrent processing
    if ds.video_status in (VideoStatus.uploading, VideoStatus.processing):
        raise Refusal(409, f"{w.Video} is already being processed", error_codes.ALREADY_PROCESSING)

    # Annotations are keyed by frame number and were drawn on the frames of the
    # video that is there now. A different file underneath them would leave
    # every one pointing at a frame that may not exist, or at the wrong moment,
    # so a dataset keeps its video once annotation has started. /reprocess is
    # the path that keeps the source (rebuild the streams, change the quality).
    # In the app the upload area only appears for pending and failed datasets,
    # so there this check covers the recovery case, where after a failed
    # reprocess the manager might try to upload again. Over the API it
    # enforces the rule directly.
    existing = await ds_svc.annotation_count_for_dataset(db, dataset_id)
    if existing:
        # Before any video is uploaded there is nothing to reprocess and no
        # "current video", so the message differs. A scan has no streams and no
        # quality, so for a scan Reprocess reads the file again.
        again = (
            "read it again"
            if w is media_words.SCAN
            else "rebuild the streams or change the quality"
        )
        raise HTTPException(
            status_code=409,
            detail=(
                (
                    f"This dataset already has {existing} annotation(s), drawn before it had "
                    f"a {w.video}. They have no picture under them, so a {w.video} cannot be "
                    f"added beneath them. Delete them, or create a new dataset for the {w.video}."
                )
                if ds.video_filename is None
                else (
                    f"This dataset already has {existing} annotation(s), drawn on the {w.frames} "
                    f"of its current {w.video}. Uploading a different {w.video} would leave them "
                    f"pointing at {w.frames} that no longer match. Use Reprocess to {again}, or "
                    f"create a new dataset for the new {w.video}."
                )
            ),
        )
    pinned = await ds_svc.pinned_review_count_for_dataset(db, dataset_id)
    if pinned:
        raise HTTPException(
            status_code=409,
            detail=(
                f"This dataset has {pinned} issue(s) pinned to {w.frames} or regions of its "
                f"current {w.video}. Uploading a different {w.video} would leave them pointing at "
                f"{w.frames} that no longer match, resolved or not. Delete them first, or "
                f"create a new dataset for the new {w.video}."
            ),
        )

    # Only a multipart upload is read, and only one that can fit: any other
    # body type would be parsed in memory (a form-encoded one at a cost that
    # grows with the square of its size), and this route has no other cap.
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        raise HTTPException(status_code=415, detail="Send the file as multipart/form-data")
    length = request.headers.get("content-length")
    limit = upload_stream.MAX_UPLOAD_SIZE + upload_stream.MAX_BODY_EXTRA
    if length is not None and length.isdigit() and int(length) > limit:
        raise upload_stream.too_large_error()
    room = await asyncio.to_thread(disk_space.upload_room)
    if length is not None and length.isdigit() and int(length) > room:
        raise disk_space.no_room_error(int(length))
    # Release the database connection during the transfer, which can take
    # minutes: keeping it would let a few slow uploads use up the connection
    # pool for everyone. The checks above are repeated where it matters (the
    # compare-and-swap below refuses a dataset that changed in the meantime).
    await db.commit()
    try:
        body = await receive_body(request, workspace_kind, room)
    except ClientDisconnect as exc:
        # The client went away mid-transfer (closed the tab, lost the
        # network). Nothing was stored and nobody will read the answer, but a
        # plain 400 is returned so that this everyday event is not logged as
        # an unhandled server error with a traceback.
        logger.info("Upload for dataset %s cut off by the client", dataset_id)
        raise HTTPException(
            status_code=400, detail="The upload was cut off before it ended."
        ) from exc
    except OSError as exc:
        # The disk refused the file (full, no permission, a missing volume).
        # The dataset itself was not changed.
        logger.exception("Upload failed for dataset %s: %s", dataset_id, exc)
        raise HTTPException(status_code=500, detail=_storage_refusal(exc, w.video)) from exc
    try:
        if body.path is None:
            raise HTTPException(status_code=422, detail="A file is required (field 'file')")
        form = _upload_fields(body)
        return await _receive_upload(
            ds,
            dataset_id,
            body,
            form.stream_quality,
            form.target_fps,
            form.keep_sound,
            background_tasks,
            db,
        )
    finally:
        # Delete the received file if it was not moved into place (the upload
        # was refused, or the dataset changed).
        await body.discard()


async def _release_failed_upload(db: AsyncSession, dataset_id: uuid.UUID, run: uuid.UUID) -> None:
    """Put a dataset whose upload failed back to `pending`.

    If another run has taken the dataset in the meantime (a reset followed by
    a second upload), its state is left alone."""
    await db.rollback()
    try:
        await fenced_update(db, dataset_id, run, video_status=VideoStatus.pending)
    except Superseded:
        pass


async def _receive_upload(
    ds: Dataset,
    dataset_id: uuid.UUID,
    body: StreamedUpload,
    stream_quality: str,
    target_fps: float | None,
    keep_sound: bool,
    background_tasks: BackgroundTasks,
    db: AsyncSession,
):
    # The file has arrived, and its name and first bytes were checked while
    # it arrived (receive_body); it is moved into place below.
    assert body.path is not None
    safe_filename = sanitize_filename(body.filename or "video.mp4")
    upload_path = await asyncio.to_thread(
        stored_upload.new_upload_path, str(dataset_id), safe_filename
    )
    # The id of this upload's processing run (see video_pipeline.process_video).
    # It is written to the row with the status and passed to the job.
    run = uuid.uuid4()
    # Lock the dataset row first, in a statement of its own. An annotation
    # save keeps a shared lock on it while it writes (see
    # dependencies.assert_video_settled), so this waits for any save in
    # progress, and the compare-and-swap below, a new statement, then sees what
    # that save stored. In a single statement the "no annotations" test would
    # read the database as it was before the wait, and could replace the video
    # under annotations drawn in the meantime.
    await db.execute(select(Dataset.id).where(Dataset.id == dataset_id).with_for_update())
    # Atomic compare-and-swap: only flip the row to ``uploading`` if no other
    # request has already done so. Two concurrent uploads would otherwise
    # both pass the earlier ``in (uploading, processing)`` check (separate
    # transactions) and race to overwrite each other's file + HLS output.
    # DML executions are CursorResult at runtime; Result's typing hides rowcount.
    cas = cast(
        CursorResult[Any],
        await db.execute(
            update(Dataset)
            .where(
                Dataset.id == dataset_id,
                Dataset.video_status.notin_([VideoStatus.uploading, VideoStatus.processing]),
                # Checked again here: the transfer may have taken minutes
                # since the check above, and annotations drawn in the meantime
                # would be left pointing at the frames of a video that is gone.
                ~exists(
                    select(Annotation.id)
                    .join(Sample, Sample.id == Annotation.sample_id)
                    .where(Sample.dataset_id == dataset_id)
                ),
                # Objects a run tracked, which are keyed by frame number too
                # (counted with the annotations above).
                ~exists(
                    select(TrackedObject.id)
                    .join(Sample, Sample.id == TrackedObject.sample_id)
                    .where(Sample.dataset_id == dataset_id)
                ),
                # And issues pinned to a frame or a region of this video.
                ~exists(ds_svc.pinned_reviews_of(dataset_id)),
            )
            .values(
                video_status=VideoStatus.uploading,
                video_filename=safe_filename,
                video_error=None,
                # The previous video's streams are removed too (below). If
                # they stayed, a failed run of the new file would let
                # reset-status bring them back as "ready" under the new file's
                # name, size and frame count, and a later reprocess would
                # reuse them for it.
                hls_path=None,
                # A new run: the previous transcode's progress must not be
                # shown as this one's while the upload is still arriving.
                processing_progress=None,
                # Recorded on the row so processing (and any later reprocess) uses
                # the quality chosen for THIS upload.
                stream_quality=stream_quality,
                # NULL keeps the source rate. Capped to the source during
                # processing, so a value above it simply means "keep original".
                # A scan has no rate: its slices are its frames.
                target_fps=None if body.kind == MediaKind.ct else target_fps,
                # Whether processing keeps the sound; a scan has none. The
                # previous video's sound file goes with its streams (below).
                keep_sound=keep_sound and body.kind != MediaKind.ct,
                has_sound=False,
                processing_run=run,
                # A video or a scan, from the file sent; a scan's description
                # is written by its processing.
                media_kind=body.kind,
                scan_meta=None,
                # An uploaded file replaces a video made of clips (clip_join).
                made_from=None,
            ),
        ),
    )
    if cas.rowcount == 0:
        raise HTTPException(
            status_code=409,
            detail=(
                "The dataset changed while the file was arriving (another upload, or "
                "annotations or pinned issues added); nothing was replaced."
            ),
        )
    # Move the previous video's streams aside with one rename before the
    # commit. If they were only deleted after the commit, a reset in between
    # could find them still there and bring them back as "ready" under the
    # new file's name while the deletion went on underneath it.
    live_streams = os.path.join(settings.hls_dir, str(dataset_id))
    replaced = f"{live_streams}.rebuild-replaced-{run.hex[:12]}"
    try:
        if await asyncio.to_thread(os.path.exists, live_streams):
            await asyncio.to_thread(os.rename, live_streams, replaced)
    except OSError:
        # If the disk refuses the rename, the streams are deleted in place
        # after the commit.
        replaced = live_streams
    try:
        await db.commit()
    except Exception:
        # The commit failed, so the row still marks the old video as ready:
        # put its streams back.
        if replaced != live_streams:
            await asyncio.to_thread(os.rename, replaced, live_streams)
        raise
    try:
        await db.refresh(ds)
    except InvalidRequestError:
        # The dataset was deleted just after the commit.
        await db.rollback()
        await asyncio.to_thread(shutil.rmtree, replaced, ignore_errors=True)
        raise HTTPException(status_code=404, detail="Dataset not found") from None
    # The refresh opened a transaction; ending it returns the connection.
    await db.commit()
    # Delete any previous upload files for this dataset so they do not pile
    # up. This happens only now that this request owns the row: done before
    # the compare-and-swap, a second upload that was about to be refused could
    # delete the file the first one was still writing.
    await asyncio.to_thread(stored_upload.delete_uploads, str(dataset_id))
    # A new video replaces the old one only when no annotation exists (checked
    # above), so the old streams are no longer needed.
    await asyncio.to_thread(shutil.rmtree, replaced, ignore_errors=True)
    logger.info("Upload started for dataset %s, saving to %s", dataset_id, upload_path)

    # Moved into place, not copied: the file arrived in the same folder, so
    # this is one rename, whatever its size.
    try:
        await asyncio.to_thread(_move_into_place, body.path, upload_path)
        body.path = None
    except Exception as exc:
        logger.exception("Upload failed for dataset %s: %s", dataset_id, exc)
        await _release_failed_upload(db, dataset_id, run)
        raise HTTPException(
            status_code=500, detail=_storage_refusal(exc, media_words.words(body.kind).video)
        ) from exc

    logger.info("Upload complete for dataset %s (%d bytes)", dataset_id, body.size)

    # Start processing on the Celery worker. If the queue is down, development
    # runs it in-process; a server returns a 503 and records why on the dataset.
    await _dispatch_processing(
        background_tasks,
        str(dataset_id),
        upload_path,
        run_id=str(run),
        db=db,
    )
    return {"detail": "Upload complete, processing started", "dataset_id": str(dataset_id)}


# The in-process fallback runs ffmpeg inside the API container. The Celery
# worker runs a fixed number of encodes at once (its --concurrency); without a
# limit here, a broker outage plus a handful of uploads would start that many
# encodes next to the code that answers every request. One at a time in each
# API process (the production setup runs four), since this shares the API's
# CPU; later ones wait their turn in `uploading`.
_inprocess_transcode_slot = asyncio.Semaphore(1)


async def _run_processing(
    dataset_id: str,
    upload_path: str,
    reuse_rungs: bool = False,
    run_id: str | None = None,
    reprocess: bool = False,
) -> None:
    """Wrapper to run async processing from sync background task context."""
    async with _inprocess_transcode_slot:
        await process_video(
            dataset_id,
            upload_path,
            reuse_rungs=reuse_rungs,
            run_id=run_id,
            reprocess=reprocess,
        )


async def _queue_unreachable(
    db: AsyncSession,
    dataset_id: str,
    run_id: str,
    reprocess: bool,
    w: media_words.Words = media_words.VIDEO,
) -> bool:
    """Record that a dataset's processing job could not be queued.

    The job is not run here either. The message uses the dataset's own
    wording (``w``, video or scan). A dataset that was playing keeps playing
    what it had; a new upload waits, with its file kept, for Reprocess.
    Returns whether the dataset still plays."""
    did, run = uuid.UUID(dataset_id), uuid.UUID(run_id)
    hls_base = os.path.join(settings.hls_dir, dataset_id)
    kept = await asyncio.to_thread(servable_quality_on_disk, hls_base) if reprocess else None
    try:
        if kept is not None:
            # The failure is reported only in the reply to the person who
            # asked. Stored as a warning, it would show "processed with
            # warnings" until a later run, and Reset would not clear it.
            await fenced_update(
                db,
                did,
                run,
                video_status=VideoStatus.ready,
                hls_path=hls_base,
                stream_quality=kept,
                processing_progress=None,
            )
        else:
            await fenced_update(
                db,
                did,
                run,
                video_status=VideoStatus.error,
                video_error_retryable=True,
                video_error=(
                    f"The {w.video} is saved, but it could not be queued for processing: the "
                    f"{w.video} job queue was not answering. Use Reprocess."
                ),
                hls_path=None,
                processing_progress=None,
            )
    except Superseded:
        pass
    return kept is not None


async def _dispatch_processing(
    background_tasks: BackgroundTasks,
    dataset_id: str,
    upload_path: str,
    reuse_rungs: bool = False,
    *,
    run_id: str,
    reprocess: bool = False,
    db: AsyncSession,
) -> None:
    """Hand HLS processing to the Celery worker (off the API process).

    When the queue cannot be reached, development runs the job here as an
    in-process background task. A server (see processes_without_queue in
    config.py) does not: the reason is recorded on the dataset and the caller
    gets a 503.
    """
    try:
        from src.workers.video_tasks import process_video_task

        # The database URL is NOT an argument: it contains the database
        # password, and task arguments are stored in Redis in clear text (and
        # stay in the queue whenever the worker is down). The worker reads its
        # own ANNOTATEHQ_DATABASE_URL.
        # The publish runs off the event loop: when the queue is unreachable it
        # blocks for seconds, and would block every request this process serves.
        await asyncio.to_thread(
            process_video_task.apply_async,
            args=(dataset_id, upload_path),
            kwargs={"reuse_rungs": reuse_rungs, "run_id": run_id, "reprocess": reprocess},
            retry=False,
        )
        logger.info("Queued video processing for dataset %s on Celery", dataset_id)
    except Exception as exc:  # noqa: BLE001 logged; any failure to queue takes the fallback below
        if not settings.processes_without_queue:
            logger.error(
                "Celery enqueue failed for dataset %s (%s); not processed", dataset_id, exc
            )
            w = media_words.words(
                await db.scalar(
                    select(Dataset.media_kind).where(Dataset.id == uuid.UUID(dataset_id))
                )
            )
            kept = await _queue_unreachable(db, dataset_id, run_id, reprocess, w)
            raise HTTPException(
                status_code=503,
                detail=(
                    f"The change did not start: the {w.video} job queue is not answering. "
                    f"The {w.video} stays as it was; try the change again in a few minutes."
                    if kept
                    else f"The {w.video} is saved, but it could not be queued for processing: "
                    f"the {w.video} job queue is not answering. Use Reprocess in a few minutes."
                ),
            ) from None
        logger.warning(
            "Celery enqueue failed for dataset %s (%s); processing in-process instead",
            dataset_id,
            exc,
        )
        background_tasks.add_task(
            _run_processing,
            dataset_id,
            upload_path,
            reuse_rungs=reuse_rungs,
            run_id=run_id,
            reprocess=reprocess,
        )


@router.post("/{dataset_id}/reprocess")
async def reprocess_video(
    dataset_id: uuid.UUID,
    background_tasks: BackgroundTasks,
    body: ReprocessRequest | None = None,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Start HLS processing again for a dataset with an existing upload."""
    ds = await authorize_dataset(db, dataset_id, current_user, require_manage=True)
    w = media_words.words(ds)
    if ds.video_status == VideoStatus.processing:
        raise Refusal(409, f"{w.Video} is already being processed", error_codes.ALREADY_PROCESSING)

    new_quality = body.stream_quality if body else None

    # Work out the frame rate the stream will run at after this request and
    # compare it with the rate it runs at NOW. Two separate questions depend on
    # that comparison: whether the request is allowed (annotations are keyed by
    # frame number, so re-timing moves every one of them), and whether the
    # encoded quality levels ("rungs") on disk are still valid. Asking only
    # "did the field change value?" gets the second one wrong: sending the same
    # target_fps again after an interrupted run would keep out-of-date rungs
    # while the database recorded the new rate, leaving a 60 fps video
    # labelled 30.
    sets_fps = body is not None and "target_fps" in body.model_fields_set
    new_fps = body.target_fps if (body is not None and sets_fps) else ds.target_fps

    source_fps = ds.source_fps or ds.fps
    effective_new = new_fps if (new_fps and source_fps and 0 < new_fps < source_fps) else source_fps
    rate_changes = (
        ds.fps is not None and effective_new is not None and abs(effective_new - ds.fps) > 0.01
    )
    if rate_changes:
        existing = await ds_svc.annotation_count_for_dataset(db, dataset_id)
        existing += await ds_svc.pinned_review_count_for_dataset(db, dataset_id)
        if existing:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"This dataset already has {existing} annotation(s) or pinned issue(s). "
                    "Changing the frame rate would move every one of them onto a different "
                    "frame, so it is only possible before annotation starts."
                ),
            )

    # Streams without a build record may differ from what building them again
    # makes (older_streams_differ): rebuilt, they would show the existing
    # annotations on other pictures than the ones they were drawn on, so a
    # rebuild is refused while annotations or pinned issues exist. The check
    # runs ffprobe here, in the API, on the header of one stream segment the
    # video worker wrote (MPEG-TS only, SEGMENT_INPUT_GUARD), never on an
    # uploaded file: the answer is needed before anything is queued.
    if await asyncio.to_thread(os.path.isdir, os.path.join(settings.hls_dir, str(dataset_id))):
        drawn = await ds_svc.annotation_count_for_dataset(db, dataset_id)
        drawn += await ds_svc.pinned_review_count_for_dataset(db, dataset_id)
        why = await older_streams_differ(ds) if drawn else None
        if why:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"This dataset's streams differ from what building them again would "
                    f"make: {why}. Building them again would show its {drawn} annotation(s) "
                    "or pinned issue(s) on other pictures than the ones they were drawn on, "
                    "so the streams are kept as they are. For another quality or frame "
                    f"rate, upload the {w.video} to a new dataset."
                ),
            )

    # The stored upload files, newest first.
    matching = await asyncio.to_thread(stored_upload.upload_paths, str(dataset_id))
    if not matching:
        # Once annotated, the dataset cannot take a different video (see
        # upload_video), so asking the manager to upload again would not help.
        # The message gives the options that work instead.
        annotated = await ds_svc.annotation_count_for_dataset(db, dataset_id)
        if ds.made_from:
            # A video made of clips whose join did not finish: joined again.
            # The join makes the same frames, so the annotations it was given
            # when it was made (annotation_copy) stay on theirs; only another
            # frame rate would move them.
            if sets_fps and new_fps and annotated:
                raise HTTPException(
                    status_code=409,
                    detail=(
                        f"This dataset already has {annotated} annotation(s). Changing the "
                        "frame rate would move every one of them onto a different frame, so it "
                        "is only possible before annotation starts."
                    ),
                )
            changes: dict[str, Any] = {}
            if new_quality is not None:
                changes["stream_quality"] = new_quality
            if sets_fps:
                changes["target_fps"] = new_fps
            return await _join_again(db, dataset_id, background_tasks, w, changes)
        if annotated:
            raise HTTPException(
                status_code=404,
                detail=(
                    f"No uploaded file found for this dataset, and it has {annotated} "
                    f"annotation(s) drawn on the missing {w.video}, so a different one cannot be "
                    "uploaded over them. Restore the source file from the media backup, or "
                    "create a new dataset."
                ),
            )
        raise HTTPException(
            status_code=404,
            detail="No uploaded file found for this dataset. Please upload it again.",
        )

    upload_path = matching[0]
    # Remove any stale duplicates
    for stale in matching[1:]:
        await asyncio.to_thread(stored_upload.remove_quietly, stale)
    # Atomic compare-and-swap, as in upload_video. A quality change is written
    # in the same statement, so it can never be applied to a row that someone
    # else is processing.
    # DML executions are CursorResult at runtime; Result's typing hides rowcount.
    run = uuid.uuid4()
    new_values: dict[str, Any] = {
        "video_status": VideoStatus.uploading,
        # A reprocess is a new run; see upload_video.
        "processing_progress": None,
        "processing_run": run,
    }
    if new_quality is not None:
        new_values["stream_quality"] = new_quality
    if sets_fps:
        new_values["target_fps"] = new_fps
    # Locked, and the annotation check made again under the lock, as for an
    # upload (see _receive_upload): a save in progress finishes first, and a
    # rate change does not land under annotations drawn meanwhile.
    await db.execute(select(Dataset.id).where(Dataset.id == dataset_id).with_for_update())
    if rate_changes and (
        await ds_svc.annotation_count_for_dataset(db, dataset_id)
        or await ds_svc.pinned_review_count_for_dataset(db, dataset_id)
    ):
        raise HTTPException(
            status_code=409,
            detail=(
                "Annotations or pinned issues were added to this dataset meanwhile. Changing "
                "the frame rate would move every one of them onto a different frame."
            ),
        )
    cas = cast(
        CursorResult[Any],
        await db.execute(
            update(Dataset)
            .where(
                Dataset.id == dataset_id,
                Dataset.video_status.notin_([VideoStatus.uploading, VideoStatus.processing]),
            )
            .values(**new_values),
        ),
    )
    if cas.rowcount == 0:
        raise Refusal(409, f"{w.Video} is already being processed", error_codes.ALREADY_PROCESSING)
    await db.commit()

    # The same stored source file is used, so rungs already on disk stay valid
    # and only the missing ones are encoded (a 720p to 1080p switch is one
    # encode, not three). A rate change is the exception: every rung is
    # re-timed, so they all have to be built again.
    await _dispatch_processing(
        background_tasks,
        str(dataset_id),
        upload_path,
        reuse_rungs=not rate_changes,
        run_id=str(run),
        reprocess=True,
        db=db,
    )
    return {"detail": "Reprocessing started", "dataset_id": str(dataset_id)}


async def _join_again(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    background_tasks: BackgroundTasks,
    w: media_words.Words,
    changes: dict[str, Any],
) -> dict[str, str]:
    """Starts the join of a dataset's clips again (clip_join), as a new run,
    with the request's quality or frame rate ``changes``."""
    run = uuid.uuid4()
    values: dict[str, Any] = {
        **changes,
        "video_status": VideoStatus.uploading,
        "processing_progress": None,
        "processing_run": run,
    }
    cas = cast(
        CursorResult[Any],
        await db.execute(
            update(Dataset)
            .where(
                Dataset.id == dataset_id,
                Dataset.video_status.notin_([VideoStatus.uploading, VideoStatus.processing]),
            )
            .values(**values),
        ),
    )
    if cas.rowcount == 0:
        raise Refusal(409, f"{w.Video} is already being processed", error_codes.ALREADY_PROCESSING)
    await db.commit()
    await clip_join.start(db, str(dataset_id), str(run), background_tasks)
    return {"detail": "Joining the clips again", "dataset_id": str(dataset_id)}


# --- HLS Streaming Endpoints ---


def _stream_file(dataset_id: uuid.UUID, path: str) -> tuple[bool, os.stat_result | None]:
    """Return whether ``path`` resolves inside the dataset's own stream
    directory, and the file's os.stat result when it does (None otherwise).

    The video worker writes that directory and could plant a symbolic link in
    it (or make the directory itself one): a file served through a link that
    points elsewhere could be any file the API can read. Synchronous: called
    once per request through ``asyncio.to_thread``."""
    root = os.path.join(os.path.realpath(settings.hls_dir), str(dataset_id))
    if not os.path.realpath(path).startswith(root + os.sep):
        return False, None
    try:
        return True, os.stat(path)
    except OSError:
        return True, None


@router.get("/{dataset_id}/hls/master.m3u8")
async def hls_master(
    dataset_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    ds = await authorize_dataset(db, dataset_id, current_user)
    if ds.hls_path is None:
        raise HTTPException(status_code=404, detail="Video not ready")
    master = os.path.join(settings.hls_dir, str(dataset_id), "master.m3u8")
    _, st = await asyncio.to_thread(_stream_file, dataset_id, master)
    if st is None:
        raise HTTPException(status_code=404, detail="Master playlist not found")
    # Playlists are tiny and must revalidate: a re-transcode rewrites them in
    # place, and a browser replaying a stale playlist asks for segments that no
    # longer exist. (Without an explicit header the middleware would send
    # no-store, which also works but refetches on every seek.)
    return FileResponse(
        master,
        media_type="application/vnd.apple.mpegurl",
        headers={"Cache-Control": "private, no-cache"},
        stat_result=st,
    )


@router.get("/{dataset_id}/hls/{quality}/playlist.m3u8")
async def hls_playlist(
    dataset_id: uuid.UUID,
    quality: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    ds = await authorize_dataset(db, dataset_id, current_user)
    # Prevent path traversal via quality parameter
    if not quality.isalnum():
        raise HTTPException(status_code=400, detail="Invalid quality parameter")
    if ds.hls_path is None:
        raise HTTPException(status_code=404, detail="Video not ready")
    playlist = os.path.join(settings.hls_dir, str(dataset_id), quality, "playlist.m3u8")
    _, st = await asyncio.to_thread(_stream_file, dataset_id, playlist)
    if st is None:
        raise HTTPException(status_code=404, detail="Playlist not found")
    return FileResponse(
        playlist,
        media_type="application/vnd.apple.mpegurl",
        headers={"Cache-Control": "private, no-cache"},
        stat_result=st,
    )


@router.get("/{dataset_id}/hls/{quality}/{segment}")
async def hls_segment(
    request: Request,
    dataset_id: uuid.UUID,
    quality: str,
    segment: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    ds = await authorize_dataset(db, dataset_id, current_user)
    # Prevent path traversal via quality and segment parameters
    if not quality.isalnum():
        raise HTTPException(status_code=400, detail="Invalid quality parameter")
    if ".." in segment or "/" in segment or "\\" in segment:
        raise HTTPException(status_code=400, detail="Invalid segment name")
    if ds.hls_path is None:
        raise HTTPException(status_code=404, detail="Video not ready")

    seg_path = os.path.join(settings.hls_dir, str(dataset_id), quality, segment)
    inside, st = await asyncio.to_thread(_stream_file, dataset_id, seg_path)
    # The resolved path must still be under this dataset's own directory.
    if not inside:
        raise HTTPException(status_code=400, detail="Invalid path")
    if st is None:
        raise HTTPException(status_code=404, detail="Segment not found")
    # Segments are the heavy, repeated traffic (every seek backwards reads them
    # again), so the browser caches them and revalidates each time (a new video
    # reuses the names).
    return _revalidated_file(request, seg_path, "video/mp2t", st)


@router.get("/{dataset_id}/sound")
async def video_sound(
    request: Request,
    dataset_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Return the sound of a video, which the editor plays in step with the
    pictures: AAC in an MP4 file, starting at the first picture
    (media_service.extract_sound). 404 when the video has none."""
    ds = await authorize_dataset(db, dataset_id, current_user)
    if ds.hls_path is None or not ds.has_sound:
        raise HTTPException(status_code=404, detail="This video has no sound")
    path = os.path.join(settings.hls_dir, str(dataset_id), SOUND_FILE)
    inside, st = await asyncio.to_thread(_stream_file, dataset_id, path)
    if not inside:
        raise HTTPException(status_code=400, detail="Invalid path")
    if st is None:
        raise HTTPException(status_code=404, detail="This video has no sound")
    return _revalidated_file(request, path, "audio/mp4", st)


@router.get("/{dataset_id}/scan/volume")
async def scan_volume(
    request: Request,
    dataset_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Return a CT scan's voxels for the viewer.

    The body is the int16 values (Hounsfield units for a CT), slice after
    slice and row after row, gzipped. The browser unpacks them itself, so it
    can show download progress; their size, spacing and window are on the
    dataset (scan_meta). Like the streams, the file is cached by the browser
    and revalidated each time, so a scan uploaded again under the same name is
    not shown from the old copy."""
    ds = await authorize_dataset(db, dataset_id, current_user)
    if ds.media_kind != MediaKind.ct:
        raise HTTPException(status_code=404, detail="This dataset has a video, not a scan")
    if ds.hls_path is None or ds.video_status != VideoStatus.ready:
        raise HTTPException(status_code=404, detail="Scan not ready")
    path = os.path.join(settings.hls_dir, str(dataset_id), scan_svc.VOLUME_GZ)
    await db.commit()
    inside, st = await asyncio.to_thread(_stream_file, dataset_id, path)
    if not inside:
        raise HTTPException(status_code=400, detail="Invalid path")
    if st is None or st.st_size == 0:
        raise HTTPException(status_code=404, detail="Scan not found")
    return _revalidated_file(request, path, "application/gzip", st)


def _series_name(base: str, series: dict[str, Any]) -> str:
    """Name a dataset after its DICOM series.

    The name is the series description (or else its number), then its number,
    plane and slice thickness, which tell apart series that share a
    description (a scanner may call every series of a study "CT ABDOMEN")."""
    number = series.get("number")
    details = []
    if series.get("description"):
        label = str(series["description"])
        if number is not None:
            details.append(f"series {number}")
    elif number is not None:
        label = f"Series {number}"
    else:
        label = f"{series.get('images', 0)} images"
    if series.get("plane") in ("axial", "coronal", "sagittal"):
        details.append(str(series["plane"]))
    if series.get("thickness"):
        details.append(f"{float(series['thickness']):g} mm")
    if details:
        label += f" ({', '.join(details)})"
    return f"{base} · {label}"[:300]


#: The most datasets "one dataset per series" makes from one zip: each one
#: is read by the video worker, which would otherwise be kept busy for hours
#: by a zip of thousands of small series.
MAX_DATASETS_FROM_ONE_ZIP = 50


@router.post("/{dataset_id}/scan/series")
async def choose_scan_series(
    dataset_id: uuid.UUID,
    body: SeriesChoice,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Choose which series of a DICOM zip a dataset uses.

    Either one of those listed (``series_uid``), or all of them (``each``):
    this dataset then takes the suggested series, and every other series with
    more than one image gets a new dataset in the same workspace, named after
    the series. Each dataset is read from the same uploaded file (linked, not
    copied, where the disk allows)."""
    ds = await authorize_dataset(db, dataset_id, current_user, require_manage=True)
    waiting = (ds.scan_meta or {}).get("choose_series") if ds.media_kind == MediaKind.ct else None
    if not waiting or ds.video_status != VideoStatus.pending:
        raise HTTPException(
            status_code=409, detail="This dataset is not waiting for a series to be chosen."
        )
    by_uid = {str(s["uid"]): s for s in waiting}
    if body.each:
        # This dataset keeps the series offered first (the main axial one;
        # the first by number is often a scout).
        suggested = (ds.scan_meta or {}).get("suggested")
        chosen = suggested if suggested in by_uid else next(iter(by_uid))
        # Series of a single image (scouts, dose screens) get no dataset.
        others = [uid for uid, s in by_uid.items() if uid != chosen and s["images"] > 1]
        if len(others) + 1 > MAX_DATASETS_FROM_ONE_ZIP:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"This zip has {len(others) + 1} series, more than the "
                    f"{MAX_DATASETS_FROM_ONE_ZIP} datasets one zip can make. Choose one series, "
                    "or split the zip."
                ),
            )
    elif body.series_uid in by_uid:
        chosen, others = str(body.series_uid), []
    else:
        raise HTTPException(status_code=400, detail="Choose one of the series listed.")
    source = await asyncio.to_thread(stored_upload.newest_upload, str(dataset_id))
    if source is None:
        raise HTTPException(
            status_code=404, detail="The uploaded file is not there any more. Upload it again."
        )
    filename = ds.video_filename or "scan.zip"
    made: list[tuple[str, str, str]] = []  # (dataset, its file, its run)
    try:
        run = uuid.uuid4()
        # Only if the dataset is still waiting, so of two choices sent at
        # once only one is applied.
        taken = cast(
            CursorResult[Any],
            await db.execute(
                update(Dataset)
                .where(
                    Dataset.id == dataset_id,
                    Dataset.video_status == VideoStatus.pending,
                    Dataset.processing_run.is_(None),
                )
                .values(
                    video_status=VideoStatus.uploading,
                    processing_run=run,
                    processing_progress=None,
                    scan_meta={"series_uid": chosen},
                )
            ),
        )
        if taken.rowcount != 1:
            raise HTTPException(
                status_code=409, detail="A series was chosen for this dataset meanwhile."
            )
        for uid in others:
            other = await ds_svc.create_dataset(
                db, ds.workspace_id, _series_name(ds.name, by_uid[uid]), ds.description
            )
            path = await asyncio.to_thread(stored_upload.new_upload_path, str(other.id), filename)
            await asyncio.to_thread(link_or_copy, source, path)
            other_run = uuid.uuid4()
            made.append((str(other.id), path, str(other_run)))
            other.media_kind = MediaKind.ct
            other.video_filename = filename
            other.scan_meta = {"series_uid": uid}
            other.video_status = VideoStatus.uploading
            other.processing_run = other_run
        await db.commit()
    except BaseException:
        await db.rollback()
        for _id, path, _run in made:
            await asyncio.to_thread(stored_upload.remove_quietly, path)
        raise
    runs = [(str(dataset_id), source, str(run)), *made]
    # Every dataset is passed to processing even if an earlier one fails
    # (a dataset that fails records why).
    failed: HTTPException | None = None
    for target, path, run_id in runs:
        try:
            await _dispatch_processing(background_tasks, target, path, run_id=run_id, db=db)
        except HTTPException as exc:
            failed = failed or exc
    if failed is not None:
        raise failed
    return {"datasets": [target for target, _path, _run in runs]}


# When the worker was last asked for each dataset's missing thumbnail, per
# API process. It is asked at most once every ten minutes per dataset, since
# every dataset list requests each card's thumbnail.
_thumbnail_requested: dict[str, float] = {}
_THUMBNAIL_RETRY_SECONDS = 600


async def _request_thumbnail(dataset_id: str) -> None:
    """Ask the video worker to make a dataset's missing thumbnail.

    The publish runs off the event loop, since it can block for seconds when
    the queue is unreachable."""
    now = time.monotonic()
    asked = _thumbnail_requested.get(dataset_id)
    if asked is not None and now - asked < _THUMBNAIL_RETRY_SECONDS:
        return
    # Entries older than the retry interval are dropped, so the dict keeps
    # only the datasets requested in the last ten minutes.
    for old in [k for k, t in _thumbnail_requested.items() if now - t >= _THUMBNAIL_RETRY_SECONDS]:
        del _thumbnail_requested[old]
    _thumbnail_requested[dataset_id] = now
    try:
        from src.workers.video_tasks import make_thumbnail_task

        await asyncio.to_thread(make_thumbnail_task.apply_async, args=(dataset_id,), retry=False)
    except Exception:  # noqa: BLE001 best effort, logged
        logger.warning("Could not queue a thumbnail for dataset %s", dataset_id)


@router.get("/{dataset_id}/thumbnail")
async def get_thumbnail(
    request: Request,
    dataset_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Return a JPEG thumbnail from the middle frame of the video.

    The thumbnail is made while the video is processed. If it is missing (a
    thumbnail that failed, or a dataset processed without one), the video
    worker is asked to make it, and this returns 404 until it exists, which
    the page shows as a placeholder. The API itself never decodes an uploaded
    file: it has the token signing key and the main database account, which a
    malicious file exploiting a flaw in a video decoder would otherwise
    reach. (It reads the header of a segment the worker wrote only to decide
    on a rebuild, see reprocess_video.)
    """
    ds = await authorize_dataset(db, dataset_id, current_user)
    if ds.video_status != VideoStatus.ready:
        raise HTTPException(status_code=404, detail="Video not ready")

    thumb_path = os.path.join(settings.hls_dir, str(dataset_id), "thumbnail.jpg")
    inside, st = await asyncio.to_thread(_stream_file, dataset_id, thumb_path)
    if not inside:
        raise HTTPException(status_code=404, detail="Thumbnail not found")
    if st is None or st.st_size == 0:
        # The reads are done, so return the connection to the pool before the
        # publish, which can wait on the queue.
        await db.commit()
        await _request_thumbnail(str(dataset_id))
        raise HTTPException(status_code=404, detail="Thumbnail not made yet")
    return _revalidated_file(request, thumb_path, "image/jpeg", st)
