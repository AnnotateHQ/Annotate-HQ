"""Training exports: a workspace's annotations as a dataset to train a model on.

Most teams that annotate go on to train a model, and the step between the two
is where work is lost: pulling the right frames out of each video, matching
them to the annotations' frame numbers, converting the shapes to a format a
training library reads, and splitting the data so that no video is in both
training and validation. An export does all of it on the server and gives one
ZIP:

    <name>/
      README.txt                     what is in it, and how the files are written
      data.yaml                      the folders of the text labels and the class names
      images/train/<video>_<frame>.jpg
      images/val/...
      labels/train/<video>_<frame>.txt    text labels: boxes, or outlines for segmentation
      labels/val/...
      annotations/instances_train.json    COCO, with boxes and outlines
      annotations/instances_val.json
      frames/train/<video>/<frame>.jpg    every frame of the samples with events, and the
      frames/val/...                      frames with text
      labels/events_train.csv             one row per picture in frames/ of a sample with
      labels/events_val.csv               events, one 0/1 column per event label
      annotations/events_train.json       each sample's events: first and last frame, start
      annotations/events_val.json         and end in seconds (ActivityNet's layout)
      annotations/text_train.jsonl        one line per text: label, words, frames, pictures
      annotations/text_val.jsonl

Shapes go in images/ only on the frames that have shapes: a picture there with
no shape would teach a detector that nothing is on it. Events and text have
their own folder of pictures, frames/, which holds every frame of a sample
with events (a frame no event covers is as much an example as one an event
does), at the sample's own rate (training_marks), and the frames with text.
On a CT scan the folder is slices/ and events are slice marks.

The frames are read from the stored stream with the same frame counting as
tracking and detection (stream_frames), at the size they were drawn on (the
annotation space), so the shapes' coordinates map to the pictures exactly. On a
CT scan the frames are its axial slices, drawn through the scan's own window.

Which annotations a sample gives is chosen as for a fine-tune (training_service,
training_marks): by default its final set if it has one, else the final set
its rule would build, else the annotations of the person who asked. The export
can be limited to some samples, and take one frame in N of each video's
frames, or N of them at random. Part of the videos can be kept out of training
as a validation set; all the frames of a video go to the same set, since
frames of one video look alike.

Shapes drawn partly outside the picture are cut at its edges, and the text
labels and the COCO files are written from the same cut outlines, so the two
formats always agree.
"""

import asyncio
import csv
import hashlib
import hmac
import io
import json
import logging
import math
import os
import random
import re
import textwrap
import uuid
import zipfile
from bisect import bisect_left, bisect_right
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

import numpy as np
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.models.dataset import Dataset, VideoStatus
from src.models.label import Label, LabelType
from src.models.sample import Sample
from src.models.training_export import ACTIVE_STATUSES, TrainingExport
from src.models.user import User
from src.models.workspace import Workspace
from src.services import (
    disk_space,
    media_words,
    sample_clips,
    stream_frames,
    training_marks,
    training_service,
)
from src.services.annotation_space import coordinate_space
from src.services.statistics_export_service import spreadsheet_safe
from src.services.stream_frames import StreamUnreadable
from src.services.training_marks import SampleMarks

logger = logging.getLogger(__name__)

#: The layers an export can take shapes from (training_service.SOURCES; one
#: person's layer is chosen on the editor and the fine-tune form only).
SOURCES = ("auto", "final", "all", "mine")
#: What the text label files contain.
TEXT_SHAPES = ("boxes", "outlines")
VAL_SHARES = (0.0, 0.1, 0.2, 0.3)
#: The largest N of "one frame in N".
MAX_FRAME_STEP = 100_000
#: How long a download link works.
LINK_SECONDS = 120
#: The most frames one export takes: about 2 GB of pictures at 720p.
MAX_FRAMES = 20_000
#: Frames read by one ffmpeg call: at most this many, spanning at most this many
#: frames of the video (about a minute at 25 frames per second), so that one
#: call decodes little that is not kept.
READ_GROUP = 60
READ_SPAN = 1_500
#: A running export writes its progress at least this often; one silent for
#: longer has stopped (its worker restarted) and is shown as failed.
STALE_AFTER = timedelta(minutes=15)


class ExportRefused(ValueError):
    """What was asked cannot be exported; the message says why, for the user."""


def export_dir() -> str:
    return os.path.join(settings.upload_dir, "training-exports")


def export_path(export_id: uuid.UUID) -> str:
    return os.path.join(export_dir(), f"{export_id}.zip")


def _signature(export_id: uuid.UUID, user_id: uuid.UUID, expires: int) -> str:
    key = hmac.new(settings.jwt_secret_key.encode(), b"annotatehq training export", hashlib.sha256)
    message = f"{export_id}:{user_id}:{expires}".encode()
    return hmac.new(key.digest(), message, hashlib.sha256).hexdigest()


def sign_link(export_id: uuid.UUID, user_id: uuid.UUID, now: float) -> tuple[int, str]:
    """A download link's expiry time and signature. The browser saves a large
    ZIP itself from a plain link (with its own progress), which a request with
    the sign-in header could not do without keeping the whole file in memory.
    The link names the person, works for LINK_SECONDS, and the person must
    still be allowed to download when it is used."""
    expires = int(now) + LINK_SECONDS
    return expires, _signature(export_id, user_id, expires)


def link_valid(
    export_id: uuid.UUID, user_id: uuid.UUID, expires: int, sig: str, now: float
) -> bool:
    if expires < now or expires > now + LINK_SECONDS + 5 or not sig.isascii():
        return False
    return hmac.compare_digest(_signature(export_id, user_id, expires), sig)


# ── Pure parts ─────────────────────────────────────────────────────────────


def split_videos(
    dataset_ids: list[str], val_share: float, group_of: dict[str, str] | None = None
) -> set[str]:
    """The videos kept for validation: ``val_share`` of them, rounded, at least
    one when there are two videos or more and the share is not 0, never all of
    them. Videos of one group (``group_of``: a video joined from clips and the
    videos its clips come from, which hold the same pictures) go to the same
    side. The choice depends only on the videos' ids, so the same export asked
    again gives the same split."""
    n = len(dataset_ids)
    if n < 2 or val_share <= 0:
        return set()
    count = min(n - 1, max(1, round(n * val_share)))
    groups: dict[str, list[str]] = {}
    for d in dataset_ids:
        groups.setdefault((group_of or {}).get(d, d), []).append(d)
    ranked = sorted(groups, key=lambda g: hashlib.sha256(g.encode()).hexdigest())
    out: set[str] = set()
    for g in ranked:
        if len(out) + len(groups[g]) <= count:
            out.update(groups[g])
    if not out:
        # Every group is larger than the share: the first that leaves some
        # video for training.
        out = next((set(groups[g]) for g in ranked if len(groups[g]) < n), set())
    return out


def frame_groups(frames: list[int]) -> list[list[int]]:
    """Ascending frames in groups to read together (READ_GROUP, READ_SPAN)."""
    groups: list[list[int]] = []
    for f in frames:
        if groups and len(groups[-1]) < READ_GROUP and f - groups[-1][0] < READ_SPAN:
            groups[-1].append(f)
        else:
            groups.append([f])
    return groups


def file_stem(dataset_name: str, dataset_id: str, word: str = "video") -> str:
    """A video's part of a picture's name: its name in safe characters and the
    start of its id (two videos may have the same name); ``word`` when its name
    has no safe characters."""
    safe = re.sub(r"[^A-Za-z0-9]+", "-", dataset_name).strip("-")[:40] or word
    return f"{safe}_{dataset_id[:8]}"


Ring = list[list[float]]


def _ring_area(ring: Ring) -> float:
    return abs(
        sum(
            ring[i][0] * ring[(i + 1) % len(ring)][1] - ring[(i + 1) % len(ring)][0] * ring[i][1]
            for i in range(len(ring))
        )
        / 2
    )


def clip_ring(ring: Ring, width: int, height: int) -> Ring | None:
    """The part of an outline inside the picture, cut along the picture's edges
    (Sutherland-Hodgman, one edge after the other), or None when nothing with
    an area is left. Moving each point to the nearest edge instead would change
    the shape of what is inside: a corner far outside would pull an edge across
    the picture."""
    pts = [[float(p[0]), float(p[1])] for p in ring]
    # (axis, bound, keep the side above the bound)
    for axis, bound, above in (
        (0, 0.0, True),
        (0, width, False),
        (1, 0.0, True),
        (1, height, False),
    ):
        if not pts:
            return None
        out: Ring = []
        for i, cur in enumerate(pts):
            prev = pts[i - 1]
            cur_in = cur[axis] >= bound if above else cur[axis] <= bound
            prev_in = prev[axis] >= bound if above else prev[axis] <= bound
            if cur_in != prev_in:
                t = (bound - prev[axis]) / (cur[axis] - prev[axis])
                cross = [prev[0] + t * (cur[0] - prev[0]), prev[1] + t * (cur[1] - prev[1])]
                cross[axis] = bound
                out.append(cross)
            if cur_in:
                out.append(cur)
        pts = out
    # The same point twice in a row (where the outline met an edge at a point
    # already on it) adds nothing.
    kept = [p for i, p in enumerate(pts) if p != pts[i - 1]] if len(pts) > 1 else pts
    if len(kept) < 3 or _ring_area(kept) <= 0:
        return None
    return kept


def object_rings(rings: list[Ring], width: int, height: int) -> list[Ring]:
    """An object's outlines cut at the picture's edges (clip_ring), without
    the ones left with no area."""
    return [c for r in rings if (c := clip_ring(r, width, height)) is not None]


def _bounds(clipped: list[Ring]) -> tuple[float, float, float, float] | None:
    """The box around cut outlines: x0, y0, x1, y1, or None when it is less than
    a pixel wide or high."""
    xs = [p[0] for r in clipped for p in r]
    ys = [p[1] for r in clipped for p in r]
    if not xs:
        return None
    x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
    if x1 - x0 < 1 or y1 - y0 < 1:
        return None
    return x0, y0, x1, y1


def _inside(ring: Ring, px: np.ndarray, py: np.ndarray) -> np.ndarray:
    """Which of the points (px, py) are inside the ring (even-odd rule)."""
    inside = np.zeros(px.shape, dtype=bool)
    for i in range(len(ring)):
        (x1, y1), (x2, y2) = ring[i - 1], ring[i]
        if y1 == y2:
            continue
        crosses = (y1 > py) != (y2 > py)
        inside ^= crosses & (px < x1 + (py - y1) * (x2 - x1) / (y2 - y1))
    return inside


def _area(clipped: list[Ring]) -> float:
    """The area an object covers. Pieces that do not overlap add up. Where some
    overlap, the area covered is counted on the pixels (as a mask of the
    object would be), so that an overlap is not counted twice."""
    boxes = [
        (min(p[0] for p in r), min(p[1] for p in r), max(p[0] for p in r), max(p[1] for p in r))
        for r in clipped
    ]
    overlap = any(
        a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]
        for i, a in enumerate(boxes)
        for b in boxes[i + 1 :]
    )
    if not overlap:
        return sum(_ring_area(r) for r in clipped)
    x0, y0 = math.floor(min(b[0] for b in boxes)), math.floor(min(b[1] for b in boxes))
    x1, y1 = math.ceil(max(b[2] for b in boxes)), math.ceil(max(b[3] for b in boxes))
    py, px = np.mgrid[y0:y1, x0:x1].astype(float) + 0.5
    covered = np.zeros(px.shape, dtype=bool)
    for r in clipped:
        covered |= _inside(r, px, py)
    return float(covered.sum())


def text_label_lines(
    cls: int, rings: list[Ring], width: int, height: int, shapes: str
) -> list[str]:
    """One object's lines in a text label file, coordinates as fractions of the
    picture's width and height: ``class cx cy w h`` for its box, or
    ``class x1 y1 x2 y2 ...`` for each of its outlines (one line per piece).
    Nothing for an object with no extent inside the picture."""
    clipped = object_rings(rings, width, height)
    b = _bounds(clipped)
    if b is None:
        return []
    if shapes == "boxes":
        x0, y0, x1, y1 = b
        return [
            f"{cls} {(x0 + x1) / 2 / width:.6f} {(y0 + y1) / 2 / height:.6f} "
            f"{(x1 - x0) / width:.6f} {(y1 - y0) / height:.6f}"
        ]
    return [
        f"{cls} " + " ".join(f"{x / width:.6f} {y / height:.6f}" for x, y in ring)
        for ring in clipped
    ]


def coco_object(rings: list[Ring], width: int, height: int) -> dict | None:
    """One object's COCO fields (bbox, segmentation, area), from its outlines
    cut at the picture's edges, or None when it has no extent inside the
    picture."""
    clipped = object_rings(rings, width, height)
    b = _bounds(clipped)
    if b is None:
        return None
    # Rounded as the outline's points are, so the box is exactly their bounds.
    x0, y0, x1, y1 = (round(v, 2) for v in b)
    return {
        "bbox": [x0, y0, round(x1 - x0, 2), round(y1 - y0, 2)],
        "segmentation": [[round(v, 2) for x, y in r for v in (x, y)] for r in clipped],
        "area": round(_area(clipped), 2),
        "iscrowd": 0,
    }


def pick_at_random(given: dict[uuid.UUID, np.ndarray], count: int) -> dict[uuid.UUID, list[int]]:
    """``count`` of the frames, chosen at random among all the videos'
    (``given``: for each video, True on each of its frames to pick from, the
    last one True). The choice depends only on which frames there are, so the
    same export asked again takes the same frames."""
    order = sorted(given, key=str)
    sizes = [int(np.count_nonzero(given[d])) for d in order]
    total = sum(sizes)
    if total <= count:
        return {d: np.flatnonzero(given[d]).tolist() for d in order}
    digest = hashlib.sha256()
    for d in order:
        digest.update(f"{d}:{given[d].size}\n".encode())
        digest.update(np.packbits(given[d]).tobytes())
    picks = sorted(random.Random(digest.hexdigest()).sample(range(total), count))
    out: dict[uuid.UUID, list[int]] = {}
    base = at = 0
    for d, size in zip(order, sizes, strict=True):
        end = bisect_left(picks, base + size, lo=at)
        if end > at:
            frames = np.flatnonzero(given[d])
            out[d] = frames[np.array(picks[at:end]) - base].tolist()
        base, at = base + size, end
    return out


# ── Planning: which frames, with which objects ─────────────────────────────


@dataclass
class PlannedFrame:
    # The sample whose shapes the frame takes (None: a frame without shapes).
    sample_id: uuid.UUID | None
    # (class index, rings, words written on it) for each object: a picture in
    # images/ when there are any.
    objects: list[tuple[int, list[list[list[float]]], str | None]] = field(default_factory=list)
    # A picture in frames/: a frame of a sample with events, or with text.
    in_frames: bool = False
    # The sample whose events its row of the events table takes (None: no row).
    events_of: uuid.UUID | None = None


@dataclass
class Plan:
    # The shape labels, in class order.
    labels: list[Label]
    # dataset id -> frame -> what goes on it
    frames: dict[uuid.UUID, dict[int, PlannedFrame]]
    datasets: dict[uuid.UUID, Dataset]
    notes: list[dict]
    # Videos and frames, or scans and slices, for the notes and the README.
    words: media_words.Words = media_words.VIDEO
    event_labels: list[Label] = field(default_factory=list)
    text_labels: list[Label] = field(default_factory=list)
    # The events and texts of each sample that has some.
    marks: list[SampleMarks] = field(default_factory=list)
    # With N frames at random: how many there were to pick from.
    picked_from: int = 0
    # How many frames were chosen. Above MAX_FRAMES, ``frames`` is left empty.
    count: int | None = None

    @property
    def frame_count(self) -> int:
        if self.count is not None:
            return self.count
        return sum(len(f) for f in self.frames.values())


async def plan_export(db: AsyncSession, export: TrainingExport, user: User) -> Plan:
    """The frames the export writes and what goes on each, from the layer the
    export asked for: the objects of each shape label in turn, then the events
    and texts of the other labels."""
    ids = [uuid.UUID(x) for x in export.label_ids]
    by_id = {
        lab.id: lab
        for lab in (
            await db.execute(
                select(Label).where(
                    Label.id.in_(ids),
                    Label.workspace_id == export.workspace_id,
                )
            )
        ).scalars()
    }
    chosen = [by_id[i] for i in ids if i in by_id]
    labels = [lab for lab in chosen if lab.label_type == LabelType.shape]
    event_labels = [lab for lab in chosen if lab.label_type == LabelType.event]
    text_labels = [lab for lab in chosen if lab.label_type == LabelType.text]
    ws = await db.get(Workspace, export.workspace_id)
    w = media_words.words(ws.kind if ws else None)
    wanted = {uuid.UUID(x) for x in export.dataset_ids} if export.dataset_ids else None
    wanted_samples = {uuid.UUID(x) for x in export.sample_ids} if export.sample_ids else None
    frames: dict[uuid.UUID, dict[int, PlannedFrame]] = {}
    notes: list[dict] = []
    seen_notes: set[tuple[str, str]] = set()
    doubled: set[tuple[str, int]] = set()

    def note(sample: str, text: str) -> None:
        if (sample, text) not in seen_notes:
            seen_notes.add((sample, text))
            notes.append({"sample": sample, "note": text})

    for cls, label in enumerate(labels):
        found = await training_service.examples(
            db,
            export.workspace_id,
            label.id,
            label.name,
            export.source,
            user,
            outlines=True,
            # From the workspace page, as a fine-tune there: any layer.
            blind_rule=False,
            boxes=True,
            # Only the chosen samples are combined, so the time the combining
            # may take is spent on them.
            sample_ids=list(wanted_samples) if wanted_samples is not None else None,
        )
        for ex in found.samples:
            if wanted is not None and ex.dataset_id not in wanted:
                continue
            if wanted_samples is not None and ex.sample_id not in wanted_samples:
                continue
            if ex.note:
                note(ex.sample_name, ex.note)
            of_video = frames.setdefault(ex.dataset_id, {})
            for frame, objects in ex.frames.items():
                planned = of_video.get(frame)
                if planned is None:
                    planned = of_video[frame] = PlannedFrame(ex.sample_id)
                elif planned.sample_id != ex.sample_id:
                    # Two samples of one video with shapes on the same frame
                    # (overlapping clips): the picture is written once, with
                    # the first sample's shapes.
                    if (ex.sample_name, frame) not in doubled:
                        doubled.add((ex.sample_name, frame))
                    continue
                for key, rings in objects.items():
                    planned.objects.append((cls, rings, ex.words.get((frame, key))))
    kept_marks: list[SampleMarks] = []
    if event_labels or text_labels:
        for sm in await training_marks.marks(
            db,
            export.workspace_id,
            [lab.id for lab in (*event_labels, *text_labels)],
            export.source,
            user,
            sample_ids=wanted_samples,
        ):
            if wanted is not None and sm.dataset_id not in wanted:
                continue
            if sm.note:
                note(sm.sample_name, sm.note)
            if not sm.events and not sm.texts:
                continue
            kept_marks.append(sm)
    marks_of: dict[uuid.UUID, list[SampleMarks]] = {}
    for sm in kept_marks:
        marks_of.setdefault(sm.dataset_id, []).append(sm)
    videos = list(dict.fromkeys([*frames, *marks_of]))
    datasets = {
        d.id: d for d in (await db.execute(select(Dataset).where(Dataset.id.in_(videos)))).scalars()
    }
    # For each video, True on each frame it gives (``given``), and on each
    # picture in frames/ (``held``). A sample with events gives every frame
    # of a long video: frames are counted and picked from these, and only the
    # frames picked are listed.
    given: dict[uuid.UUID, np.ndarray] = {}
    held: dict[uuid.UUID, np.ndarray] = {}
    doubled_events: dict[str, int] = {}
    for did in videos:
        ds = datasets.get(did)
        if ds is None or ds.video_status != VideoStatus.ready:
            name = ds.name if ds else str(did)
            note(name, f"Its {w.video} is not ready, so it was left out.")
            continue
        with_shapes = frames.get(did, {})
        here = marks_of.get(did, [])
        size = max(
            [max(with_shapes, default=-1) + 1, *(r[-1] + 1 for sm in here for r in sm.runs if r)]
        )
        if size == 0:
            continue
        pictures = np.zeros(size, dtype=bool)
        with_events = np.zeros(size, dtype=bool)
        for sm in here:
            mine = np.zeros(size, dtype=bool)
            for r in sm.runs:
                mine[r.start : r.stop : r.step] = True
            if sm.events:
                # A row of the events table takes one sample's events: the
                # first with events there.
                if again := int(np.count_nonzero(mine & with_events)):
                    doubled_events[sm.sample_name] = doubled_events.get(sm.sample_name, 0) + again
                with_events |= mine
            pictures |= mine
        gives = pictures.copy()
        gives[list(with_shapes)] = True
        given[did], held[did] = gives, pictures
    events_word = "slice marks" if w is media_words.SCAN else "events"
    counted = {s: sum(1 for t, _ in doubled if t == s) for s in {s for s, _ in doubled}}
    for per_sample, what in ((counted, "shapes"), (doubled_events, events_word)):
        for sample in sorted(per_sample):
            count = per_sample[sample]
            where = "there" if what == "shapes" else f"in the {events_word} table"
            note(
                sample,
                f"{count} of its {w.frames} {'is' if count == 1 else 'are'} also in another "
                f"sample of the same {w.video}; the other sample's {what} were used {where}.",
            )
    # One frame in ``frame_step`` of each video's frames, from the first; or
    # ``random_frames`` of them, among all the videos'.
    if export.frame_step > 1:
        for did, gives in given.items():
            stepped = np.zeros(gives.size, dtype=bool)
            stepped[np.flatnonzero(gives)[:: export.frame_step]] = True
            given[did] = stepped[: np.flatnonzero(stepped)[-1] + 1]
    picked_from = sum(int(np.count_nonzero(gives)) for gives in given.values())
    count = picked_from
    if export.random_frames is not None:
        count = min(count, export.random_frames)
    picked: dict[uuid.UUID, list[int]] = {}
    if 0 < count <= MAX_FRAMES:
        if count < picked_from:
            picked = pick_at_random(given, count)
        else:
            picked = {d: np.flatnonzero(gives).tolist() for d, gives in given.items()}
    planned_frames: dict[uuid.UUID, dict[int, PlannedFrame]] = {}
    for did, on_video in picked.items():
        if not on_video:
            continue
        with_shapes = frames.get(did, {})
        here = marks_of.get(did, [])
        planned_frames[did] = {}
        for frame in on_video:
            planned = with_shapes.get(frame) or PlannedFrame(None)
            # A picture is written once, whichever samples give it; each text
            # lists its pictures.
            planned.in_frames = bool(held[did][frame])
            planned.events_of = next(
                (
                    sm.sample_id
                    for sm in here
                    if sm.events and training_marks.in_runs(sm.runs, frame)
                ),
                None,
            )
            planned_frames[did][frame] = planned
    frames = planned_frames
    if labels and not any(p.objects for of_video in frames.values() for p in of_video.values()):
        # No shapes of these labels in what is exported (only events or
        # texts): no images/ or labels/ folders, and the README does not list them.
        labels = []
    return Plan(
        labels,
        frames,
        datasets,
        notes,
        w,
        event_labels,
        text_labels,
        kept_marks,
        picked_from=picked_from,
        count=count,
    )


# ── The requests ───────────────────────────────────────────────────────────


async def create(
    db: AsyncSession,
    ws: Workspace,
    user: User,
    *,
    label_ids: list[uuid.UUID],
    dataset_ids: list[uuid.UUID] | None,
    source: str,
    text_shapes: str,
    val_share: float,
    frame_step: int = 1,
    sample_ids: list[uuid.UUID] | None = None,
    random_frames: int | None = None,
) -> TrainingExport:
    """Records a new export, after checking what was asked. Raises ExportRefused."""
    w = media_words.words(ws.kind)
    if source not in SOURCES:
        raise ExportRefused("Choose which annotations to export.")
    if text_shapes not in TEXT_SHAPES:
        raise ExportRefused("Choose boxes or outlines for the text labels.")
    if val_share not in VAL_SHARES:
        raise ExportRefused(f"The share of {w.video}s for validation must be 0, 10, 20 or 30%.")
    if not 1 <= frame_step <= MAX_FRAME_STEP:
        raise ExportRefused(f"One {w.frame} in N takes an N from 1 to {MAX_FRAME_STEP:,}.")
    if random_frames is not None and not 1 <= random_frames <= MAX_FRAMES:
        raise ExportRefused(f"{w.Frame}s at random: from 1 to {MAX_FRAMES:,}.")
    if random_frames is not None and frame_step > 1:
        raise ExportRefused(f"Choose one {w.frame} in N or {w.frames} at random, not both.")
    if not label_ids:
        raise ExportRefused("Choose at least one label.")
    labels = set(
        (
            await db.execute(
                select(Label.id).where(Label.id.in_(label_ids), Label.workspace_id == ws.id)
            )
        ).scalars()
    )
    if labels != set(label_ids):
        raise ExportRefused("Some of the labels are not labels of this workspace.")
    if dataset_ids is not None:
        if not dataset_ids:
            raise ExportRefused(f"Choose at least one {w.video}.")
        found = set(
            (
                await db.execute(
                    select(Dataset.id).where(
                        Dataset.id.in_(dataset_ids), Dataset.workspace_id == ws.id
                    )
                )
            ).scalars()
        )
        if found != set(dataset_ids):
            raise ExportRefused(f"Some of the {w.video}s are not in this workspace.")
    if sample_ids is not None:
        if not sample_ids:
            raise ExportRefused("Choose at least one sample.")
        found = set(
            (
                await db.execute(
                    select(Sample.id)
                    .join(Dataset, Sample.dataset_id == Dataset.id)
                    .where(Sample.id.in_(sample_ids), Dataset.workspace_id == ws.id)
                )
            ).scalars()
        )
        if found != set(sample_ids):
            raise ExportRefused("Some of the samples are not in this workspace.")
    await mark_stale(db, ws.id)
    busy = (
        await db.execute(
            select(TrainingExport.id).where(
                TrainingExport.workspace_id == ws.id,
                TrainingExport.status.in_(ACTIVE_STATUSES),
            )
        )
    ).first()
    if busy:
        raise ExportRefused("An export of this workspace is being made. Wait for it, or stop it.")
    export = TrainingExport(
        workspace_id=ws.id,
        created_by_id=user.id,
        status="queued",
        label_ids=[str(i) for i in label_ids],
        dataset_ids=[str(i) for i in dataset_ids] if dataset_ids is not None else None,
        sample_ids=[str(i) for i in sample_ids] if sample_ids is not None else None,
        source=source,
        text_shapes=text_shapes,
        val_share=val_share,
        frame_step=frame_step,
        random_frames=random_frames,
        notes=[],
    )
    try:
        async with db.begin_nested():
            db.add(export)
    except IntegrityError as exc:
        # Two exports started at once: the other one was stored first.
        if "uq_training_exports_active" not in str(exc.orig):
            raise
        raise ExportRefused(
            "An export of this workspace is being made. Wait for it, or stop it."
        ) from exc
    return export


async def mark_stale(db: AsyncSession, workspace_id: uuid.UUID) -> None:
    """Marks failed the exports of the workspace that stopped writing their
    progress: their worker restarted while making them."""
    await db.execute(
        update(TrainingExport)
        .where(
            TrainingExport.workspace_id == workspace_id,
            TrainingExport.status == "running",
            TrainingExport.updated_at < datetime.now(UTC) - STALE_AFTER,
        )
        .values(
            status="failed",
            error="The export stopped before it ended. Make it again.",
            finished_at=datetime.now(UTC),
        )
    )


async def remove_file(export_id: uuid.UUID) -> None:
    for path in (export_path(export_id), export_path(export_id) + ".partial"):
        try:
            await asyncio.to_thread(os.remove, path)
        except FileNotFoundError:
            pass


async def remove_files(export_ids: list[uuid.UUID]) -> None:
    for export_id in export_ids:
        await remove_file(export_id)


async def export_ids_for_workspace(db: AsyncSession, workspace_id: uuid.UUID) -> list[uuid.UUID]:
    """The ids of a workspace's exports (for removing their files on delete)."""
    rows = await db.execute(
        select(TrainingExport.id).where(TrainingExport.workspace_id == workspace_id)
    )
    return list(rows.scalars().all())


async def export_ids_for_org(db: AsyncSession, org_id: uuid.UUID) -> list[uuid.UUID]:
    """The ids of an organization's exports (for removing their files on delete)."""
    rows = await db.execute(
        select(TrainingExport.id)
        .join(Workspace, TrainingExport.workspace_id == Workspace.id)
        .where(Workspace.organization_id == org_id)
    )
    return list(rows.scalars().all())


# ── Making the file (the tracking worker) ──────────────────────────────────


class _Stopped(Exception):
    """The export was stopped or deleted while being made."""


class _NoRoom(Exception):
    """The disk the export is written on has less free space than the uploads
    must leave (disk_space.below_floor)."""


README = """Training data exported from Annotate HQ
=========================================

{summary}

Folders
-------
{folders}

train and val: the pictures to train on, and the validation set, which comes from {videos}
kept out of training, to test the model on {videos} it has not seen. All the {frames} of a
{video} are in the same set.{together}{no_val} {naming}
{sections}
Using the files
---------------
{using}
{notes}"""

# One line per folder: _wrapped cuts it at the README's width, under the
# column of what is in it.
SHAPES_FOLDERS = (
    "images/train, images/val    the {frames}{with_shapes}, as JPEG pictures at the size they "
    "were annotated on ({size_note})\n"
    "labels/train, labels/val    text labels: one .txt per picture, with the picture's name, "
    "and one line per {text_unit}\n"
    "annotations/                COCO files (instances_train.json, instances_val.json) with "
    "each object's box, outlines and area, in pixels\n"
    "data.yaml                   the folders of the text labels and the class names"
)

SHAPES_SECTIONS = """
Classes
-------
COCO category id, class in the text labels, name:
{classes}

Coordinates
-----------
Text labels: {text_note}
COCO: bbox is [x, y, width, height] in pixels from the picture's top left corner;
segmentation has one list per piece of the object, x1, y1, x2, y2, ... in pixels; area is
in square pixels.
A shape drawn partly outside the picture is cut at the picture's edges, in both formats.{shape_words}
"""

SHAPES_USING = """The COCO files list every picture (file_name is its path from this folder) with its
objects. Detection libraries such as Detectron2, MMDetection and torchvision read them.
The text labels and data.yaml are for libraries that read one text file per picture."""


def _marks_words(w: media_words.Words) -> dict[str, str]:
    """The words of the events and text parts: slice marks on a CT scan."""
    scan = w is media_words.SCAN
    return {
        "event": "slice mark" if scan else "event",
        "an_event": "a slice mark" if scan else "an event",
        "events": "slice marks" if scan else "events",
        "Events": "Slice marks" if scan else "Events",
        "file": "slice_marks" if scan else "events",
        "folder": w.frames,
    }


def _in_words(names: Iterable[str]) -> str:
    """Names one after the other: "A", "A and B", "A, B and C"."""
    items = list(names)
    return items[0] if len(items) == 1 else f"{', '.join(items[:-1])} and {items[-1]}"


def _n(count: int, word: str, words: str | None = None) -> str:
    """A count in words: "1 picture", "2 pictures"."""
    return f"{count} {word if count == 1 else (words or word + 's')}"


#: The README's width, which its fixed parts are written to, and the column
#: where a folder's description starts.
README_WIDTH = 90
FOLDER_COLUMN = 28


def _wrapped(text: str) -> str:
    """The lines longer than the README's width cut at spaces. A line cut
    keeps its indent or, for a folder and what is in it, the column of what is
    in it."""
    out = []
    for line in text.split("\n"):
        if len(line) <= README_WIDTH:
            out.append(line)
            continue
        two = re.match(r"(\S.*?\s{2,})\S", line)
        indent = (
            " " * FOLDER_COLUMN
            if two and len(two.group(1)) == FOLDER_COLUMN
            else line[: len(line) - len(line.lstrip(" "))]
        )
        out.append(
            textwrap.fill(
                line,
                README_WIDTH,
                subsequent_indent=indent,
                break_long_words=False,
                break_on_hyphens=False,
            )
        )
    return "\n".join(out)


def _readme(export: TrainingExport, plan: Plan, counts: dict, sizes: set) -> str:
    w = plan.words
    m = _marks_words(w)
    scan = w is media_words.SCAN
    marks = bool(plan.event_labels or plan.text_labels)
    what = "annotations" if marks else "shapes"
    source = {
        "auto": "its final set if it has one, else the final set its rule would build, else "
        f"the {what} of the person who made the export",
        "final": "its final set",
        # Exports made before this choice was removed.
        "intersection": "what its annotators agree on",
        "all": f"every annotator's {what}",
        "mine": f"the {what} of the person who made the export",
    }[export.source]
    n = counts["videos"]
    videos_n = f"{n} {w.video}{'' if n == 1 else 's'}"
    images = counts["train_images"] + counts["val_images"]
    shape_part = (
        f"{_n(images, 'picture')} from {videos_n} ({counts['train_images']} for training, "
        f"{counts['val_images']} for validation), with {_n(counts['objects'], 'object')}. "
    )
    if not marks:
        summary = shape_part
    else:
        held = counts["train_frames"] + counts["val_frames"]
        parts = []
        if plan.labels:
            parts.append(
                f"{_n(images, 'picture')} with shapes ({counts['train_images']} for training, "
                f"{counts['val_images']} for validation), with {_n(counts['objects'], 'object')}"
            )
        found = []
        if plan.event_labels:
            found.append(_n(counts["events"], m["event"], m["events"]))
        if plan.text_labels:
            found.append(_n(counts["texts"], "text"))
        parts.append(
            f"{_n(held, 'picture')} in {m['folder']}/ ({counts['train_frames']} for training, "
            f"{counts['val_frames']} for validation), with {' and '.join(found)}"
        )
        summary = f"From {videos_n}: {'; '.join(parts)}. "
    summary += f"Each sample's {what} are {source}. "
    if not marks:
        among = f"those with {what}"
        each = f"each {w.video}'s {w.frames} with shapes"
        every = f"every {w.frame} with shapes"
    else:
        kinds = []
        if plan.labels:
            kinds.append(f"every {w.frame} with shapes")
        if plan.event_labels:
            kinds.append(f"every {w.frame} of the samples with {m['events']}")
        if plan.text_labels:
            kinds.append(f"the {w.frames} with text")
        every = kinds[0] if len(kinds) == 1 else ", ".join(kinds[:-1]) + f" and {kinds[-1]}"
        among = every
        each = f"each {w.video}'s {w.frames}, among {every}"
    if export.random_frames is not None and export.random_frames < plan.picked_from:
        summary += f"{w.Frame}s: {export.random_frames} at random among {among}."
    elif export.random_frames is not None:
        summary += (
            f"{w.Frame}s: {every}, as there were fewer than the {export.random_frames} asked for."
        )
    elif export.frame_step > 1:
        summary += f"{w.Frame}s: one in {export.frame_step} of {each}."
    else:
        summary += f"{w.Frame}s: {every}."

    folders: list[str] = []
    sections = ""
    using: list[str] = []
    if plan.labels:
        if export.text_shapes == "boxes":
            text_unit = "object"
            text_note = (
                "class x_centre y_centre width height, the box around the object, as "
                "fractions of the picture's width and height (0 to 1)."
            )
        else:
            text_unit = "piece of an object (one line for most objects)"
            text_note = (
                "class x1 y1 x2 y2 ..., the points of the outline, as fractions of "
                "the picture's width and height (0 to 1). An object drawn in several pieces has "
                "one line per piece."
            )
        folders.append(
            SHAPES_FOLDERS.format(
                frames=w.frames,
                with_shapes=" with shapes" if marks else "",
                size_note=", ".join(f"{a} x {b}" for a, b in sorted(sizes)) or "none",
                text_unit=text_unit,
            )
        )
        sections += SHAPES_SECTIONS.format(
            classes="\n".join(f"{i + 1}  {i}  {lab.name}" for i, lab in enumerate(plan.labels)),
            text_note=text_note,
            shape_words=(
                '\nWords written on an object (such as "left hand") are in its COCO entry, in '
                '"text".'
                if counts["shape_words"]
                else ""
            ),
        )
        using.append(SHAPES_USING)
    if marks:
        f, v = m["folder"], w.video
        pad = " " * FOLDER_COLUMN
        in_folder: list[str] = []
        if plan.event_labels:
            in_folder.append(f"every {w.frame} of the samples with {m['events']}")
        if plan.text_labels:
            in_folder.append(f"the {w.frames} with text")
        folders.append(
            f"{f}/train, {f}/val".ljust(FOLDER_COLUMN)
            + f"{' and '.join(in_folder)}, as JPEG pictures, one folder per {v}: "
            f"{f}/train/<{v}>/<{w.frame}>.jpg"
        )
        if plan.event_labels:
            folders.append(
                f"labels/{m['file']}_train.csv, labels/{m['file']}_val.csv\n"
                f"{pad}one row per picture in {f}/ of a sample with {m['events']}"
            )
            folders.append(
                f"annotations/{m['file']}_train.json, annotations/{m['file']}_val.json\n"
                f"{pad}each sample's {m['events']}"
            )
        if plan.text_labels:
            folders.append(
                f"annotations/text_train.jsonl, annotations/text_val.jsonl\n{pad}one line per text"
            )
        secs = "" if scan else ", seconds (the time of the frame in the video)"
        if plan.event_labels:
            names = ", ".join(lab.name for lab in plan.event_labels)
            segment = (
                ""
                if scan
                else ', and "segment", its start and end in seconds (the start of its first '
                "frame and the end of its last)"
            )
            rate = "" if scan else f", and the {v}'s frame rate and length in seconds"
            sections += (
                f"\n{m['Events']}\n{'-' * len(m['Events'])}\n"
                f"labels/{m['file']}_*.csv: image (the picture's path from this folder), {v}, "
                f"sample, {w.frame} (counted from 0){secs}, then one column per "
                f"{m['event']} label, in this order:\n  {names}\n"
                f"1 when {m['an_event']} of that label covers the {w.frame} in the sample, "
                f"else 0. {m['Events']} can overlap, so a row can have several 1s.\n"
                f'annotations/{m["file"]}_*.json: "database" has one entry per sample (the '
                f"layout of ActivityNet's files), with its {v}, the layer its "
                f"{m['events']} come from, its subset (training or validation), the folder of "
                f'its pictures and the {w.frames} in it{rate}; "annotations" has one per '
                f'{m["event"]}, with its label, its first and last {w.frame} ("{w.frames}", '
                f"inclusive){segment}.\n"
            )
            if export.source == "all":
                sections += (
                    f"Every annotator's {m['events']} are listed, one after the other; in the "
                    f"table, a {w.frame} is 1 when any of them covers it.\n"
                )
        if plan.text_labels:
            names = ", ".join(lab.name for lab in plan.text_labels)
            tsecs = "" if scan else ', its start and end in seconds ("seconds")'
            sections += (
                "\nText\n----\n"
                "annotations/text_*.jsonl: one JSON object per line, one per text, with its "
                'label, its words ("text", null for a label noted on its own), its '
                f'{v} and sample, its first and last {w.frame} ("{w.frames}", inclusive)'
                f'{tsecs}, and "images", the pictures of its {w.frames} in {f}/.\n'
                f"Labels of the texts: {names}\n"
            )
        if plan.event_labels:
            using.append(
                f"The {m['file']} table gives each picture its {m['event']} labels, for "
                f"training a classifier of {w.frames}. The {m['file']} JSON files give each "
                f"{m['event']}'s start and end, for models of {m['events']} "
                f"{'along the scan' if scan else 'over time'}, which "
                f"read a sample's pictures in order from its folder."
            )
        if plan.text_labels:
            using.append("The text file pairs pictures with the words written on them.")
    if plan.labels and not counts["val_images"]:
        kept = f"{w.video} with shapes" if counts.get("val_frames") else w.video
        no_val = (
            f"\nNo {kept} was kept out for validation: data.yaml gives the training pictures "
            "as the validation set too."
        )
    elif counts["val_images"] or counts.get("val_frames"):
        no_val = ""
    else:
        no_val = f"\nNo {w.video} was kept out for validation."
    # A video joined from clips of others goes to the set of the videos its
    # clips come from (split_videos).
    joined = []
    for d, ds in plan.datasets.items():
        sources = sample_clips.joined_from(ds.made_from) if d in plan.frames else []
        if sources:
            names = _in_words(s["name"] or "a deleted video" for s in sources)
            joined.append(f"{ds.name} (clips from {names})")
    together = (
        f" A {w.video} made of clips of other {w.video}s is in the same set as they are: "
        f"{', '.join(sorted(joined))}."
        if joined
        else ""
    )
    notes = ""
    if plan.notes:
        notes = "\nLeft out or worth knowing\n-------------------------\n" + "\n".join(
            f"{n['sample']}: {n['note']}" for n in plan.notes
        )
        notes += "\n"
    naming = (
        "A picture is named after its scan and its slice counted from 0, so the editor's "
        "slice is that number + 1."
        if scan
        else "A picture is named after its video and its frame number in the video, counted from 0."
    )
    if marks:
        naming += f" In {m['folder']}/, the folder is the {w.video}."
    text = README.format(
        summary=summary,
        frames=w.frames,
        video=w.video,
        videos=f"{w.video}s",
        folders="\n".join(folders),
        naming=naming,
        together=together,
        no_val=no_val,
        sections=sections,
        using="\n".join(using),
        notes=notes,
    )
    return _wrapped(text)


def _yaml_printable(ch: str) -> bool:
    """Whether a character can stand as it is in a YAML string in quotes: not
    one YAML does not allow in a file, nor one it reads as a line break."""
    o = ord(ch)
    return (
        ch == "\t"
        or 0x20 <= o <= 0x7E
        or (0xA0 <= o <= 0xD7FF and o not in (0x2028, 0x2029))
        or 0xE000 <= o <= 0xFFFD
        or 0x10000 <= o <= 0x10FFFF
    )


def _yaml_string(text: str) -> str:
    """A YAML string in double quotes. JSON's escapes are YAML's, but JSON
    writes a character past U+FFFF as two halves (an emoji as \\ud83d\\udd27),
    which a YAML reader takes for two broken characters. So the text is kept
    as it is, and only what YAML does not allow in a file is escaped."""
    quoted = json.dumps(text, ensure_ascii=False)
    return "".join(ch if _yaml_printable(ch) else f"\\u{ord(ch):04x}" for ch in quoted)


def _data_yaml(plan: Plan, has_val: bool) -> str:
    names = "\n".join(f"  {i}: {_yaml_string(lab.name)}" for i, lab in enumerate(plan.labels))
    # Without validation videos, the training pictures are the validation set
    # too (the README says so).
    val = "images/val" if has_val else "images/train"
    return f"path: .\ntrain: images/train\nval: {val}\nnames:\n{names}\n"


async def _progress(export_id: uuid.UUID, **values: object) -> None:
    """Writes the export's progress in a short transaction of its own, and
    raises _Stopped when someone stopped or deleted it, or it was marked failed
    for writing no progress for too long (mark_stale)."""
    from src.db.engine import async_session_factory

    async with async_session_factory() as db:
        row = (
            await db.execute(
                select(TrainingExport.stop_requested, TrainingExport.status).where(
                    TrainingExport.id == export_id
                )
            )
        ).first()
        if row is None or row[0] or row[1] != "running":
            raise _Stopped
        if values:
            await db.execute(
                update(TrainingExport).where(TrainingExport.id == export_id).values(**values)
            )
            await db.commit()


async def build(export_id: uuid.UUID) -> None:
    """Makes an export's file: plans it, reads the frames, writes the ZIP. Its
    outcome (ready, failed or stopped, with the reason) is written on the row.
    Run by the tracking worker's process (workers/exporter.py)."""
    from src.db.engine import async_session_factory

    async with async_session_factory() as db:
        # Taken in one statement, so the same export is never made twice.
        claimed = (
            await db.execute(
                update(TrainingExport)
                .where(TrainingExport.id == export_id, TrainingExport.status == "queued")
                .values(status="running", started_at=datetime.now(UTC))
                .returning(TrainingExport.id)
            )
        ).first()
        await db.commit()
        if claimed is None:
            return
        export = await db.get(TrainingExport, export_id)
        if export is None:
            return
        user = await db.get(User, export.created_by_id) if export.created_by_id else None
        if user is None:
            await _finish(export_id, "failed", error="The account that asked for it was deleted.")
            return
        try:
            plan = await plan_export(db, export, user)
        except Exception:
            logger.exception("Planning training export %s failed", export_id)
            await _finish(export_id, "failed", error="The annotations could not be read.")
            return
        await db.commit()
    try:
        # Stopped while it was planned.
        await _progress(export_id)
        w = plan.words
        if plan.frame_count == 0:
            what = "shapes" if not (plan.event_labels or plan.text_labels) else "annotations"
            await _finish(
                export_id,
                "failed",
                error=f"There are no {what} of these labels to export in these {w.video}s.",
                notes=plan.notes,
            )
            return
        if plan.frame_count > MAX_FRAMES:
            await _finish(
                export_id,
                "failed",
                error=(
                    f"{plan.frame_count:,} {w.frames} chosen. One export takes at most "
                    f"{MAX_FRAMES:,}."
                ),
                notes=plan.notes,
            )
            return
        await _progress(export_id, frames_total=plan.frame_count, notes=plan.notes)
        size = await _write(export, plan)
        if not await _finish(export_id, "ready", file_size=size, notes=plan.notes):
            # Deleted with its workspace, or marked failed, after its last
            # progress write.
            await remove_file(export_id)
    except _Stopped:
        await remove_file(export_id)
        await _finish(export_id, "stopped")
    except _NoRoom:
        await remove_file(export_id)
        await _finish(
            export_id,
            "failed",
            error="The server does not have enough free disk space for this export.",
            notes=plan.notes,
        )
    except Exception:
        logger.exception("Training export %s failed", export_id)
        await remove_file(export_id)
        await _finish(export_id, "failed", error="The export failed. Try again.")


async def _finish(export_id: uuid.UUID, status: str, **values: object) -> bool:
    """Writes the export's outcome. False when the export no longer exists, or
    is no longer running (marked failed by mark_stale)."""
    from src.db.engine import async_session_factory

    async with async_session_factory() as db:
        found = (
            await db.execute(
                update(TrainingExport)
                .where(TrainingExport.id == export_id, TrainingExport.status == "running")
                .values(status=status, finished_at=datetime.now(UTC), **values)
                .returning(TrainingExport.id)
            )
        ).first()
        await db.commit()
        return found is not None


async def _write(export: TrainingExport, plan: Plan) -> int:
    """Reads the frames and writes the ZIP; returns its size in bytes."""
    os.makedirs(export_dir(), exist_ok=True)
    final = export_path(export.id)
    partial = final + ".partial"
    root = f"training-data-{datetime.now(UTC):%Y%m%d}"
    val_videos = split_videos(
        sorted(str(d) for d in plan.frames),
        export.val_share,
        sample_clips.joined_groups(
            {str(d): ds.made_from for d, ds in plan.datasets.items() if d in plan.frames}
        ),
    )
    coco: dict[str, dict] = {
        split: {"images": [], "annotations": [], "categories": []} for split in ("train", "val")
    }
    # COCO category ids count from 1 (0 is the background for some libraries);
    # the classes in the text labels count from 0.
    for doc in coco.values():
        doc["categories"] = [
            {"id": i + 1, "name": lab.name, "supercategory": "object"}
            for i, lab in enumerate(plan.labels)
        ]
    counts = {
        "train_images": 0,
        "val_images": 0,
        "train_frames": 0,
        "val_frames": 0,
        "objects": 0,
        "shape_words": 0,
        "events": 0,
        "texts": 0,
        "videos": len(plan.frames),
    }
    sizes: set[tuple[int, int]] = set()
    # The pictures written in frames/, by video and frame, for the events and
    # text files, and the videos read.
    held: dict[tuple[uuid.UUID, int], str] = {}
    read: set[uuid.UUID] = set()
    done = 0
    with zipfile.ZipFile(partial, "w", zipfile.ZIP_DEFLATED) as zf:
        for did in sorted(plan.frames, key=lambda d: (plan.datasets[d].name, str(d))):
            ds = plan.datasets[did]
            split = "val" if str(did) in val_videos else "train"
            frames = sorted(plan.frames[did])
            try:
                info = await asyncio.to_thread(
                    stream_frames.open_stream,
                    settings.hls_dir,
                    str(ds.id),
                    ds.fps,
                    coordinate_space(ds),
                )
            except StreamUnreadable:
                plan.notes.append(
                    {
                        "sample": ds.name,
                        "note": f"Its {plan.words.video} could not be read, so it was left out.",
                    }
                )
                counts["videos"] -= 1
                done += len(frames)
                continue
            read.add(did)
            stem = file_stem(ds.name, str(ds.id), plan.words.video)
            for group in frame_groups(frames):
                if await asyncio.to_thread(disk_space.below_floor, export_dir()):
                    raise _NoRoom
                try:
                    pictures = await stream_frames.read_frames_at(info, group)
                except StreamUnreadable as exc:
                    plan.notes.append(
                        {
                            "sample": ds.name,
                            "note": f"Some {plan.words.frames} could not be read ({exc}).",
                        }
                    )
                    done += len(group)
                    continue
                # Written in a thread, as are the files below: the tracking
                # worker's other loops run in the same event loop.
                held.update(
                    await asyncio.to_thread(
                        _add_frames,
                        zf,
                        f"{root}/",
                        coco[split],
                        counts,
                        split,
                        stem,
                        list(zip(group, pictures, strict=True)),
                        (info.width, info.height),
                        plan.frames[did],
                        export.text_shapes,
                        plan.words,
                        did,
                    )
                )
                sizes.add((info.width, info.height))
                done += len(group)
                await _progress(export.id, frames_done=done, objects=counts["objects"])
        if plan.event_labels or plan.text_labels:
            await asyncio.to_thread(
                _add_marks, zf, root, export, plan, held, read, val_videos, counts
            )
        await asyncio.to_thread(_add_summary, zf, root, coco, export, plan, counts, sizes)
    await _progress(export.id, videos=counts["videos"], objects=counts["objects"])
    await asyncio.to_thread(os.replace, partial, final)
    return await asyncio.to_thread(os.path.getsize, final)


def _add_summary(
    zf: zipfile.ZipFile,
    root: str,
    coco: dict[str, dict],
    export: TrainingExport,
    plan: Plan,
    counts: dict,
    sizes: set[tuple[int, int]],
) -> None:
    """Writes the COCO files and data.yaml (with shape labels), and the README."""
    if plan.labels:
        for split, doc in coco.items():
            doc["info"] = {
                "description": "Training data exported from Annotate HQ",
                "date_created": datetime.now(UTC).isoformat(),
            }
            doc["licenses"] = []
            # allow_nan=False: the file is valid JSON, or the export fails.
            zf.writestr(
                f"{root}/annotations/instances_{split}.json",
                json.dumps(
                    {
                        k: doc[k]
                        for k in ("info", "licenses", "images", "annotations", "categories")
                    },
                    allow_nan=False,
                ),
            )
        zf.writestr(f"{root}/data.yaml", _data_yaml(plan, counts["val_images"] > 0))
    zf.writestr(f"{root}/README.txt", _readme(export, plan, counts, sizes))


def _seconds(frame: float, fps: float) -> float:
    return round(frame / fps, 3)


def _add_marks(
    zf: zipfile.ZipFile,
    root: str,
    export: TrainingExport,
    plan: Plan,
    held: dict[tuple[uuid.UUID, int], str],
    read: set[uuid.UUID],
    val_videos: set[str],
    counts: dict,
) -> None:
    """Writes the events table and list, and the texts, for each set: the
    samples of the videos that were read."""
    w = plan.words
    m = _marks_words(w)
    scan = w is media_words.SCAN
    names = {lab.id: lab.name for lab in (*plan.event_labels, *plan.text_labels)}
    event_ids = [lab.id for lab in plan.event_labels]
    by_sample = {sm.sample_id: sm for sm in plan.marks}
    order = sorted(read, key=lambda d: (plan.datasets[d].name, str(d)))
    # The pictures written in frames/, ascending, for each video.
    pictures_of: dict[uuid.UUID, list[int]] = {}
    for did, frame in sorted(held, key=lambda k: (str(k[0]), k[1])):
        pictures_of.setdefault(did, []).append(frame)
    for split in ("train", "val"):
        videos = [d for d in order if (str(d) in val_videos) == (split == "val")]
        samples = [sm for d in videos for sm in plan.marks if sm.dataset_id == d]
        if plan.event_labels:
            table = io.StringIO()
            out = csv.writer(table, lineterminator="\n")
            out.writerow(
                ["image", w.video, "sample", w.frame, *([] if scan else ["seconds"])]
                + [spreadsheet_safe(names[i]) for i in event_ids]
            )
            for did in videos:
                ds = plan.datasets[did]
                fps = float(ds.fps or 30)
                for frame in sorted(plan.frames[did]):
                    planned = plan.frames[did][frame]
                    if planned.events_of is None or (did, frame) not in held:
                        continue
                    sm = by_sample[planned.events_of]
                    out.writerow(
                        [
                            held[(did, frame)],
                            spreadsheet_safe(ds.name),
                            spreadsheet_safe(sm.sample_name),
                            frame,
                            *([] if scan else [_seconds(frame, fps)]),
                        ]
                        + [
                            int(
                                any(
                                    e.label_id == lid and e.first <= frame <= e.last
                                    for e in sm.events
                                )
                            )
                            for lid in event_ids
                        ]
                    )
            zf.writestr(f"{root}/labels/{m['file']}_{split}.csv", table.getvalue())
            database: dict[str, dict] = {}
            for sm in samples:
                if not sm.events:
                    continue
                ds = plan.datasets[sm.dataset_id]
                fps = float(ds.fps or 30)
                stem = file_stem(ds.name, str(ds.id), w.video)
                entry: dict = {
                    w.video: ds.name,
                    "sample": sm.sample_name,
                    # "final", "mine", "all", or the rule ("majority") of a
                    # final set built by it.
                    "layer": sm.rule if sm.source == "rule" else sm.source,
                    "subset": "validation" if split == "val" else "training",
                    "folder": f"{m['folder']}/{split}/{stem}",
                    w.frames: [
                        f
                        for f in pictures_of.get(sm.dataset_id, [])
                        if training_marks.in_runs(sm.runs, f)
                    ],
                }
                if not scan:
                    entry["fps"] = fps
                    entry["duration"] = _seconds(ds.frame_count or 0, fps)
                entry["annotations"] = [
                    {
                        "label": names[e.label_id],
                        w.frames: [e.first, e.last],
                        **(
                            {}
                            if scan
                            else {"segment": [_seconds(e.first, fps), _seconds(e.last + 1, fps)]}
                        ),
                    }
                    for e in sm.events
                ]
                counts["events"] += len(sm.events)
                database[f"{stem}_{str(sm.sample_id)[:8]}"] = entry
            zf.writestr(
                f"{root}/annotations/{m['file']}_{split}.json",
                json.dumps(
                    {
                        "info": {
                            "description": f"{m['Events']} exported from Annotate HQ",
                            "date_created": datetime.now(UTC).isoformat(),
                        },
                        "labels": [names[i] for i in event_ids],
                        "database": database,
                    },
                    allow_nan=False,
                    ensure_ascii=False,
                    indent=1,
                ),
            )
        if plan.text_labels:
            lines: list[str] = []
            for sm in samples:
                ds = plan.datasets[sm.dataset_id]
                fps = float(ds.fps or 30)
                on_video = pictures_of.get(sm.dataset_id, [])
                for t in sm.texts:
                    inside = on_video[
                        bisect_left(on_video, t.first) : bisect_right(on_video, t.last)
                    ]
                    line: dict = {
                        "label": names[t.label_id],
                        "text": t.words,
                        w.video: ds.name,
                        "sample": sm.sample_name,
                        w.frames: [t.first, t.last],
                    }
                    if not scan:
                        line["seconds"] = [_seconds(t.first, fps), _seconds(t.last + 1, fps)]
                    line["images"] = [
                        held[(sm.dataset_id, f)]
                        for f in inside
                        if training_marks.in_runs(sm.runs, f)
                    ]
                    lines.append(json.dumps(line, allow_nan=False, ensure_ascii=False))
                    counts["texts"] += 1
            zf.writestr(f"{root}/annotations/text_{split}.jsonl", "".join(f"{x}\n" for x in lines))


def _add_frames(
    zf: zipfile.ZipFile,
    prefix: str,
    doc: dict,
    counts: dict,
    split: str,
    stem: str,
    pictures: list[tuple[int, bytes]],
    size: tuple[int, int],
    planned: dict[int, PlannedFrame],
    text_shapes: str,
    words: media_words.Words,
    dataset_id: uuid.UUID,
) -> dict[tuple[uuid.UUID, int], str]:
    """Writes a group of frames read together (_add_frame); returns the
    pictures written in frames/."""
    held: dict[tuple[uuid.UUID, int], str] = {}
    for frame, picture in pictures:
        p = planned[frame]
        if p.objects:
            _add_frame(
                zf,
                prefix,
                doc,
                counts,
                split,
                f"{stem}_{frame:06d}",
                frame,
                picture,
                size,
                p,
                text_shapes,
                words.frame,
            )
        if p.in_frames:
            path = f"{words.frames}/{split}/{stem}/{frame:06d}.jpg"
            zf.writestr(zipfile.ZipInfo(f"{prefix}{path}"), picture, zipfile.ZIP_STORED)
            held[(dataset_id, frame)] = path
            counts[f"{split}_frames"] += 1
    return held


def _add_frame(
    zf: zipfile.ZipFile,
    prefix: str,
    doc: dict,
    counts: dict,
    split: str,
    name: str,
    frame: int,
    picture: bytes,
    size: tuple[int, int],
    planned: PlannedFrame,
    text_shapes: str,
    frame_key: str = "frame",
) -> None:
    """Writes one picture with shapes, its text label file and its COCO entries
    (its frame, or slice on CT, under ``frame_key``)."""
    width, height = size
    image_path = f"images/{split}/{name}.jpg"
    # The JPEG is stored as it is: compressing it again saves nothing.
    zf.writestr(zipfile.ZipInfo(f"{prefix}{image_path}"), picture, zipfile.ZIP_STORED)
    lines: list[str] = []
    image_id = len(doc["images"]) + 1
    doc["images"].append(
        {
            "id": image_id,
            "file_name": image_path,
            "width": width,
            "height": height,
            frame_key: frame,
        }
    )
    for cls, rings, words in planned.objects:
        lines.extend(text_label_lines(cls, rings, width, height, text_shapes))
        obj = coco_object(rings, width, height)
        if obj is not None:
            doc["annotations"].append(
                {
                    "id": len(doc["annotations"]) + 1,
                    "image_id": image_id,
                    "category_id": cls + 1,
                    **obj,
                    **({"text": words} if words else {}),
                }
            )
            counts["objects"] += 1
            counts["shape_words"] += bool(words)
    zf.writestr(f"{prefix}labels/{split}/{name}.txt", "\n".join(lines) + ("\n" if lines else ""))
    counts[f"{split}_images"] += 1
