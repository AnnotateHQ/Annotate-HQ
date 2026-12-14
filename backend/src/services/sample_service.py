"""Sample lifecycle: CRUD, status transitions, multi-rater assignments, and the
status/time-log read queries used by statistics."""

import random
import uuid
from collections.abc import Sequence
from datetime import UTC, datetime

from sqlalchemy import delete as sql_delete
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src import error_codes
from src.models.annotation import Annotation
from src.models.dataset import Dataset
from src.models.organization import OrganizationMember
from src.models.sample import Sample, SampleStatus, SampleType
from src.models.sample_assignment import SampleAssignment
from src.models.sample_time_log import SampleTimeLog
from src.models.status_log import SampleStatusLog
from src.models.workspace import Workspace
from src.services import media_words, sample_clips
from src.services._locks import acquire_live_sample_lock
from src.services.errors import ServiceRefused
from src.services.sample_metrics import (
    apply_blind_view,
    attach_annotation_counts,
    attach_issue_counts,
    attach_sent_back,
)

# The app's display name for each status (frontend/src/lib/status.ts), for
# messages shown to people, since "in_progress" is a name from the code.
STATUS_LABELS = {
    SampleStatus.pending: "Pending",
    SampleStatus.in_progress: "In Progress",
    SampleStatus.completed: "Completed",
    SampleStatus.review: "In Review",
    SampleStatus.approved: "Approved",
}


def _restrict_to_assignee(stmt, user_id: uuid.UUID):
    """Narrow a Sample query to the samples this user annotates or reviews.

    Membership spans both the legacy single fields and the multi-rater rows, so
    the join fans a sample out into one row per assignee and DISTINCT collapses
    it back: the legacy predicate matches on every one of those rows, so without
    it a sample with two annotators returns twice to whichever of them is also
    the legacy assignee.
    """
    return (
        stmt.outerjoin(SampleAssignment, SampleAssignment.sample_id == Sample.id)
        .where(
            (Sample.assigned_to_id == user_id)
            | (Sample.reviewer_id == user_id)
            | (SampleAssignment.user_id == user_id),
        )
        .distinct()
    )


async def list_samples(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    *,
    skip: int = 0,
    limit: int | None = None,
    assigned_to: uuid.UUID | None = None,
) -> list[Sample]:
    """The dataset's samples, newest first.

    ``assigned_to`` narrows the list to samples that user annotates or reviews.
    Callers pass it for anyone who does not manage the dataset: a sample on
    which they have no role is one they cannot open, so listing it would only
    offer work that is not theirs to take.

    Ordered by id after the creation time: samples created in one transaction
    share the same time, and without a fixed order a page could repeat or skip
    some of them.
    """
    stmt = (
        select(Sample)
        .where(Sample.dataset_id == dataset_id)
        .options(selectinload(Sample.assignments))
        .order_by(Sample.created_at.desc(), Sample.id.desc())
    )
    if assigned_to is not None:
        stmt = _restrict_to_assignee(stmt, assigned_to)
    if skip:
        stmt = stmt.offset(skip)
    if limit is not None:
        stmt = stmt.limit(limit)
    result = await db.execute(stmt)
    samples = list(result.scalars().all())
    await attach_annotation_counts(db, samples)
    await attach_issue_counts(db, samples)
    await attach_sent_back(db, samples)
    return samples


async def list_samples_of_datasets(
    db: AsyncSession,
    dataset_ids: Sequence[uuid.UUID],
    *,
    assigned_to: uuid.UUID | None = None,
    limit: int | None = None,
) -> list[Sample]:
    """list_samples for several datasets at once (the statistics page), with
    the same ``assigned_to`` narrowing and the same figures attached; the
    newest ``limit`` when given."""
    stmt = (
        select(Sample)
        .where(Sample.dataset_id.in_(dataset_ids))
        .options(selectinload(Sample.assignments))
        .order_by(Sample.created_at.desc(), Sample.id.desc())
    )
    if assigned_to is not None:
        stmt = _restrict_to_assignee(stmt, assigned_to)
    if limit is not None:
        stmt = stmt.limit(limit)
    samples = list((await db.execute(stmt)).scalars().all())
    await attach_annotation_counts(db, samples)
    await attach_issue_counts(db, samples)
    await attach_sent_back(db, samples)
    return samples


def _my_samples_query(user_id: uuid.UUID):
    """Every sample a user annotates or reviews, across all datasets."""
    # Joined to the membership table: an assignment only counts while the
    # person still belongs to the organization. Opening a sample is refused
    # after removal anyway, and the listing must not show it either, since it
    # includes dataset names and colleagues' names.
    return _restrict_to_assignee(
        select(Sample)
        .join(Dataset, Sample.dataset_id == Dataset.id)
        .join(Workspace, Dataset.workspace_id == Workspace.id)
        .join(
            OrganizationMember,
            (OrganizationMember.organization_id == Workspace.organization_id)
            & (OrganizationMember.user_id == user_id),
        ),
        user_id,
    ).order_by(Sample.created_at.desc(), Sample.id.desc())  # id: see list_samples


async def list_my_samples(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    skip: int = 0,
    limit: int | None = None,
) -> list[Sample]:
    """Return all samples assigned to or under review by a user (legacy + multi-rater)."""
    stmt = _my_samples_query(user_id).options(selectinload(Sample.assignments))
    if skip:
        stmt = stmt.offset(skip)
    if limit is not None:
        stmt = stmt.limit(limit)
    result = await db.execute(stmt)
    samples = list(result.scalars().all())
    await attach_annotation_counts(db, samples)
    await attach_issue_counts(db, samples)
    await attach_sent_back(db, samples)
    return samples


def _add_participant(
    roster: dict[tuple[uuid.UUID, str], str],
    uid: uuid.UUID | None,
    role: str,
    user_obj: object,
) -> None:
    """Record one (user, role) participant; None user ids are skipped."""
    if uid is None:
        return
    name = getattr(user_obj, "full_name", None)
    roster[(uid, role)] = name or "Unknown"


async def list_my_samples_enriched(
    db: AsyncSession, user_id: uuid.UUID, *, skip: int = 0, limit: int | None = None
) -> list[dict]:
    """Return user's samples with dataset/workspace/org context, newest
    first (``skip`` and ``limit`` page through them)."""
    stmt = _my_samples_query(user_id).options(
        selectinload(Sample.dataset)
        .selectinload(Dataset.workspace)
        .selectinload(Workspace.organization),
        selectinload(Sample.assignments).selectinload(SampleAssignment.user),
        selectinload(Sample.assigned_to),
        selectinload(Sample.reviewer),
    )
    if skip:
        stmt = stmt.offset(skip)
    if limit is not None:
        stmt = stmt.limit(limit)
    result = await db.execute(stmt)
    samples = list(result.scalars().all())
    await attach_annotation_counts(db, samples)
    await attach_issue_counts(db, samples)
    await attach_sent_back(db, samples)
    await apply_blind_view(db, samples, user_id)

    enriched = []
    for s in samples:
        d = s.dataset
        w = d.workspace if d else None
        o = w.organization if w else None

        # Build the participant roster (legacy single fields + multi-rater rows),
        # de-duped by (user_id, role). The roster is passed explicitly so the
        # helper closes over nothing loop-scoped.
        roster: dict[tuple[uuid.UUID, str], str] = {}
        _add_participant(roster, s.assigned_to_id, "annotator", s.assigned_to)
        _add_participant(roster, s.reviewer_id, "reviewer", s.reviewer)
        for a in s.assignments:
            _add_participant(roster, a.user_id, a.role, a.user)

        participants = [
            {"user_id": uid, "full_name": name, "role": role}
            for (uid, role), name in roster.items()
        ]
        my_roles = sorted({role for (uid, role) in roster if uid == user_id})

        enriched.append(
            {
                "id": s.id,
                "dataset_id": s.dataset_id,
                "name": s.name,
                "sample_type": s.sample_type,
                "start_frame": s.start_frame,
                "end_frame": s.end_frame,
                "keyframes": s.keyframes,
                "status": s.status,
                "assigned_to_id": s.assigned_to_id,
                "reviewer_id": s.reviewer_id,
                "time_spent_seconds": s.viewer_time_spent_seconds,
                "last_frame": s.viewer_last_frame,
                "created_at": s.created_at,
                "annotation_counts": s.annotation_counts,
                "issue_count": s.issue_count,
                "sent_back": s.sent_back,
                "assignments": s.assignment_list,
                "dataset_name": d.name if d else "Unknown",
                "workspace_id": w.id if w else None,
                "workspace_name": w.name if w else "Unknown",
                "workspace_kind": w.kind.value if w else "video",
                "organization_id": o.id if o else None,
                "organization_slug": o.slug if o else "",
                "participants": participants,
                "my_roles": my_roles,
            }
        )
    return enriched


# More frames than any video this app accepts (28 hours at 60 fps). The frame
# count is written by the video worker, which opens uploaded files, so a count
# far above this from a crafted file would otherwise size the lists below.
_MAX_FRAMES = 6_000_000


def _frame_window(frame_count: int, start: int, end: int | None) -> tuple[int, int]:
    """The [lo, hi] frame window a sampling request covers, clamped to the video."""
    frame_count = min(frame_count, _MAX_FRAMES)
    lo = max(0, start)
    hi = min(frame_count - 1, end if end is not None else frame_count - 1)
    return lo, hi


def sampled_frames(
    frame_count: int, start: int, end: int | None, mode: str, percent: float
) -> list[int]:
    """Pick ``percent``% of the frames in [start, end] (clamped to the video),
    either evenly spaced or at random. Returns a sorted, de-duplicated list."""
    lo, hi = _frame_window(frame_count, start, end)
    if hi < lo:
        return []
    pool = range(lo, hi + 1)
    n = min(len(pool), max(1, round(len(pool) * percent / 100)))
    if n >= len(pool):
        return list(pool)
    if mode == "even":
        step = len(pool) / n
        return [pool[min(len(pool) - 1, int(i * step))] for i in range(n)]
    return sorted(random.sample(pool, n))


def reduced_frames(
    frame_count: int, start: int, end: int | None, video_fps: float, target_fps: float
) -> tuple[list[int], int]:
    """Every Nth frame of [start, end], where N is the video's frame rate
    divided by the wanted rate, rounded (29.97 fps to 1 fps keeps every 30th).
    The result is like a video at a lower rate, with evenly spaced frames, so
    tracking can go through them as through any video. Returns the frames and
    N."""
    lo, hi = _frame_window(frame_count, start, end)
    if hi < lo or video_fps <= 0 or target_fps <= 0:
        return [], 1
    stride = max(1, round(video_fps / target_fps))
    return list(range(lo, hi + 1, stride)), stride


def sampled_frames_at_fps(
    frame_count: int, start: int, end: int | None, video_fps: float, target_fps: float
) -> list[int]:
    """Sample [start, end] at a real temporal rate: ``target_fps`` frames per
    second of video. Each index is placed at ``round(i * video_fps/target_fps)``
    so fractional rates (29.97 fps at 5 fps) keep true wall-clock spacing
    instead of drifting the way a fixed integer stride would. A target at or
    above the video's rate keeps every frame."""
    lo, hi = _frame_window(frame_count, start, end)
    if hi < lo or video_fps <= 0 or target_fps <= 0:
        return []
    if target_fps >= video_fps:
        return list(range(lo, hi + 1))
    step = video_fps / target_fps
    frames: list[int] = []
    i = 0
    while (f := lo + round(i * step)) <= hi:
        frames.append(f)
        i += 1
    return sorted(set(frames))


async def _clips_in_video(
    db: AsyncSession, dataset_id: uuid.UUID, ranges: Sequence[Sequence[int]]
) -> list[sample_clips.Clip]:
    dataset = await db.get(Dataset, dataset_id)
    w = media_words.words(dataset)
    frame_count = (dataset.frame_count if dataset else None) or 0
    if frame_count < 1:
        raise ValueError(
            f"{w.Video} {w.frame} count not available yet. Wait for processing to finish."
        )
    clips = sample_clips.merged_clips(ranges, 0, frame_count - 1)
    if not clips:
        raise ValueError(f"None of those {w.frames} are in this {w.video}.")
    if len(clips) > sample_clips.MAX_CLIPS:
        raise ValueError(f"At most {sample_clips.MAX_CLIPS:,} separate {w.clips} in one sample.")
    return clips


async def create_sample(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    name: str,
    sample_type: str = "full_video",
    start_frame: int = 0,
    end_frame: int | None = None,
    sampling_mode: str | None = None,
    sampling_percent: float | None = None,
    sampling_fps: float | None = None,
    clips: Sequence[Sequence[int]] | None = None,
    event: str | None = None,
    copy_from: Sequence[uuid.UUID] = (),
) -> Sample:
    """A new sample of a dataset. A sample of clips starts with a copy of the
    annotations inside its clips on the sample ``copy_from`` of the same
    video (annotation_copy), at its rate (clip_rules), with nobody assigned.
    A video made of clips of other videos takes only whole-video samples and
    samples of clips."""
    if clips is None and (
        sample_type != SampleType.full_video
        or sampling_mode is not None
        or start_frame
        or end_frame is not None
    ):
        made_from = (
            await db.execute(select(Dataset.made_from).where(Dataset.id == dataset_id))
        ).scalar_one_or_none()
        if made_from:
            raise ValueError(
                "A video made of clips takes only full-video samples and samples of clips."
            )
    from src.services import clip_rules

    keyframes = None
    joined: list[tuple[int, int]] = []
    sources: list[Sample] = []
    if clips is not None:
        joined = await _clips_in_video(db, dataset_id, clips)
        start_frame, end_frame = joined[0][0], joined[-1][1]
        keyframes = {"clips": [list(c) for c in joined], **({"event": event} if event else {})}
        if copy_from:
            sources = list(
                (await db.execute(select(Sample).where(Sample.id.in_(list(copy_from)))))
                .scalars()
                .all()
            )
            dataset = await db.get(Dataset, dataset_id)
            words = media_words.words(dataset)
            video = dataset.name if dataset else ""
            if clip_rules.check_choice(sources, words, video) != clip_rules.EVERY_FRAME:
                # At the rate of the samples the clips come from: their frames
                # inside the clips.
                source = sources[0]
                frames = clip_rules.frames_in(sources, joined)
                if not frames:
                    raise ValueError(
                        f"None of the {words.frames} of {source.name} are in these {words.clips}."
                    )
                sample_type = source.sample_type
                keyframes = {
                    **clip_rules.sampled_meta(source, frames, joined),
                    **({"event": event} if event else {}),
                }
    await _assert_inside_video(db, dataset_id, start_frame, end_frame)
    if sampling_mode is not None:
        dataset = await db.get(Dataset, dataset_id)
        w = media_words.words(dataset)
        frame_count = (dataset.frame_count if dataset else None) or 0
        if frame_count < 2:
            raise ValueError(
                f"{w.Video} {w.frame} count not available yet. Wait for processing to finish."
            )
        if sampling_mode == "fps" and w is media_words.SCAN:
            # The page offers no fps option for a scan; a request asking for
            # it is refused rather than sampling slices "per second".
            raise ValueError("A scan has no frame rate: sample its slices at random or evenly.")
        if sampling_mode == "fps":
            video_fps = (dataset.fps if dataset else None) or 0
            if video_fps <= 0:
                raise ValueError(
                    "Video frame rate not available yet, so it cannot be sampled by fps."
                )
            if sampling_fps is None:  # the schema enforces this; kept for direct callers
                raise ValueError("sampling_fps is required for fps sampling")
            if sample_type == SampleType.reduced_fps:
                frames, stride = reduced_frames(
                    frame_count, start_frame, end_frame, video_fps, sampling_fps
                )
                meta: dict = {
                    "frames": frames,
                    "mode": "stride",
                    "stride": stride,
                    "fps": round(video_fps / stride, 3),
                }
            else:
                frames = sampled_frames_at_fps(
                    frame_count, start_frame, end_frame, video_fps, sampling_fps
                )
                meta = {"frames": frames, "mode": "fps", "fps": sampling_fps}
        else:
            if sampling_percent is None:  # the schema enforces this; kept for direct callers
                raise ValueError("sampling_percent is required for percent sampling")
            frames = sampled_frames(
                frame_count, start_frame, end_frame, sampling_mode, sampling_percent
            )
            meta = {"frames": frames, "mode": sampling_mode, "percent": sampling_percent}
        if not frames:
            raise ValueError(f"Sampling produced no {w.frames}. Increase the rate or range.")
        if sample_type != SampleType.reduced_fps:
            sample_type = SampleType.keyframes
        keyframes = meta
    sample = Sample(
        dataset_id=dataset_id,
        name=name,
        sample_type=sample_type,
        start_frame=start_frame,
        end_frame=end_frame,
        keyframes=keyframes,
    )
    db.add(sample)
    await db.flush()
    # A new sample has no annotations or assignments yet, so cache empty
    # counts and the response properties do not trigger a lazy load.
    sample._annotation_counts = {}
    sample._issue_count = 0
    if copy_from and joined:
        from src.services import annotation_copy

        if await annotation_copy.copy_annotations(
            db, sample, annotation_copy.same_frames(copy_from, joined)
        ):
            await attach_annotation_counts(db, [sample])
    return sample


class SampleUpdateRefused(ServiceRefused, ValueError):
    """A refused sample change. It is also a ValueError, like the sample
    service's other refusals."""


async def _assert_inside_video(
    db: AsyncSession, dataset_id: uuid.UUID, start: int, end: int | None
) -> None:
    """Keep a sample's frames inside its video, once the video's length is
    known, so the editor's timeline never reaches frames that do not exist.
    Checked on create as well as on a change, so a range that is wholly past
    the video cannot be created and then refused when edited."""
    dataset = await db.get(Dataset, dataset_id)
    n = dataset.frame_count if dataset is not None else None
    if n and ((end is not None and end > n - 1) or start > n - 1):
        w = media_words.words(dataset)
        raise SampleUpdateRefused(
            f"The {w.video} has {n} {w.frames} ({w.show(0)} to {w.show(n - 1)}): the sample "
            "must stay inside them.",
            422,
        )


async def update_sample(db: AsyncSession, sample: Sample, **fields) -> Sample:
    """Rename a sample, move its frame range or set its own rule.

    An approved sample's rule is fixed along with its final set (the editor
    greys the choice out, and the API refuses it too, so the approved set
    does not become out of date). Its frames stay inside the video
    (_assert_inside_video), and do not change while it is under review or
    approved: the review judged the work on those frames, and moving the
    range would leave shapes outside it on a sample that stays approved. A
    rename is always allowed."""
    if "overlap_rule" in fields:
        await acquire_live_sample_lock(db, sample.id)
        await db.refresh(sample, attribute_names=["status", "overlap_rule"])
        if sample.status == SampleStatus.approved and fields["overlap_rule"] != sample.overlap_rule:
            raise SampleUpdateRefused(
                "This sample is approved, so its rule is fixed. Re-open its review to change it.",
                409,
            )
    if "end_frame" in fields or "start_frame" in fields:
        await acquire_live_sample_lock(db, sample.id)
        await db.refresh(sample, attribute_names=["status", "start_frame", "end_frame"])
        end = fields.get("end_frame", sample.end_frame)
        start = fields.get("start_frame", sample.start_frame) or 0
        moved = (start, end) != (sample.start_frame or 0, sample.end_frame)
        dataset = await db.get(Dataset, sample.dataset_id)
        w = media_words.words(dataset)
        if moved and dataset is not None and dataset.made_from:
            raise SampleUpdateRefused(
                "A video made of clips takes only full-video samples and samples of clips.", 409
            )
        if moved and sample.sample_type == SampleType.clips:
            raise SampleUpdateRefused(
                f"This sample is made of {w.clips}, so its {w.frames} are fixed. Create another "
                "one to change them.",
                409,
            )
        # Its frames are listed (keyframes): a new range would leave them as
        # they were.
        if moved and sample.sample_type in (SampleType.keyframes, SampleType.reduced_fps):
            raise SampleUpdateRefused(
                f"This sample keeps only some of the {w.video}'s {w.frames}, so its {w.frames} "
                "are fixed. Create another one to change them.",
                409,
            )
        if end is not None and end < start:
            raise SampleUpdateRefused(
                f"The sample's last {w.frame} cannot come before its first.",
                422,
            )
        if moved and sample.status == SampleStatus.review:
            raise SampleUpdateRefused(
                f"This sample is under review, so its {w.frames} are fixed. Send it back for "
                "changes before changing them.",
                409,
            )
        if moved and sample.status == SampleStatus.approved:
            raise SampleUpdateRefused(
                f"This sample is approved, so its {w.frames} are fixed. Re-open its review and "
                "send it back before changing them.",
                409,
            )
        await _assert_inside_video(db, sample.dataset_id, start, end)
    for key, value in fields.items():
        setattr(sample, key, value)
    await db.flush()
    return sample


# The message for a manager whose page showed a different roster from the one
# stored.
STALE_ROSTER = (
    "Someone changed this sample's assignments since your page loaded them. "
    "Reload to see them, then try again."
)


def _roster(legacy: uuid.UUID | None, rows: list[SampleAssignment], role: str) -> list[uuid.UUID]:
    """The people with ``role`` on a sample, as the app shows them: the legacy
    single field first, then the assignment rows (lib/assignments.ts merges
    them the same way), each person once."""
    ids = [legacy] if legacy is not None else []
    ids += [r.user_id for r in rows if r.role == role]
    return list(dict.fromkeys(ids))


async def set_sample_assignments(
    db: AsyncSession,
    sample: Sample,
    annotator_ids: list[uuid.UUID] | None,
    reviewer_ids: list[uuid.UUID] | None,
    *,
    org_id: uuid.UUID | None = None,
    changed_by: uuid.UUID | None = None,
    based_on: tuple[set[uuid.UUID], set[uuid.UUID]] | None = None,
) -> Sample:
    """Replace the multi-rater assignment set for a sample (source of truth).

    ``annotator_ids`` or ``reviewer_ids`` None leaves that role's people as
    they are. Legacy ``assigned_to_id`` / ``reviewer_id`` are kept in sync with
    the first of each role so older code paths that read the single fields
    still work.

    ``based_on`` is the (annotators, reviewers) the caller's page showed. When
    it is given and the stored roster differs, nothing changes
    (SampleUpdateRefused, 409). The page sends the whole roster from what it
    loaded, so a page not reloaded since a colleague added an annotator would
    otherwise unassign them again, which could complete the sample without
    their work. Without it, the roster sent replaces whatever is stored.

    The annotators cannot change while the sample is under review or approved
    (409): an annotator added during the review could not save, so the sample
    could be approved without their work, and on an approved sample any change
    would make its final set out of date. Reviewers can change at any time.

    With ``org_id``, everyone named must be a member of it (ValueError if
    not), checked under the organization's lock, taken shared before the
    sample's: a member being removed at the same moment is either gone first
    (and refused here) or removed after, assignments included
    (organization_service._lock_org).
    """
    from sqlalchemy import delete, update

    from src.models.organization import Organization
    from src.services import access

    if org_id is not None:
        await db.execute(
            select(Organization.id).where(Organization.id == org_id).with_for_update(read=True)
        )
    await acquire_live_sample_lock(db, sample.id)
    # Read again under the lock, so the comparisons below see any change
    # committed while this request waited for it.
    await db.refresh(sample, attribute_names=["status", "assigned_to_id", "reviewer_id"])
    rows = list(
        (
            await db.execute(
                select(SampleAssignment)
                .where(SampleAssignment.sample_id == sample.id)
                .order_by(SampleAssignment.created_at, SampleAssignment.id)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    current_annotators = _roster(sample.assigned_to_id, rows, "annotator")
    current_reviewers = _roster(sample.reviewer_id, rows, "reviewer")
    if based_on is not None and based_on != (set(current_annotators), set(current_reviewers)):
        raise SampleUpdateRefused(STALE_ROSTER, 409)
    # De-dupe while preserving order.
    annotators = (
        list(dict.fromkeys(annotator_ids)) if annotator_ids is not None else current_annotators
    )
    reviewers = list(dict.fromkeys(reviewer_ids)) if reviewer_ids is not None else current_reviewers
    if set(annotators) & set(reviewers):
        raise SampleUpdateRefused(
            "A user cannot be both annotator and reviewer on the same sample", 422
        )
    if set(annotators) != set(current_annotators):
        if sample.status == SampleStatus.review:
            raise SampleUpdateRefused(
                "This sample is under review. Send it back for changes before changing its "
                "annotators.",
                409,
                error_codes.SAMPLE_IN_REVIEW,
            )
        if sample.status == SampleStatus.approved:
            raise SampleUpdateRefused(
                "This sample is approved. Re-open its review and send it back before changing "
                "its annotators.",
                409,
                error_codes.SAMPLE_APPROVED,
            )
    if org_id is not None:
        # Check only the people being added: someone already on the sample
        # stays there when their account is deactivated (their work is kept),
        # and checking them again would refuse every change to the sample's
        # people, even a change of reviewers only.
        kept = set(current_annotators) | set(current_reviewers)
        await access.validate_users_in_org(db, org_id, (set(annotators) | set(reviewers)) - kept)

    # Who had already marked their work complete keeps it through the rewrite.
    done = {r.user_id: r.completed_at for r in rows if r.role == "annotator"}
    await db.execute(delete(SampleAssignment).where(SampleAssignment.sample_id == sample.id))
    for uid in annotators:
        db.add(
            SampleAssignment(
                sample_id=sample.id, user_id=uid, role="annotator", completed_at=done.get(uid)
            )
        )
    for uid in reviewers:
        db.add(SampleAssignment(sample_id=sample.id, user_id=uid, role="reviewer"))

    # Written with an explicit UPDATE: setting the attributes on the object
    # loaded before the lock would send no UPDATE when the new value equals
    # that stale copy, leaving another request's committed value in place
    # (assignment rows from one request, legacy columns from the other).
    await db.execute(
        update(Sample)
        .where(Sample.id == sample.id)
        .values(
            assigned_to_id=annotators[0] if annotators else None,
            reviewer_id=reviewers[0] if reviewers else None,
        )
        .execution_options(synchronize_session=False)
    )
    await db.flush()
    await settle_status_to_roster(db, sample.id, changed_by=changed_by)
    # populate_existing overwrites the identity-mapped instance's (stale, empty)
    # assignments collection with the rows just written, and its status.
    result = await db.execute(
        select(Sample)
        .where(Sample.id == sample.id)
        .options(selectinload(Sample.assignments))
        .execution_options(populate_existing=True)
    )
    refreshed = result.scalar_one()
    await attach_annotation_counts(db, [refreshed])
    await attach_issue_counts(db, [refreshed])
    await attach_sent_back(db, [refreshed])
    return refreshed


async def settle_status_to_roster(
    db: AsyncSession, sample_id: uuid.UUID, *, changed_by: uuid.UUID | None
) -> SampleStatus | None:
    """Make the sample's status follow who is assigned to annotate it, and
    return the status it moved to (None: it stayed).

    An annotator added to a completed sample has their part to do, so it is
    in progress again; once the last annotator who had not finished is gone
    (unassigned, removed from the organization, or their account deleted) it
    is completed. Run after every change of who annotates a sample, so a
    sample never stays in progress with every remaining annotator done, which
    would keep its reviewer from starting the review. A sample with no
    annotator assigned keeps its status. The caller has the sample's lock;
    ``changed_by`` is who made the change, for the status log."""
    from sqlalchemy import update

    annotators = await _annotator_rows(db, sample_id)
    if not annotators:
        return None
    status = (
        await db.execute(select(Sample.status).where(Sample.id == sample_id))
    ).scalar_one_or_none()
    all_done = all(a.completed_at for a in annotators)
    moved = None
    if status == SampleStatus.completed and not all_done:
        moved = SampleStatus.in_progress
    elif status == SampleStatus.in_progress and all_done:
        moved = SampleStatus.completed
    if status is None or moved is None:
        return None
    db.add(
        SampleStatusLog(
            sample_id=sample_id,
            from_status=status.value,
            to_status=moved.value,
            user_id=changed_by,
            created_at=_LOGGED_NOW,
        )
    )
    await db.execute(
        update(Sample)
        .where(Sample.id == sample_id)
        .values(status=moved)
        .execution_options(synchronize_session=False)
    )
    await db.flush()
    return moved


async def update_sample_status(
    db: AsyncSession,
    sample: Sample,
    new_status: SampleStatus,
    user_id: uuid.UUID | None = None,
    *,
    permitted: set[tuple[str, str]] | None = None,
) -> Sample:
    """Move a sample to ``new_status`` if the state machine allows it.

    ``permitted`` is the set of (from, to) pairs the caller's role allows, or
    None for no role restriction. It is checked here, after the lock, as well
    as in the route: the route judges the transition against the status it
    read, and another transition can land before the lock is taken. Without
    the second check an annotator asking for completed -> in_progress could
    have it applied as review -> in_progress, which only a reviewer may do.
    """
    # Lock first so that concurrent transitions cannot both pass the
    # valid_transitions check based on the same stale ``sample.status``.
    await acquire_live_sample_lock(db, sample.id)
    # Re-read the row after the lock so the transition is checked against
    # the actual committed state, not the snapshot from before contention.
    await db.refresh(sample, attribute_names=["status"])

    # Each annotator marks their own part complete, and the sample is
    # completed once every assigned annotator has, so the review (which locks
    # their work) cannot start while others are still drawing. Taking it back
    # ("not finished") reopens it until the review starts.
    annotators = await _annotator_rows(db, sample.id)
    mine = next((a for a in annotators if a.user_id == user_id), None)
    own_take_back = False
    if mine is not None and sample.status in (SampleStatus.in_progress, SampleStatus.completed):
        if new_status == SampleStatus.completed:
            # Pressed again (from a second tab, for example) once their part
            # is done: what they ask is already true, so it succeeds like any
            # repeat.
            if mine.completed_at is None:
                mine.completed_at = datetime.now(UTC)
            if not all(a.completed_at for a in annotators):
                await db.flush()
                return sample  # their part is done; the sample waits for the rest
        elif new_status == SampleStatus.in_progress and mine.completed_at is not None:
            mine.completed_at = None
            own_take_back = True
            if sample.status == SampleStatus.in_progress:
                await db.flush()
                return sample  # taken back before the others finished

    # Idempotent: the state the caller wants is already true, for example when
    # two users click "Start Annotating" at once and the second arrives here
    # after the first committed. That is a success, not a "cannot transition"
    # error, and no duplicate status log is written.
    if sample.status == new_status:
        return sample
    valid_transitions = {
        SampleStatus.pending: {SampleStatus.in_progress},
        SampleStatus.in_progress: {SampleStatus.completed, SampleStatus.pending},
        SampleStatus.completed: {SampleStatus.review, SampleStatus.in_progress},
        SampleStatus.review: {SampleStatus.approved, SampleStatus.in_progress},
        SampleStatus.approved: {SampleStatus.review},
    }
    allowed = valid_transitions.get(sample.status, set())
    if new_status not in allowed:
        # Either the sample moved on since the page showed it (the second of
        # an Approve and a Request Changes pressed at once arrives here), or
        # the move is not one its status allows (approving, through the API, a
        # sample whose review was never started). The message covers both.
        now = STATUS_LABELS[sample.status]
        ways = " or ".join(label for status, label in STATUS_LABELS.items() if status in allowed)
        raise ValueError(
            f"A sample that is {now} cannot be moved to {STATUS_LABELS[new_status]} (from {now} "
            f"it can go to {ways}). If your page showed it otherwise, someone changed it a "
            "moment ago: reload to see where it stands."
        )
    if permitted is not None and (sample.status.value, new_status.value) not in permitted:
        raise PermissionError(_role_refusal(sample.status, new_status, permitted))
    if (
        new_status == SampleStatus.completed
        and annotators
        and not all(a.completed_at for a in annotators)
    ):
        # Whoever asks, the sample is complete only when its annotators are.
        # An annotator who cannot finish is unassigned rather than overruled.
        waiting = sum(1 for a in annotators if not a.completed_at)
        raise ValueError(
            f"Waiting for {waiting} of its annotators to mark their work complete. "
            "Unassign an annotator who will not finish."
        )
    moved_back = new_status == SampleStatus.pending or (
        new_status == SampleStatus.in_progress
        and sample.status in (SampleStatus.completed, SampleStatus.review)
    )
    if moved_back and not own_take_back:
        # Sent back for changes, re-opened for editing or put back to
        # pending: every annotator must finish again. Otherwise a re-opened
        # sample would still show "3 of 3 done", and a manager could complete
        # it again without anyone having looked at it. An annotator taking back
        # their own "done" clears only theirs (above).
        for a in annotators:
            a.completed_at = None
        # Annotators kept on it during the review although they had left the
        # organization (organization_service.remove_member) are removed now:
        # the new round of work is not theirs to do, and the sample would wait
        # for them forever.
        await _drop_departed_annotators(db, sample)
    if new_status == SampleStatus.approved:
        # Once its final set has been built, a sample can be approved only if
        # the final set was built from the annotators' current work, since
        # approval means the final set is done.
        from src.services import final_set_service

        blocker = await final_set_service.approval_blocker(db, sample)
        if blocker:
            raise final_set_service.FinalSetOpen(blocker)
    old_status = sample.status
    sample.status = new_status
    # Record the transition.
    log = SampleStatusLog(
        sample_id=sample.id,
        from_status=old_status.value,
        to_status=new_status.value,
        user_id=user_id,
        created_at=_LOGGED_NOW,
    )
    db.add(log)
    await db.flush()
    return sample


def _role_refusal(
    current: SampleStatus, wanted: SampleStatus, permitted: set[tuple[str, str]]
) -> str:
    """Why the caller's role does not allow this move, in the app's words."""
    from src.services import access

    if not permitted:
        # No role on it at all: the caller was unassigned in the meantime
        # (the editor reports that access was lost), rather than having a
        # role that does not allow the move.
        return "You are not assigned to this sample, so you cannot change its status."
    if permitted == access.ANNOTATOR_STATUS_TRANSITIONS:
        # Someone who annotates the sample, a manager assigned to annotate
        # it included (access.allowed_status_transitions).
        if current == SampleStatus.review and wanted == SampleStatus.in_progress:
            # "Not finished" pressed just after the review started: explain
            # that, rather than saying they cannot send the sample back, which
            # they did not ask for.
            return (
                "The review has started, so your Mark Complete can no longer be taken back. "
                "A reviewer can send the sample back for changes."
            )
        if wanted == SampleStatus.approved or current == SampleStatus.review:
            return "You annotate this sample, so you cannot approve it or send it back."
        if wanted == SampleStatus.review:
            return "You annotate this sample, so you cannot start or re-open its review."
    return (
        f"Your role on this sample does not allow moving it from {STATUS_LABELS[current]} "
        f"to {STATUS_LABELS[wanted]}."
    )


# The time a status change is logged: the moment of the insert, made under
# the sample's lock, not the column default (now(), the moment the
# transaction began). Two changes sent at the same instant can begin in one
# order and take the lock in the other; with the transaction start time the
# later one would be logged as the earlier, the history would be out of order,
# and a sample just sent back could lose its "sent back" state.
_LOGGED_NOW = func.clock_timestamp()


async def _drop_departed_annotators(db: AsyncSession, sample: Sample) -> None:
    """Take off the sample the annotators who are no longer members of its
    organization (kept while it was under review or approved)."""
    from sqlalchemy import update

    from src.services import access

    org_id = await access.resolve_org_id(db, sample)
    if org_id is None:
        return
    members = select(OrganizationMember.user_id).where(OrganizationMember.organization_id == org_id)
    await db.execute(
        sql_delete(SampleAssignment)
        .where(
            SampleAssignment.sample_id == sample.id,
            SampleAssignment.role == "annotator",
            SampleAssignment.user_id.not_in(members),
        )
        .execution_options(synchronize_session=False)
    )
    await db.execute(
        update(Sample)
        .where(Sample.id == sample.id, Sample.assigned_to_id.not_in(members))
        .values(assigned_to_id=None)
        .execution_options(synchronize_session=False)
    )
    # The response includes the sample's people: read them again, since the
    # copy loaded before still lists those who left.
    await db.refresh(sample, attribute_names=["assignments", "assigned_to_id"])


async def _annotator_rows(db: AsyncSession, sample_id: uuid.UUID) -> list[SampleAssignment]:
    """The sample's annotator assignments, read fresh (under its lock)."""
    return list(
        (
            await db.execute(
                select(SampleAssignment)
                .where(
                    SampleAssignment.sample_id == sample_id, SampleAssignment.role == "annotator"
                )
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )


async def delete_sample(db: AsyncSession, sample: Sample) -> None:
    """Permanently delete a sample and its annotations, assignments, time/status
    logs and reviews (all ON DELETE CASCADE)."""
    await db.execute(sql_delete(Sample).where(Sample.id == sample.id))
    await db.flush()


async def state_durations_for_dataset(
    db: AsyncSession, dataset_id: uuid.UUID, only_user: uuid.UUID | None = None
) -> dict:
    """Average hours each of the dataset's samples has spent in every status.

    Server-side aggregation for the statistics page: the raw transition log
    grows without bound over a dataset's life, so shipping it to the browser
    scales with history while this response is always six numbers. The walk per
    sample: creation -> first transition counts toward the log's ``from_status``
    (falling back to the sample's current status when there are no logs at
    all), each transition -> next transition counts toward its ``to_status``,
    and the final transition -> now keeps accruing into the current status.

    ``only_user``: only the samples that user annotates or reviews (the ones
    their sample list shows).
    """
    return (await state_durations_for_datasets(db, [dataset_id], only_user))[dataset_id]


async def state_durations_for_datasets(
    db: AsyncSession, dataset_ids: Sequence[uuid.UUID], only_user: uuid.UUID | None = None
) -> dict[uuid.UUID, dict]:
    """state_durations_for_dataset for several datasets at once, by dataset."""
    now = datetime.now(UTC)
    sample_query = select(Sample).where(Sample.dataset_id.in_(dataset_ids))
    if only_user is not None:
        sample_query = _restrict_to_assignee(sample_query, only_user)
    samples = (await db.execute(sample_query)).scalars().all()
    log_query = (
        select(SampleStatusLog)
        .join(Sample, SampleStatusLog.sample_id == Sample.id)
        .where(Sample.dataset_id.in_(dataset_ids))
        .order_by(SampleStatusLog.created_at)
    )
    if only_user is not None:
        log_query = log_query.where(SampleStatusLog.sample_id.in_([s.id for s in samples]))
    logs = (await db.execute(log_query)).scalars().all()
    by_sample: dict[uuid.UUID, list[SampleStatusLog]] = {}
    for log in logs:
        by_sample.setdefault(log.sample_id, []).append(log)

    hours: dict[uuid.UUID, dict[str, float]] = {did: {} for did in dataset_ids}
    counts: dict[uuid.UUID, int] = dict.fromkeys(dataset_ids, 0)

    def _add(dataset_id: uuid.UUID, status: object, delta_hours: float) -> None:
        if delta_hours <= 0:
            return
        key = status.value if hasattr(status, "value") else str(status)
        per = hours[dataset_id]
        per[key] = per.get(key, 0.0) + delta_hours

    for s in samples:
        did = s.dataset_id
        counts[did] += 1
        sample_logs = by_sample.get(s.id, [])
        if not sample_logs:
            _add(did, s.status, (now - s.created_at).total_seconds() / 3600)
            continue
        _add(
            did,
            sample_logs[0].from_status,
            (sample_logs[0].created_at - s.created_at).total_seconds() / 3600,
        )
        for i, log in enumerate(sample_logs):
            end = sample_logs[i + 1].created_at if i + 1 < len(sample_logs) else now
            _add(did, log.to_status, (end - log.created_at).total_seconds() / 3600)

    return {
        did: {
            "sample_count": counts[did],
            "avg_hours": (
                {k: v / counts[did] for k, v in hours[did].items()} if counts[did] else {}
            ),
        }
        for did in dataset_ids
    }


async def time_logs_for_dataset(
    db: AsyncSession, dataset_id: uuid.UUID, *, only_user: uuid.UUID | None = None
) -> list[dict]:
    """Per-(sample, user) active time for a dataset's samples.

    Lets statistics attribute time to whoever actually logged it instead of
    crediting every annotator the whole-sample aggregate (time_spent_seconds).
    ``only_user`` restricts the rows to that person's own: everyone's time,
    sample by sample, is for the people who manage the dataset.
    """
    return await time_logs_for_datasets(db, [dataset_id], only_user=only_user)


async def time_logs_for_datasets(
    db: AsyncSession, dataset_ids: Sequence[uuid.UUID], *, only_user: uuid.UUID | None = None
) -> list[dict]:
    """time_logs_for_dataset for several datasets at once: each person's time
    on each sample, the frame they were last on, and when they last worked on
    it (``last_at``, when their time was last counted)."""
    stmt = (
        select(
            SampleTimeLog.sample_id,
            SampleTimeLog.user_id,
            SampleTimeLog.seconds,
            SampleTimeLog.last_frame,
            SampleTimeLog.updated_at,
        )
        .join(Sample, SampleTimeLog.sample_id == Sample.id)
        .where(Sample.dataset_id.in_(dataset_ids))
    )
    if only_user is not None:
        stmt = stmt.where(SampleTimeLog.user_id == only_user)
    rows = (await db.execute(stmt)).all()
    return [
        {
            "sample_id": str(sid),
            "user_id": str(uid),
            "seconds": int(secs),
            "last_frame": int(frame or 0),
            "last_at": at,
        }
        for sid, uid, secs, frame, at in rows
    ]


async def status_since_for_datasets(
    db: AsyncSession, dataset_ids: Sequence[uuid.UUID]
) -> dict[str, datetime]:
    """When each sample of these datasets last changed status, by sample id.
    A sample whose status never changed is not in it: it has had its status
    since it was created."""
    rows = await db.execute(
        select(SampleStatusLog.sample_id, func.max(SampleStatusLog.created_at))
        .join(Sample, SampleStatusLog.sample_id == Sample.id)
        .where(Sample.dataset_id.in_(dataset_ids))
        .group_by(SampleStatusLog.sample_id)
    )
    return {str(sid): at for sid, at in rows.all()}


async def work_for_datasets(
    db: AsyncSession, dataset_ids: Sequence[uuid.UUID], *, only_user: uuid.UUID | None = None
) -> list[dict]:
    """Each person's annotations on each sample of these datasets (the final
    set left out), and when they last added or changed one."""
    stmt = (
        select(
            Annotation.sample_id,
            Annotation.created_by_id,
            func.count(Annotation.id),
            func.max(Annotation.updated_at),
        )
        .join(Sample, Annotation.sample_id == Sample.id)
        .where(
            Sample.dataset_id.in_(dataset_ids),
            Annotation.is_final.is_(False),
            Annotation.created_by_id.is_not(None),
        )
        .group_by(Annotation.sample_id, Annotation.created_by_id)
    )
    if only_user is not None:
        stmt = stmt.where(Annotation.created_by_id == only_user)
    rows = (await db.execute(stmt)).all()
    return [
        {"sample_id": str(sid), "user_id": str(uid), "annotations": int(n), "last_at": at}
        for sid, uid, n, at in rows
    ]
