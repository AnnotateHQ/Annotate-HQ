"""Detection runs: one or several object detectors fine-tuned in the workspace,
run on a sample's frames (a frame range, or all of them), with their boxes
written as the person's annotations. workers/detector.py does the work, a few
dozen frames at a time, with every detector looking at the same frames.

Running again over the same frames replaces what the previous run found there
for those labels, instead of adding a second box on each object: on each frame
it processes, the person's detected boxes of those labels are deleted and the
new ones added, in one transaction. A run stopped early, or one that looks at
every fifth frame only, leaves the boxes found earlier on the frames it did not
process. What the person drew, and the boxes they corrected (which then count
as theirs, not as detected), stay. Every box a detector finds is added, even on
an object the person already boxed: model output is never filtered.

A run continues only while the person who started it may write on the sample:
it stops when their account is deactivated, when they leave the organisation or
the sample, and when the sample goes to review for its annotators. This is
checked before each chunk is written, under the sample's lock, which status
changes also take.
"""

import uuid

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.annotation import Annotation, AnnotationSource
from src.models.dataset import Dataset, VideoStatus
from src.models.detection import DetectionRun
from src.models.label import Label, LabelType
from src.models.sample import Sample, SampleStatus, SampleType
from src.models.segment import SegmentRun
from src.models.tracking import TrackingRun, TrackingStatus
from src.models.user import User
from src.models.workspace import Workspace
from src.services import access, media_words, organization_service, runs, sample_clips
from src.services.annotation_service import MAX_OWN_PER_SAMPLE
from src.services.errors import ServiceRefused

#: Lowest confidence threshold a run may use: below it, nearly everything is a
#: box.
MIN_CONFIDENCE = 0.05


class DetectionRefused(ServiceRefused):
    """A refused detection run request."""


def frames_of(sample: Sample, start: int, end: int, step: int) -> list[int]:
    """The frames a run processes: every ``step``-th frame of the range, only
    the frames inside the clips in a sample of clips, and in a sample of
    separate frames its own frames (ignoring ``step``)."""
    if sample.sample_type in (SampleType.keyframes, SampleType.reduced_fps):
        own = (sample.keyframes or {}).get("frames") or []
        return sorted({int(f) for f in own if start <= int(f) <= end})
    inside = sample_clips.test_of(sample_clips.clips_of(sample))
    frames = range(start, end + 1, step)
    return list(frames) if inside is None else [f for f in frames if inside(f)]


def _names(models: list[dict]) -> str:
    name = ", ".join(str(m.get("name") or "detector") for m in models)
    return name if len(name) <= 100 else name[:99] + "…"


async def start_run(
    db: AsyncSession,
    sample: Sample,
    user: User,
    models: list[dict],
    label_ids: list[uuid.UUID] | None,
    start_frame: int | None,
    end_frame: int | None,
    step: int,
    confidence: float,
    scan_window: dict | None = None,
    pairs: list[tuple[str, uuid.UUID]] | None = None,
) -> DetectionRun:
    """Start a run. ``models`` are the detectors' metadata, already checked to
    belong to the workspace; each looks at the same frames. ``label_ids``
    selects which of their labels to look for (all of them when None). A label
    two detectors find gets the boxes of both, since model output is not
    filtered. ``pairs`` (detector id, label id) in place of ``label_ids``: each
    label is looked for by its own detector only."""
    one = len(models) == 1
    dataset = await db.get(Dataset, sample.dataset_id)
    w = media_words.words(dataset)
    if dataset is None or dataset.video_status != VideoStatus.ready or not dataset.hls_path:
        raise DetectionRefused(f"The {w.video} is not ready yet.", 409)
    last_of_video = (dataset.frame_count or 0) - 1
    if last_of_video < 0:
        raise DetectionRefused(f"The {w.video}'s length is not known yet.", 409)
    if not MIN_CONFIDENCE <= confidence <= 1.0:
        raise DetectionRefused(f"Choose a confidence between {MIN_CONFIDENCE} and 1.", 400)
    low = sample.start_frame or 0
    high = min(last_of_video, sample.end_frame if sample.end_frame is not None else last_of_video)
    start = low if start_frame is None else start_frame
    end = high if end_frame is None else end_frame
    if start < low or end > high or start > end:
        raise DetectionRefused(f"This sample has {w.frames} {w.show(low)} to {w.show(high)}.", 400)

    # The detectors' classes whose label is still a shape label of this
    # workspace.
    learned = [
        (str(m["model_id"]), i, uuid.UUID(c["label_id"]))
        for m in models
        for i, c in enumerate(m.get("classes") or [])
        if c.get("label_id")
    ]
    labels = {
        label.id: label
        for label in (
            await db.execute(
                select(Label).where(
                    Label.id.in_({lid for *_, lid in learned}),
                    Label.workspace_id == dataset.workspace_id,
                    Label.label_type == LabelType.shape,
                )
            )
        ).scalars()
    }
    wanted = set(label_ids) if label_ids else None
    if wanted and not wanted <= {lid for *_, lid in learned}:
        raise DetectionRefused(
            "This detector does not find that label."
            if one
            else "None of these detectors finds that label.",
            400,
        )
    paired = set(pairs) if pairs else None
    if paired and not paired <= {(model_id, lid) for model_id, _, lid in learned}:
        raise DetectionRefused("A detector does not find the label it was chosen for.", 400)
    classes = [
        {"model_id": model_id, "class": i, "label_id": str(lid)}
        for model_id, i, lid in learned
        if lid in labels
        and (wanted is None or lid in wanted)
        and (paired is None or (model_id, lid) in paired)
    ]
    if not classes:
        raise DetectionRefused(
            f"The labels {'this detector finds' if one else 'these detectors find'} were "
            "deleted or changed.",
            400,
        )
    # Keep the detectors with a label to look for; one that finds only other
    # labels is left out.
    used = [m for m in models if any(c["model_id"] == str(m["model_id"]) for c in classes)]

    frames = frames_of(sample, start, end, step)
    if not frames:
        raise DetectionRefused(f"No {w.frame} of this sample is in that stretch.", 400)

    run = DetectionRun(
        sample_id=sample.id,
        created_by_id=user.id,
        status=TrackingStatus.queued,
        model_id=str(used[0]["model_id"]),
        model_name=_names(used),
        classes=classes,
        start_frame=start,
        end_frame=end,
        step=step,
        confidence=confidence,
        scan_window=scan_window,
        frontier=start - 1,
        frames_total=len(frames),
        frames_done=0,
        boxes=0,
        seconds_detecting=0.0,
    )
    try:
        async with db.begin_nested():
            db.add(run)
    except IntegrityError as exc:
        raise DetectionRefused(
            "You already have detection running on this sample. Stop it first.", 409
        ) from exc
    room, _ = await room_and_group(db, sample.id, user.id)
    # The boxes the run will replace free up room as it goes.
    replaced = (
        await db.execute(
            select(func.count()).where(
                *found_by(sample.id, user.id, [uuid.UUID(str(c["label_id"])) for c in classes]),
                Annotation.frame_number >= start,
                Annotation.frame_number <= end,
            )
        )
    ).scalar_one()
    if room + replaced == 0:
        raise DetectionRefused(
            f"You have reached the limit of {MAX_OWN_PER_SAMPLE:,} annotations on this "
            "sample. Delete some first.",
            409,
        )
    return run


def found_by(sample_id: uuid.UUID, user_id: uuid.UUID, label_ids: list[uuid.UUID]) -> tuple:
    """Query conditions selecting the person's detected boxes under those
    labels."""
    return (
        Annotation.sample_id == sample_id,
        Annotation.created_by_id == user_id,
        Annotation.source == AnnotationSource.detected,
        Annotation.is_final.is_(False),
        Annotation.adjudicates_id.is_(None),
        Annotation.label_id.in_(label_ids),
    )


async def why_it_cannot_go_on(
    db: AsyncSession, run: DetectionRun | TrackingRun | SegmentRun
) -> str | None:
    """Why the run (of any of the three kinds) may no longer write its results,
    or None. The rules are those of a save: an active account, a member of the
    organisation, assigned to the sample, not an annotator of a sample that is
    under review, and a sample that is not approved. A Track run in the final
    set may write only while its owner reviews the sample and still has the
    final set."""
    kept = (
        # A Track run saves its frames a stretch at a time, so one stopped
        # within its first stretch has nothing saved.
        (" What was tracked is kept." if run.frames_done else " Nothing was tracked yet.")
        if isinstance(run, TrackingRun)
        # A segment run writes only once it has finished, so nothing changed.
        else " Your shapes are as they were."
        if isinstance(run, SegmentRun)
        else " Boxes found so far are kept."
    )
    user = await db.get(User, run.created_by_id) if run.created_by_id else None
    if user is None or not user.is_active:
        return "Stopped: the account was deactivated." + kept
    sample = await db.get(Sample, run.sample_id)
    dataset = await db.get(Dataset, sample.dataset_id) if sample else None
    workspace = await db.get(Workspace, dataset.workspace_id) if dataset else None
    if sample is None or workspace is None:
        return "Stopped: the sample is gone."
    roles = await access.get_sample_roles(db, sample, user.id)
    member = await organization_service.get_member_role(db, workspace.organization_id, user.id)
    if not user.is_superuser and (member is None or not roles):
        return "Stopped: you are no longer on this sample." + kept
    if sample.status == SampleStatus.approved:
        return "Stopped: the sample was approved." + kept
    sees_all = access.roles_can_see_all_layers(roles, is_superuser=user.is_superuser)
    if isinstance(run, TrackingRun) and run.is_final:
        if not sees_all:
            return "Stopped: you no longer review this sample." + kept
        if sample.final_holder_id != user.id:
            return "Stopped: someone else has the final set now." + kept
        return None
    if sample.status == SampleStatus.review and not sees_all:
        return "Stopped: the sample went to review." + kept
    return None


async def stop_run(db: AsyncSession, run: DetectionRun) -> None:
    """Stop a run. A run no worker is processing stops now; one being
    processed stops after its current frames (a second or two). What it found
    so far is kept."""
    await runs.stop_run(db, run)


async def latest_on_sample(
    db: AsyncSession, sample_id: uuid.UUID, user_id: uuid.UUID
) -> DetectionRun | None:
    return await runs.latest_on_sample(db, DetectionRun, sample_id, user_id)


async def room_and_group(
    db: AsyncSession, sample_id: uuid.UUID, user_id: uuid.UUID
) -> tuple[int, int]:
    """How many more annotations the person may have on the sample (the limit
    on one person's annotations there), and their highest group number."""
    held, last_group = (
        await db.execute(
            select(func.count(), func.coalesce(func.max(Annotation.group_id), 0)).where(
                Annotation.sample_id == sample_id, Annotation.created_by_id == user_id
            )
        )
    ).one()
    return max(0, MAX_OWN_PER_SAMPLE - held), int(last_group)
