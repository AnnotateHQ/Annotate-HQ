"""One chunk of a tracking run: plan it (tracking_plan), read its frames, have
the AI service track each model's objects, and pass the results to
tracker_commit, which writes them in one transaction."""

import asyncio
import logging
import time
import uuid
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING, get_args

from sqlalchemy import select, update

from src.config import settings
from src.db.engine import async_session_factory
from src.models.dataset import Dataset, VideoStatus
from src.models.label import Label, LabelType
from src.models.sample import Sample
from src.models.tracking import (
    TrackedObject,
    TrackedShape,
    TrackingPhase,
    TrackingRun,
    TrackingStatus,
)
from src.models.workspace import Workspace
from src.schemas.ai import BaseModelName
from src.services import (
    detection_service,
    media_words,
    sample_clips,
    stream_frames,
    tracking_join,
    tracking_masks,
    tracking_plan,
    tracking_quality,
)
from src.services.annotation_space import coordinate_space
from src.services.stream_frames import StreamInfo, StreamUnreadable
from src.services.tracking_ai import (
    AIOutOfMemory,
    AIRefused,
    AIUnavailable,
    SessionLost,
    TrackingAI,
)
from src.services.tracking_plan import ChunkPlan, Keyframe, Known
from src.workers.tracker_commit import ChunkResult, commit_chunk, finish, forward_done, tidy
from src.workers.tracker_common import (
    ANCHORS_PER_OBJECT,
    CannotGoOn,
    RunGone,
    StopAsked,
    Tracked,
    VideoBusy,
    ended,
    read_pictures,
)
from src.workers.tracker_read import continuing, object_texts, read_keyframes

if TYPE_CHECKING:
    from src.workers.tracker import Worker

logger = logging.getLogger(__name__)


#: How many merges are sent to the AI service in one request to be outlined.
_UNION_FRAMES = 200


def _scaled_rings(result: dict | None, inverse: float) -> list[list[list[float]]]:
    """The AI service's outlines on a frame, in annotation coordinates."""
    if not result:
        return []
    rings = result.get("polygons") or []
    return [
        [[round(p[0] * inverse, 1), round(p[1] * inverse, 1)] for p in ring]
        for ring in rings
        if len(ring) >= 3
    ]


class Chunk:
    """One pass over a chunk's frames, and what it found."""

    def __init__(
        self,
        ai: TrackingAI,
        info: StreamInfo,
        keep_going: Callable[[], Awaitable[None]],
        report: Callable[[int, int], Awaitable[None]] | None = None,
    ) -> None:
        self.ai = ai
        self.info = info
        self.keep_going = keep_going
        #: Called with how many of the chunk's frames are tracked so far.
        self.report = report
        #: Number of object groups in the chunk (one group per model), and how
        #: many of them are done.
        self.groups = 1
        self.groups_done = 0
        self.width, self.height = info.capture_size
        self.scale = self.width / info.width

    def mask_of(self, rings: Sequence[Sequence[Sequence[float]]]) -> str:
        return tracking_masks.to_png(
            tracking_masks.draw_rings(rings, self.scale, (self.width, self.height))
        )

    def box_of(self, box: tuple[float, float, float, float]) -> list[float]:
        return [v * self.scale for v in box]

    async def seed(
        self,
        session: str,
        position: int,
        seat: int,
        seed: dict,
        picture: bytes,
        base_model: str,
        model_id: str | None,
    ) -> None:
        """Seed an object in the AI session. When the seed is points or a box,
        the mask the model makes from it replaces the seed's mask, and that
        mask is what is remembered of the frame from then on."""
        if seed.get("points") is not None:
            found = await self.ai.mask_from_points(
                picture,
                seed["points"],
                seed["negatives"],
                tracking_quality.MIN_KEYFRAME_AREA * self.scale**2,
                base_model,
                model_id,
            )
            if found:
                seed["mask"] = found
            await self.ai.seed_mask(session, position, seat, seed["mask"])
        elif seed.get("box") is not None:
            found = await self.ai.seed_box(session, position, seat, seed["box"])
            if found:
                seed["mask"] = found
        else:
            await self.ai.seed_mask(session, position, seat, seed["mask"])

    async def track_group(
        self,
        frames: list[int],
        pictures: dict[int, bytes],
        group: list[Tracked],
        seeds: dict[str, list[tuple[int, dict]]],
        anchors: dict[str, list[tuple[int, str]]],
        base_model: str,
        model_id: str | None,
    ) -> tuple[dict[str, dict[int, list]], dict[str, dict]]:
        """Track one model's objects. Returns what it found, by object and
        frame, and each object's mask on the last frame it was seen on."""
        # The kept earlier frames (anchors) go after the chunk's own frames.
        # Tracking reaches them only at the very end, when nothing that
        # matters can be disturbed any more, and the model has them in its
        # memory from the start.
        extra = sorted({f for o in group for f, _ in anchors.get(o.id, ())} - set(frames))
        numbers = frames + extra
        position = {f: i for i, f in enumerate(numbers)}
        await self.keep_going()
        session = await self.ai.open_session(
            [pictures[f] for f in numbers], numbers, base_model, model_id
        )
        try:
            await self.keep_going()
            for o in group:
                for frame, seed in seeds.get(o.id, ()):
                    await self.seed(
                        session,
                        position[frame],
                        o.seat,
                        seed,
                        pictures[frame],
                        base_model,
                        model_id,
                    )
                for frame, mask in anchors.get(o.id, ()):
                    if frame in position:
                        await self.ai.seed_mask(session, position[frame], o.seat, mask)

            async def progress(percent: int, ahead: int) -> None:
                if self.report is not None:
                    share = (self.groups_done + min(100, percent) / 100) / max(1, self.groups)
                    await self.report(round(share * len(frames)), ahead)

            stopped: StopAsked | None = None
            try:
                results = await self.ai.propagate(
                    session,
                    [o.seat for o in group],
                    self.keep_going,
                    {
                        "epsilon_factor": tracking_quality.OUTLINE_EPSILON,
                        "min_area": tracking_quality.MIN_CONTOUR_AREA * self.scale**2,
                    },
                    on_progress=progress,
                )
            except StopAsked as stop:
                # Stopped partway: the frames the job finished, counted from
                # the first (it goes in order), are kept as if they were a
                # finished chunk.
                results, stopped = stop.results, stop
                reached = {f for by_frame in results.values() for f in by_frame}
                done = 0
                while done < len(frames) and str(frames[done]) in reached:
                    done += 1
                if done == 0:
                    raise
                frames = frames[:done]
            inverse = 1 / self.scale
            found: dict[str, dict[int, list]] = {}
            last_seen: dict[str, dict] = {}
            for o in group:
                by_frame = results.get(str(o.seat)) or {}
                rings = {f: _scaled_rings(by_frame.get(str(f)), inverse) for f in frames}
                found[o.id] = {f: r for f, r in rings.items() if r}
                # A small object can have a mask but no outline. It still
                # counts as present and continues into the next chunk.
                o.present = {
                    f for f in frames if (by_frame.get(str(f)) or {}).get("area", len(rings[f]))
                }
                seen = max(o.present, default=None)
                if seen is not None:
                    last_seen[o.id] = {
                        "frame": seen,
                        "mask": await self.ai.mask_at(session, o.seat, position[seen]),
                    }
            if stopped is not None:
                stopped.partial = (found, last_seen, len(frames))
                raise stopped
            return found, last_seen
        finally:
            await self.ai.close_session(session)


def _known_of(live: dict[str, dict], objects: dict, frontier: int, chunk: "Chunk") -> list[Known]:
    out = []
    for oid, state in live.items():
        obj = objects.get(oid)
        if obj is None:
            continue
        if state.get("mask"):
            mask = tracking_masks.from_png(state["mask"])
        else:
            mask = tracking_masks.draw_rings(
                state.get("rings", ()), chunk.scale, (chunk.width, chunk.height)
            )
        out.append(
            Known(
                oid,
                str(obj.label_id),
                state["frame"],
                mask,
                visible=state["frame"] == frontier,
                end_frame=obj.end_frame,
            )
        )
    return out


@dataclass
class _Start:
    """What a chunk needs from its run, read in one short transaction."""

    w: media_words.Words
    tidying: bool
    keyframes: list[Keyframe]
    objects: dict[str, TrackedObject]
    texts: dict[str, str | None]
    live: dict[str, dict]
    hand: dict[str, list]
    frontier: int
    start: int
    end: int
    step: int
    #: The step between the frames SAM2 reads. On a sample at a reduced frame
    #: rate (step is its stride) it can be 1, so that SAM2 also reads the
    #: frames in between; shapes are still kept only on the sample's frames.
    look: int
    in_sample: Callable[[int], bool] | None
    frames_done: int
    chunk_frames: int
    base_model: str
    workspace_id: str
    recorded_models: dict | None
    label_scope: list | None
    dataset_id: str
    fps: float | None
    size: tuple[int, int]
    window: dict | None


async def _start(run_id: uuid.UUID) -> _Start:
    async with async_session_factory() as db:
        run = await db.get(TrackingRun, run_id)
        if run is None:
            raise RunGone
        if run.stop_requested or run.created_by_id is None:
            raise StopAsked
        sample = await db.get(Sample, run.sample_id)
        dataset = await db.get(Dataset, sample.dataset_id) if sample else None
        if sample is None or dataset is None:
            raise RunGone
        w = media_words.words(dataset)
        tidying = run.phase == TrackingPhase.tidying
        # Do not spend GPU time when the results could not be written.
        # Tidying only writes the run's own report, so it may go on.
        if not tidying and (why := await detection_service.why_it_cannot_go_on(db, run)):
            raise CannotGoOn(why)
        # A video that already has work on it is only processed again to
        # change its streaming quality, which leaves its frames unchanged
        # (media.py refuses any other reprocessing), so the stream comes back
        # and the run waits. A video whose processing failed does not come
        # back, so the run stops. The tidying phase reads no frames, so
        # neither check applies to it.
        if not tidying and dataset.video_status in (VideoStatus.uploading, VideoStatus.processing):
            raise VideoBusy(w)
        if not tidying and dataset.video_status != VideoStatus.ready:
            raise StreamUnreadable(f"the {w.video} cannot be read")
        workspace = await db.get(Workspace, dataset.workspace_id)
        keyframes, objects = await read_keyframes(db, run)
        texts = await object_texts(db, run, objects)
        checkpoint = dict(run.checkpoint or {})
        live: dict[str, dict] = dict(checkpoint.get("live") or {})
        hand: dict[str, list] = dict(checkpoint.get("hand") or {})
        if not checkpoint:
            live, hand = await continuing(db, run, objects, sample_clips.clips_of(sample))
        start = _Start(
            w=w,
            tidying=tidying,
            keyframes=keyframes,
            objects=objects,
            texts=texts,
            live=live,
            hand=hand,
            frontier=run.frontier,
            start=run.start_frame,
            end=run.end_frame,
            step=run.step,
            look=1 if run.every_frame else run.step,
            in_sample=sample_clips.test_of(sample_clips.clips_of(sample)),
            frames_done=run.frames_done,
            chunk_frames=run.chunk_frames,
            base_model=workspace.default_base_model if workspace else "large",
            workspace_id=str(dataset.workspace_id),
            recorded_models=run.label_models,
            label_scope=run.label_ids,
            dataset_id=str(dataset.id),
            fps=dataset.fps,
            size=coordinate_space(dataset),
            window=run.scan_window,
        )
        # For the time-left estimate: this chunk's frames count as they are
        # tracked.
        run.chunk_started_at = datetime.now(UTC)
        await db.commit()
    return start


def _draw_masks(chunk: "Chunk", live: dict[str, dict], hand: dict[str, list]) -> None:
    """Draw masks for the checkpoint's outlines that have none yet (a run
    started partway through an object's track has outlines only)."""
    for state in live.values():
        if not state.get("mask"):
            state["mask"] = chunk.mask_of(state.get("rings", ()))
    for frames in hand.values():
        for entry in frames:
            if not entry.get("mask"):
                entry["mask"] = chunk.mask_of(entry.pop("rings", ()))


def _room(room: int, s: _Start, live: dict[str, dict]) -> tuple[set[int], int]:
    """Split the AI service's ``room`` (the frames it can take) between the
    drawn frames kept in the model's memory and the frames the chunk tracks.
    Returns the kept frames and how many frames the chunk can track."""
    # Leave room for the frame each object continues from and for the kept
    # drawn frames. People tend to draw on the same frames, so these are far
    # fewer than one set per object. The frames nearest the frontier are kept,
    # at most a quarter of the room, so they never crowd out the frames to
    # track.
    drawn_frames = {int(entry["frame"]) for frames in s.hand.values() for entry in frames}
    memory = set(sorted(drawn_frames, key=lambda f: abs(f - s.frontier))[: room // 4])
    # Keep a margin: the service checks its free memory again when the chunk
    # arrives, and a chunk that fills the room exactly can be refused by a
    # few frames.
    capacity = (
        room
        - 1
        - len(memory | {int(state["frame"]) for state in live.values()})
        - max(2, room // 20)
    )
    return memory, capacity


def _plan(
    s: _Start, chunk: "Chunk", live: dict[str, dict], end: int, chunk_frames: int
) -> ChunkPlan | None:
    """Make the chunk's plan (tracking_plan), drawing the masks it compares as
    needed. It does no I/O, so it can run in a thread off the event loop."""
    size = (chunk.width, chunk.height)

    def overlap(shape: Keyframe, other: Known) -> float:
        drawn = tracking_masks.draw_rings(shape.rings, chunk.scale, size)
        return tracking_masks.overlap_share(drawn, other.mask)

    def reference(shape: Keyframe) -> tracking_plan.Mask:
        return tracking_masks.draw_rings(shape.rings, chunk.scale, size)

    return tracking_plan.plan_chunk(
        s.frontier,
        s.start,
        end,
        s.look,
        s.keyframes,
        _known_of(live, s.objects, s.frontier, chunk),
        chunk_frames,
        overlap,
        reference,
        s.in_sample,
    )


def _anchors(
    tracked: list[Tracked], s: _Start, live: dict[str, dict], memory: set[int]
) -> dict[str, list[tuple[int, str]]]:
    """Each object's earlier hand-drawn frames that stay in the model's
    memory, and the frame it was last seen on before the chunk."""
    anchors: dict[str, list[tuple[int, str]]] = {}
    for o in tracked:
        kept = [(int(h["frame"]), str(h["mask"])) for h in s.hand.get(o.id, ())]
        kept = [k for k in kept if k[0] in memory and k[0] < s.frontier]
        where = live.get(o.id)
        if where and where.get("mask") and where["frame"] != s.frontier:
            kept.append((int(where["frame"]), str(where["mask"])))
        anchors[o.id] = kept[-(ANCHORS_PER_OBJECT + 1) :]
    return anchors


@dataclass
class _Tracking:
    """What the models found in a chunk (_track)."""

    found: dict[str, dict[int, list]]
    last_seen: dict[str, dict]
    #: Shortened to the frames actually tracked when the run was stopped
    #: partway.
    new_frames: list[int]
    seeds: dict[str, list[tuple[int, dict]]]
    #: The stop, to raise once what was tracked is written.
    stopped: StopAsked | None


async def _track(
    run_id: uuid.UUID,
    ai: TrackingAI,
    chunk: "Chunk",
    info: StreamInfo,
    s: _Start,
    plan: ChunkPlan,
    tracked: list[Tracked],
    seeds: dict[str, list[tuple[int, dict]]],
    anchors: dict[str, list[tuple[int, str]]],
    new_frames: list[int],
) -> _Tracking:
    """Track each model's objects through the chunk's frames."""
    frames = await read_pictures(
        info, plan.frames + [f for a in anchors.values() for f, _ in a], s.look
    )
    # Reading and sending the frames takes a while under load, and a stop
    # should not have to wait for tracking to begin.
    await chunk.keep_going()
    pairs = await _models_of_run(
        run_id, ai, s.workspace_id, s.recorded_models, s.label_scope, s.base_model
    )
    # One group per model: a fine-tuned model, or plain SAM2 of one size.
    groups: dict[tuple[str, str | None], list[Tracked]] = {}
    for o in tracked:
        groups.setdefault(_model_key(pairs.get(o.label_id), s.base_model), []).append(o)

    found: dict[str, dict[int, list]] = {}
    last_seen: dict[str, dict] = {}
    chunk.groups = len(groups)
    stopped: StopAsked | None = None
    for done, ((base_model, model_id), group) in enumerate(groups.items()):
        chunk.groups_done = done
        await _models_left(run_id, len(groups) - done - 1, plan.frames[-1])
        try:
            got, seen = await chunk.track_group(
                plan.frames, frames, group, seeds, anchors, base_model, model_id
            )
        except StopAsked as stop:
            # Stopped partway: the frames tracked so far are kept, and the run
            # stops there so that Resume can continue from them. With several
            # models, the models before this one tracked the whole chunk;
            # their results are cut to the frames this one reached. If the
            # stop comes before the last model, the later models' objects are
            # not tracked on these frames at all, so nothing is kept.
            # Otherwise Resume would continue with those objects missing from
            # these frames.
            if stop.partial is None or done != len(groups) - 1:
                raise
            got, seen, reached = stop.partial
            stopped = stop
            tracked_frames = set(plan.frames[:reached])
            new_frames = [f for f in new_frames if f in tracked_frames]
            if not new_frames:
                raise
            # Shapes drawn further on are used when Resume reaches them.
            seeds = {
                oid: [(f, seed) for f, seed in entries if f in tracked_frames]
                for oid, entries in seeds.items()
            }
            before = [o for g in list(groups.values())[:done] for o in g]
            _cut_to(tracked_frames, plan.frames, before, found, last_seen)
        found.update(got)
        last_seen.update(seen)
    if s.look != s.step:
        # SAM2 read every frame, but shapes are kept only on the sample's
        # frames. The run still continues from the last frame read.
        found = {
            oid: {f: rings for f, rings in by_frame.items() if (f - s.start) % s.step == 0}
            for oid, by_frame in found.items()
        }
    return _Tracking(found, last_seen, new_frames, seeds, stopped)


async def do_chunk(run_id: uuid.UUID, ai: TrackingAI, worker: "Worker") -> None:
    """Process one chunk of the run: track and write its frames, or, at the
    end of its frame range, run its last phase (tidying)."""
    started = time.monotonic()
    s = await _start(run_id)
    if s.tidying:
        await tidy(run_id)
        return

    info = await asyncio.to_thread(
        stream_frames.open_stream, settings.hls_dir, s.dataset_id, s.fps, s.size, s.window
    )
    end = min(s.end, info.frame_count - 1)
    chunk = Chunk(ai, info, worker.keep_going(run_id), worker.report(run_id))
    # Leave out objects that ended since the last chunk, or before this run
    # reached them.
    live = {
        oid: state
        for oid, state in s.live.items()
        if oid in s.objects and not ended(s.objects[oid], s.frontier)
    }
    await asyncio.to_thread(_draw_masks, chunk, live, s.hand)
    memory, capacity = _room(await ai.frame_limit(chunk.width, chunk.height), s, live)
    if capacity < worker.min_chunk:
        raise AIUnavailable("not enough free memory for a chunk")
    plan = await asyncio.to_thread(_plan, s, chunk, live, end, min(s.chunk_frames, capacity))
    if plan is None:
        if s.frames_done == 0:
            await finish(
                run_id,
                TrackingStatus.failed,
                f"Nothing to track: no object is drawn or tracked from this {s.w.frame} on.",
            )
            return
        await forward_done(run_id)
        # The tidying phase reads no frames and takes seconds, so it runs now
        # instead of waiting for another turn behind everyone else's chunks.
        await tidy(run_id)
        return
    # Objects of an earlier clip end with that clip.
    live = {oid: state for oid, state in live.items() if oid not in plan.left}

    tracked, seeds, new_rows = await _prepare(plan, live, s.objects, chunk, s.frontier)
    new_frames = [f for f in plan.frames if f > s.frontier]
    if not tracked:
        # Every object ended before these frames: move on to the next drawn
        # shape.
        await commit_chunk(
            run_id,
            ChunkResult(
                [], [], {}, {}, live, s.hand, seeds, s.frontier, new_frames[:1], 0.0, texts=s.texts
            ),
        )
        return

    anchors = _anchors(tracked, s, live, memory)
    t = await _track(run_id, ai, chunk, info, s, plan, tracked, seeds, anchors, new_frames)
    merges = await _merges(t.found, tracked, s.objects, t.seeds, s.frontier, s.size, ai)
    await commit_chunk(
        run_id,
        ChunkResult(
            tracked,
            new_rows,
            t.found,
            t.last_seen,
            live,
            s.hand,
            t.seeds,
            s.frontier,
            t.new_frames,
            time.monotonic() - started,
            merges,
            s.texts,
        ),
    )
    if t.stopped is not None:
        logger.info("run %s: stopped, keeping frames up to %d", run_id, t.new_frames[-1])
        raise t.stopped
    logger.info(
        "run %s: frames %d..%d (%d objects) in %.0f s",
        run_id,
        t.new_frames[0],
        t.new_frames[-1],
        len(tracked),
        time.monotonic() - started,
    )


#: The built-in models a label can be tracked with (schemas.ai.BaseModelName).
BASE_SIZES: tuple[str, ...] = get_args(BaseModelName)


def _model_key(model: dict | None, base_model: str) -> tuple[str, str | None]:
    """The base size and the fine-tuned model (None: plain SAM2) a label is
    tracked with, from what the run recorded for it (_models_of_run). A label
    with nothing recorded uses plain SAM2 at the workspace's size."""
    if not model:
        return base_model, None
    if model.get("id"):
        return base_model, str(model["id"])
    size = model.get("base")
    return (size if isinstance(size, str) and size in BASE_SIZES else base_model), None


async def _models_of_run(
    run_id: uuid.UUID,
    ai: TrackingAI,
    workspace_id: str,
    recorded: dict | None,
    labels: list | None,
    base_model: str,
) -> dict[str, dict]:
    """The model each label is tracked with, by label id: {"id", "name"} for
    a fine-tuned model, {"base": size} for plain SAM2 at a size of the label's
    own or the workspace's (`base_model`). A label not listed, such as one
    made during the run, is tracked with plain SAM2 at the workspace's size.

    Recorded from the workspace's model choice at the run's first chunk (the
    model AI Segment uses for each label) and kept until it ends, including
    after Resume, so a label given another model or size during a run does not
    change models halfway. A model deleted in the meantime is left out: its
    label continues with the base model, and the run's message reports it."""
    store = await ai.workspace_models(workspace_id)
    if recorded is None:
        names = {str(m["model_id"]): str(m.get("name") or "") for m in store}
        choice = await ai.model_choice(workspace_id)
        own, everything = choice["labels"], choice["all"]
        sizes = choice.get("sizes") or {}
        if labels is not None:
            scope = [str(label) for label in labels]
        else:
            scope = await _shape_labels(workspace_id)
        chosen: dict[str, dict] = {}
        for label in scope:
            model = own[label] if label in own else everything
            if model and model in names:
                chosen[label] = {"id": model, "name": names[model]}
            elif label in own and own[label] is None and sizes.get(label) in BASE_SIZES:
                chosen[label] = {"base": sizes[label]}
            else:
                chosen[label] = {"base": base_model}
        await _record_models(run_id, chosen)
        return chosen
    present = {str(m["model_id"]) for m in store}
    gone = {
        label: m
        for label, m in recorded.items()
        if m.get("id") is not None and str(m["id"]) not in present
    }
    if gone:
        recorded = {label: m for label, m in recorded.items() if label not in gone}
        await _record_models(run_id, recorded, gone)
    return recorded


async def _shape_labels(workspace_id: str) -> list[str]:
    """The ids of the workspace's shape labels."""
    async with async_session_factory() as db:
        rows = await db.execute(
            select(Label.id).where(
                Label.workspace_id == uuid.UUID(workspace_id),
                Label.label_type == LabelType.shape,
            )
        )
        return [str(i) for i in rows.scalars()]


async def _models_left(run_id: uuid.UUID, left: int, last_frame: int) -> None:
    """Record, as a model starts on the chunk, how many models still have to
    track it after this one, and the chunk's last frame
    (TrackingRun.chunk_models_left)."""
    async with async_session_factory() as db:
        await db.execute(
            update(TrackingRun)
            .where(TrackingRun.id == run_id, TrackingRun.status == TrackingStatus.running)
            .values(chunk_models_left=left, chunk_last_frame=last_frame)
        )
        await db.commit()


async def _record_models(run_id: uuid.UUID, models: dict, gone: dict | None = None) -> None:
    """Store the run's models (_models_of_run). For models deleted in the
    meantime (``gone``), add a message to the run saying that their labels
    continue with the base model."""
    async with async_session_factory() as db:
        run = await db.get(TrackingRun, run_id, with_for_update=True)
        if run is None:
            raise RunGone
        run.label_models = models
        if gone:
            rows = await db.execute(
                select(Label.id, Label.name).where(
                    Label.id.in_([uuid.UUID(label) for label in gone])
                )
            )
            names: dict[uuid.UUID, str] = {i: n for i, n in rows.all()}

            def deleted(label: str, model: dict) -> str:
                name = f' "{model["name"]}"' if model.get("name") else ""
                return (
                    f"The fine-tuned model{name} was deleted during the run: "
                    f"{names.get(uuid.UUID(label), 'its label')} goes on with the base model."
                )

            said = " ".join(deleted(label, m) for label, m in gone.items())
            run.error = " ".join(filter(None, [run.error, said]))[:500]
        await db.commit()


def _cut_to(
    kept: set[int],
    order: list[int],
    tracked: list[Tracked],
    found: dict[str, dict[int, list]],
    last_seen: dict[str, dict],
) -> None:
    """Cut the results of the models that tracked the whole chunk to the frames
    in ``kept`` (the chunk's first frames, ``order`` being the order they were
    tracked in).

    Each object continues from the last kept frame it was outlined on, using
    that outline (the AI service's mask is gone with its session), or from
    where it was before the chunk if it has none."""
    position = {f: i for i, f in enumerate(order)}
    for o in tracked:
        frames = {f: rings for f, rings in found.get(o.id, {}).items() if f in kept}
        found[o.id] = frames
        o.present = {f for f in o.present if f in kept}
        last = max(frames, key=position.__getitem__, default=None)
        if last is None:
            last_seen.pop(o.id, None)
        else:
            last_seen[o.id] = {"frame": last, "rings": frames[last]}


async def _merges(
    found: dict[str, dict[int, list]],
    tracked: list[Tracked],
    objects: dict[str, TrackedObject],
    seeds: dict[str, list[tuple[int, dict]]],
    frontier: int,
    size: tuple[int, int],
    ai: TrackingAI,
) -> tuple[list[tracking_join.Merge], list[list]]:
    """Find shapes of the same label where one lies inside the other, on the
    frames this chunk stores (tracking_join), and get the joined outline of
    each. Frames where the person drew that label are skipped, so what they
    drew stays as drawn. If the AI service cannot return the outlines,
    nothing is merged and the shapes are kept as found."""
    label_of = {o.id: o.label_id for o in tracked}
    order = {o.id: i for i, o in enumerate(tracked)}
    # Objects created in this chunk are numbered after the others of their
    # label.
    numbered = {oid: row.number for oid, row in objects.items() if row.number}

    def rank(oid: str) -> tuple:
        return (0, numbered[oid], order[oid]) if oid in numbered else (1, 0, order[oid])

    drawn = {
        (label_of[oid], frame)
        for oid, frames in seeds.items()
        if oid in label_of
        for frame, seed in frames
        if seed.get("drawn")
    }
    by_frame: dict[int, dict[str, list]] = {}
    for o in tracked:
        for frame, rings in found.get(o.id, {}).items():
            if frame <= frontier or (o.end_frame is not None and frame > o.end_frame):
                continue
            if (o.label_id, frame) not in drawn:
                by_frame.setdefault(frame, {})[o.id] = rings

    def find() -> list[tracking_join.Merge]:
        out = []
        for frame, shapes in sorted(by_frame.items()):
            if len({label_of[oid] for oid in shapes}) < len(shapes):
                out += tracking_join.merges_on_frame(frame, shapes, label_of, rank)
        return out

    merges = await asyncio.to_thread(find)
    outlines: list[list] = []
    try:
        for i in range(0, len(merges), _UNION_FRAMES):
            part = merges[i : i + _UNION_FRAMES]
            outlines += await ai.union_outlines(
                [[found[oid][m.frame][j] for oid, ix in m.parts.items() for j in ix] for m in part],
                size,
                tracking_quality.OUTLINE_EPSILON,
                tracking_quality.MIN_CONTOUR_AREA,
            )
    except (AIRefused, AIUnavailable, AIOutOfMemory, SessionLost) as exc:
        logger.warning("shapes one inside the other kept apart: no outline (%s)", exc)
        return [], []
    return merges, outlines


async def _same_object(
    shape: Keyframe, candidates: Sequence[TrackedObject], chunk: Chunk
) -> TrackedObject | None:
    """Find the earlier object that a shape starting an object in a new run
    belongs to. Two objects of one label drawn on the same frame are told
    apart by where each was tracked."""
    if len(candidates) < 2:
        return candidates[0] if candidates else None
    drawn = tracking_masks.draw_rings(shape.rings, chunk.scale, (chunk.width, chunk.height))
    best, best_share = candidates[0], -1.0
    async with async_session_factory() as db:
        for obj in sorted(candidates, key=lambda o: o.number):
            row = (
                await db.execute(
                    select(TrackedShape.geometry)
                    .where(
                        TrackedShape.object_id == obj.id,
                        TrackedShape.frame_number >= obj.start_frame,
                    )
                    .order_by(TrackedShape.frame_number)
                    .limit(1)
                )
            ).scalar_one_or_none()
            rings = (row or {}).get("rings", [])
            where = tracking_masks.draw_rings(rings, chunk.scale, (chunk.width, chunk.height))
            share = tracking_masks.overlap_share(drawn, where)
            if share > best_share:
                best, best_share = obj, share
    return best


async def _prepare(
    plan: ChunkPlan,
    live: dict[str, dict],
    objects: dict[str, TrackedObject],
    chunk: Chunk,
    frontier: int,
) -> tuple[list[Tracked], dict[str, list[tuple[int, dict]]], list[TrackedObject]]:
    """Decide which objects are tracked in this chunk and what each is seeded
    with. New objects are not written until the chunk's results are, so a
    retry creates them again and nothing is left behind."""
    tracked: list[Tracked] = []
    seeds: dict[str, list[tuple[int, dict]]] = {}
    seat = 0
    first_new = plan.frames[1] if plan.continues and len(plan.frames) > 1 else plan.frames[0]
    for oid, state in live.items():
        obj = objects.get(oid)
        if obj is None:
            continue
        if obj.end_frame is not None and obj.end_frame < first_new:
            continue
        seat += 1
        t = Tracked(oid, str(obj.label_id), seat, obj.end_frame)
        tracked.append(t)
        if state["frame"] == frontier and plan.continues:
            mask = state.get("mask") or chunk.mask_of(state.get("rings", ()))
            seeds.setdefault(oid, []).append((frontier, {"mask": mask}))
        for shape in plan.corrections.get(oid, ()):
            seeds.setdefault(oid, []).append((shape.frame, _seed_of(shape, chunk)))

    reused: dict[tuple[str, int], list[TrackedObject]] = {}
    for obj in objects.values():
        if str(obj.id) not in live:
            reused.setdefault((str(obj.label_id), obj.start_frame), []).append(obj)
    new_rows: list[TrackedObject] = []
    taken: set[str] = set()
    for i, shape in enumerate(plan.new_objects):
        seat += 1
        # An object tracked again by a new run keeps its number and its end
        # frame: use the object the shape is tied to, or else the earlier
        # object that started on this frame.
        row = objects.get(shape.object_id or "")
        if (
            row is None
            or str(row.id) in live
            or str(row.id) in taken
            or (row.end_frame is not None and row.end_frame < shape.frame)
        ):
            free = [
                o for o in reused.get((shape.label_id, shape.frame), ()) if str(o.id) not in taken
            ]
            row = await _same_object(shape, free, chunk)
        if row is None:
            row = TrackedObject(
                id=uuid.uuid4(),
                label_id=uuid.UUID(shape.label_id),
                start_frame=shape.frame,
            )
            new_rows.append(row)
        oid = str(row.id)
        taken.add(oid)
        tracked.append(Tracked(oid, shape.label_id, seat, row.end_frame, True, shape.frame))
        seeds.setdefault(oid, []).append((shape.frame, _seed_of(shape, chunk)))
        for later in plan.corrections.get(tracking_plan.new_key(i), ()):
            seeds[oid].append((later.frame, _seed_of(later, chunk)))
    return tracked, seeds, new_rows


def _seed_of(shape: Keyframe, chunk: Chunk) -> dict:
    words: dict = {"text": shape.text} if shape.text else {}
    if shape.ids:
        words["ids"] = list(shape.ids)
    seed: dict = {"mask": chunk.mask_of(shape.rings), "drawn": True, **words}
    if shape.box is not None:
        seed["box"] = chunk.box_of(shape.box)
    if shape.box_id is not None:
        seed["box_id"] = shape.box_id
    if shape.points:
        seed["points"] = [[x * chunk.scale, y * chunk.scale] for x, y in shape.points]
        seed["negatives"] = [[x * chunk.scale, y * chunk.scale] for x, y in shape.negatives]
    return seed
