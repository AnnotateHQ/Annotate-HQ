"""COCO annotation export: a thorough per-sample document and a per-dataset ZIP."""

import asyncio
import csv
import io
import json
import logging
import uuid
import zipfile
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, fields, replace
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from sqlalchemy import Text, cast, func, literal, select
from sqlalchemy.exc import InvalidRequestError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src.models.adjudication import Adjudication
from src.models.annotation import Annotation, AnnotationSource, AnnotationType
from src.models.dataset import Dataset
from src.models.label import Label
from src.models.sample import Sample, SampleType
from src.models.user import User
from src.models.workspace import Workspace
from src.services import media_words, sample_clips, scan_export
from src.services.annotation_space import coordinate_space
from src.services.export_formats import build_coco_annotation
from src.services.final_set_service import approval_blocker, built_rule
from src.services.raters import rater_ids
from src.services.scan_service import stored_direction
from src.services.statistics_export_service import spreadsheet_safe

if TYPE_CHECKING:
    from _typeshed import ReadableBuffer

logger = logging.getLogger(__name__)

BATCH_SIZE = 200

#: Annotations read from the database per query; the server can answer other
#: requests between queries (see annotations_of).
ROWS_PER_TURN = 2000


async def fetch_dataset_and_labels(
    db: AsyncSession, dataset_id: uuid.UUID
) -> tuple[Dataset, list[Label]]:
    """Fetch dataset + labels (small, always fits in memory).

    Public: the dataset export route uses it to check the dataset before the
    download starts. Raises ``ValueError`` when the dataset does not exist.
    """
    dataset = await db.get(Dataset, dataset_id)
    if not dataset:
        raise ValueError("Dataset not found")
    # Deterministic order so COCO category ids are stable + reproducible across
    # requests (the dataset ZIP and the editor download must produce identical files).
    label_stmt = (
        select(Label)
        .where(Label.workspace_id == dataset.workspace_id)
        .order_by(Label.sort_order, Label.id)
    )
    labels = list((await db.execute(label_stmt)).scalars().all())
    return dataset, labels


@dataclass(slots=True)
class ExportedAnnotation:
    """An annotation as the exports read it: its columns only."""

    id: uuid.UUID
    label_id: uuid.UUID
    frame_number: int
    annotation_type: AnnotationType
    geometry: dict
    track_id: uuid.UUID | None
    confidence: float | None
    source: AnnotationSource
    attributes: dict | None
    group_id: int | None
    instance_id: int | None
    created_by_id: uuid.UUID | None
    adjudicates_id: uuid.UUID | None
    is_final: bool
    created_at: datetime | None


_COLUMNS = [f.name for f in fields(ExportedAnnotation)]
_UUID_COLUMNS = ("id", "label_id", "track_id", "created_by_id", "adjudicates_id")
# Each annotation as the JSON of its columns, written by the database.
_ROW_AS_JSON = cast(
    func.json_build_object(
        *(part for name in _COLUMNS for part in (literal(name), getattr(Annotation, name)))
    ),
    Text,
)


def _parsed(texts: list[str]) -> list[ExportedAnnotation]:
    out: list[ExportedAnnotation] = []
    for text in texts:
        row = json.loads(text)
        for key in _UUID_COLUMNS:
            if row[key] is not None:
                row[key] = uuid.UUID(row[key])
        row["annotation_type"] = AnnotationType(row["annotation_type"])
        row["source"] = AnnotationSource(row["source"])
        if row["created_at"] is not None:
            row["created_at"] = datetime.fromisoformat(row["created_at"])
        out.append(ExportedAnnotation(**row))
    return out


async def annotations_of(db: AsyncSession, sample_id: uuid.UUID) -> list[ExportedAnnotation]:
    """A sample's annotations, for an export.

    They are read as JSON produced by the database, ROWS_PER_TURN at a time
    so other requests are answered in between, and turned into objects off
    the event loop. Loading a sample of 100,000 shapes as ORM objects would
    block the server for about ten seconds."""
    texts: list[str] = []
    result = await db.stream_scalars(
        select(_ROW_AS_JSON)
        .where(Annotation.sample_id == sample_id)
        .execution_options(yield_per=ROWS_PER_TURN)
    )
    try:
        async for part in result.partitions():
            texts.extend(part)
    finally:
        await result.close()
    return await asyncio.to_thread(_parsed, texts)


async def _iter_sample_batches(
    db: AsyncSession, dataset_id: uuid.UUID, vanished: list[str]
) -> AsyncIterator[list[Sample]]:
    """Yield the dataset's samples in batches of ``BATCH_SIZE``, assignments
    eagerly loaded (the annotations are read a sample at a time, annotations_of).

    The list of sample ids is taken once, at the start, and each batch is
    fetched by its ids. Paging by OFFSET would go wrong while others work:
    each page is a new query that sees what was committed since the last one,
    so a sample deleted mid-export would shift the rest and skip a sample at
    the page boundary, and a sample created mid-export would push one already
    written onto the next page, where it would be written again. A sample
    deleted in the meantime is added to ``vanished`` (to be named in
    EXPORT_ERRORS.txt); one created in the meantime is not exported.
    """
    listed = (
        await db.execute(
            select(Sample.id, Sample.name)
            .where(Sample.dataset_id == dataset_id)
            .order_by(Sample.id)
        )
    ).all()
    size = max(1, BATCH_SIZE)
    for start in range(0, len(listed), size):
        chunk = listed[start : start + size]
        stmt = (
            select(Sample)
            .where(Sample.id.in_([sid for sid, _ in chunk]), Sample.dataset_id == dataset_id)
            .options(selectinload(Sample.assignments))
            .order_by(Sample.id)
        )
        batch = list((await db.execute(stmt)).scalars().all())
        found = {s.id for s in batch}
        vanished.extend(
            f"{name} ({sid}): deleted while the export was being made"
            for sid, name in chunk
            if sid not in found
        )
        if batch:
            yield batch


async def count_annotations(
    db: AsyncSession, dataset_id: uuid.UUID, *, final_only: bool = False
) -> int:
    """Lightweight count query, used by the export route's empty-export guard."""
    stmt = (
        select(func.count(Annotation.id))
        .join(Sample, Annotation.sample_id == Sample.id)
        .where(Sample.dataset_id == dataset_id)
    )
    if final_only:
        stmt = stmt.where(Annotation.is_final.is_(True))
    return (await db.execute(stmt)).scalar_one()


async def has_built_final_set(db: AsyncSession, dataset_id: uuid.UUID) -> bool:
    """Whether any sample of the dataset has had its final set built, including
    one that came out empty (a majority of annotators who drew nothing).
    Used by the final-set export's guard: counting shapes alone would treat a
    dataset whose sets were all built, and empty, as having none."""
    stmt = (
        select(Sample.id)
        .where(Sample.dataset_id == dataset_id, Sample.final_built_at.is_not(None))
        .limit(1)
    )
    return (await db.execute(stmt)).first() is not None


def _group_key(a: ExportedAnnotation) -> tuple:
    return (a.created_by_id, bool(a.is_final), a.group_id)


def _file_group_ids(annotations: list[ExportedAnnotation]) -> dict[tuple, int]:
    """A group_id for each person's group, unique in the file.

    Each person numbers their own groups (and the final set its own), so one
    annotator's group 1 and another's group 1 are two objects; a file with
    several layers that kept both as 1 would read back as one object. In order
    of first appearance, a group keeps its number unless an earlier group
    already has it, so a file with one layer is numbered as stored."""
    out: dict[tuple, int] = {}
    taken: set[int] = set()
    numbers = [a.group_id for a in annotations if a.group_id is not None]
    spare = max(numbers, default=0) + 1
    for a in annotations:
        if a.group_id is None or (key := _group_key(a)) in out:
            continue
        if a.group_id in taken:
            out[key], spare = spare, spare + 1
        else:
            out[key] = a.group_id
        taken.add(out[key])
    return out


def _video_block(dataset: Dataset) -> dict:
    return {
        "status": dataset.video_status.value,
        "fps": dataset.fps,
        "source_fps": dataset.source_fps,
        "frame_count": dataset.frame_count,
        "duration_seconds": dataset.duration_seconds,
        "native_width": dataset.width,
        "native_height": dataset.height,
        "frame_numbers": _frame_numbers_note(dataset),
    }


def _scan_block(
    dataset: Dataset,
    placement: scan_export.FilePlacement | None,
    coord_w: int,
    coord_h: int,
) -> dict:
    """The block describing a CT scan in a COCO file: its slices, their
    spacing, and the grid the shapes are on. That is the scan file's own grid
    (``placement``), which its 3D mask also uses, or else the slices as the
    editor shows them."""
    meta = dataset.scan_meta or {}
    if placement is not None:
        grid = scan_export.mask_grid(meta)
        x, y, slices = placement.size
        return {
            "status": dataset.video_status.value,
            "coordinates": "file",
            "slice_count": slices,
            "native_width": x,
            "native_height": y,
            "pixel_spacing_mm": grid["spacing_mm"][:2],
            "slice_spacing_mm": grid["spacing_mm"][2],
            "modality": meta.get("modality"),
            "grid": grid,
            # For a program that puts the shapes back into the editor.
            "editor": {
                "width": coord_w,
                "height": coord_h,
                "slices": dataset.frame_count,
                "xy_from_file": placement.editor_from_file(),
                # editor frame = times * frame_number + plus (editor_slice - 1).
                "frame_from_file": {
                    "times": placement.times,
                    "plus": -placement.times * placement.plus,
                },
            },
            "frame_numbers": _frame_numbers_note(dataset, placement),
        }
    spacing = meta.get("spacing") or [None, None, None]  # x, y, z in mm
    return {
        "status": dataset.video_status.value,
        "coordinates": "editor",
        "slice_count": dataset.frame_count,
        "native_width": dataset.width,
        "native_height": dataset.height,
        # Pixel spacing across and down a slice, as it is shown (square pixels).
        "pixel_spacing_mm": spacing[:2],
        "slice_spacing_mm": spacing[2],
        "modality": meta.get("modality"),
        # The positions of the slices as shown, head first.
        **({"grid": _shown_grid(meta)} if _SHOWN_GRID_KEYS <= set(meta) else {}),
        "frame_numbers": _frame_numbers_note(dataset, None),
    }


_SHOWN_GRID_KEYS = {"shape", "spacing", "origin"}


def _shown_grid(meta: dict) -> dict:
    """The grid of a scan's slices as the editor shows them (head first)."""
    return {
        "size": [int(n) for n in meta["shape"]][::-1],
        "spacing_mm": [float(v) for v in meta["spacing"]],
        "origin_mm": [float(v) for v in meta["origin"]],
        "direction": stored_direction(meta),
    }


def _frames_held(
    sample: Sample, dataset: Dataset, placement: scan_export.FilePlacement | None = None
) -> dict:
    """Which frames a sample contains, by frame_number: its first and last,
    and for a sampled or reduced-rate sample, the frames themselves. Images
    list only the frames with annotations, so without this a reader could not
    tell an empty frame of the sample from one that was never part of the
    work. For a CT on its file's grid (``placement``), the numbers are the
    file's slices, and so are its clips (slice ranges)."""
    last = (dataset.frame_count or 0) - 1
    first = sample.start_frame or 0
    end = sample.end_frame if sample.end_frame is not None else last
    out: dict = {
        "type": sample.sample_type.value,
        "first_frame": first,
        "last_frame": min(end, last) if last >= 0 else end,
    }
    keyframes = sample.keyframes or {}
    held = keyframes.get("frames")
    if sample.sample_type in (SampleType.keyframes, SampleType.reduced_fps) and held:
        out["frames"] = [int(f) for f in held]
        if sample.sample_type == SampleType.reduced_fps and keyframes.get("stride"):
            out["stride"] = int(keyframes["stride"])
    w = media_words.words(dataset)
    if "stride" in out:
        only = f", only those in frames (1 {w.frame} in {out['stride']})"
    elif "frames" in out:
        only = ", only those in frames"
    elif sample.sample_type == SampleType.clips:
        only = ", only those in clips"
    else:
        only = ""
    slices = ", slice = frame_number + 1" if w is media_words.SCAN else ""
    if placement is not None:
        ends = sorted(placement.slice_of(out[k]) for k in ("first_frame", "last_frame"))
        out["first_frame"], out["last_frame"] = ends
        if "frames" in out:
            out["frames"] = sorted(placement.slice_of(f) for f in out["frames"])
        clips = sample_clips.described(sample).get("clips")
        if clips:
            out["clips"] = sorted(sorted(placement.slice_of(int(f)) for f in c) for c in clips)
        slices = ", the slice of the scan file from 0"
    out["frames_held"] = (
        f"The sample has the {w.frames} from first_frame to last_frame (as frame_number"
        f"{slices}){only}: a {w.frame} of it with no annotation was part of the work, "
        "any other was not."
    )
    return out


def _frame_numbers_note(
    dataset: Dataset, placement: scan_export.FilePlacement | None = None
) -> str:
    """A note in the export on how a frame number relates to the uploaded file.
    A reduced or variable frame rate changes the relation, so without the note
    frame N looked up by time (N / fps) in the original would find another
    picture. A CT scan's frames are its axial slices."""
    if media_words.words(dataset) is media_words.SCAN:
        if placement is not None:
            moved = (
                " The scan's slices were moved to even positions when it was read (see "
                "grid): the grid is that even one, not the one of the uploaded files."
                if scan_export.mask_grid(dataset.scan_meta or {})["moved_to_even_slices"]
                else ""
            )
            return (
                "frame_number is the slice of the scan file (its third axis, from 0), and "
                "x and y are voxels of that slice: the shapes are on the file's own grid "
                "(grid), as the 3D mask is. editor_slice is the slice as the editor shows "
                "and numbers it (from 1, the head first)." + moved
            )
        return (
            "frame_number counts the scan's axial slices from 0, in the order the editor "
            "shows them (slice = frame_number + 1, as the editor numbers them), head "
            "first: the scan file's slices are not axial, or its grid is not known, so "
            "the shapes are on the slices as shown (grid)."
        )
    note = (
        "frame_number counts the pictures of the video from 0, in the order they are "
        "shown, each once."
    )
    varied = "Variable frame rate" in (dataset.video_warning or "")
    reduced = bool(
        dataset.target_fps and dataset.source_fps and dataset.target_fps < dataset.source_fps
    )
    if varied and reduced:
        # The rate was reduced from the evened-out playback, not from the
        # file's own timestamps, so a frame looked up by time in the original
        # can be off by up to the length of its slowest section.
        note += (
            f" The video's frame rate varied (about {dataset.source_fps:g} fps on average) "
            f"and it was reduced to {dataset.fps:g} fps when uploaded, from its playback "
            "with the speed evened out: frames cannot be found in the original file by "
            "their time. Use the frames as exported."
        )
    elif reduced:
        note += (
            f" The video was reduced from {dataset.source_fps:g} to {dataset.fps:g} fps "
            f"when uploaded: frame N is the picture shown at N / {dataset.fps:g} seconds, "
            "and pictures in between were left out."
        )
    elif varied:
        note += (
            " The video's frame rate varied: fps is its average, so look a frame up by "
            "its number (the N-th picture), not by its time."
        )
    return note + (
        " native_width and native_height are the picture as shown, with square pixels; "
        "a file stored with non-square pixels has fewer pixels across."
    )


def _drawing_order(
    annotations: list[ExportedAnnotation],
) -> Callable[[ExportedAnnotation], tuple]:
    """A sort key putting annotations in the order they were drawn: by when
    each was created, with its id breaking ties.

    All the shapes of one final-set build have the same creation time, so a
    final-set shape counts as drawn when the last of its source shapes was,
    and ties are broken by that source shape's id. The order in which the
    annotators drew is then kept through the build, and every build of the
    same work gives the same order. (The final shape's own id is new at each
    build, so it cannot be used to break ties.)"""
    created = {a.id: a.created_at for a in annotations if a.created_at is not None}
    earliest = datetime.min.replace(tzinfo=UTC)

    def key(a: ExportedAnnotation) -> tuple:
        when, tie = a.created_at or earliest, str(a.id)
        built_from: tuple[str, ...] = ()
        sources = ((a.attributes or {}).get("final") or {}).get("from") if a.is_final else None
        if isinstance(sources, list):
            drawn = []
            for source in sources:
                try:
                    sid = uuid.UUID(str(source))
                except ValueError:
                    continue
                if (t := created.get(sid)) is not None:
                    drawn.append((t, str(sid)))
            if drawn:
                when, tie = max(drawn)
                built_from = tuple(sorted(s for _, s in drawn))
        return (when, tie, built_from, str(a.id))

    return key


def coco_categories(labels: list[Label]) -> tuple[dict[uuid.UUID, int], list[dict]]:
    """The COCO categories of a workspace's labels, each under the label's own
    number (Label.category_id). Numbering them by their place in the list
    would change every label's id from one export to the next whenever a
    label is added in front (Free text, on the first opening of Text mode),
    moved or deleted."""
    cat_id_map: dict[uuid.UUID, int] = {}
    categories: list[dict] = []
    for label in labels:
        cid = label.category_id
        cat_id_map[label.id] = cid
        categories.append(
            {
                "id": cid,
                "name": label.name,
                "supercategory": label.label_type.value,
                # Mark the workspace's free-text label, whatever it is called.
                **({"free_text": True} if label.free_text else {}),
            }
        )
    return cat_id_map, categories


async def _names_for(db: AsyncSession, user_ids: set[uuid.UUID]) -> dict[uuid.UUID, str]:
    if not user_ids:
        return {}
    rows = (await db.execute(select(User.id, User.full_name).where(User.id.in_(user_ids)))).all()
    return {uid: name for uid, name in rows}


def _sample_user_ids(sample: Sample, annotations: list[ExportedAnnotation]) -> set[uuid.UUID]:
    """Every user referenced by a sample: annotation creators + raters."""
    ids: set[uuid.UUID] = {a.created_by_id for a in annotations if a.created_by_id}
    ids |= {asg.user_id for asg in sample.assignments}
    if sample.assigned_to_id:
        ids.add(sample.assigned_to_id)
    if sample.reviewer_id:
        ids.add(sample.reviewer_id)
    return ids


async def _verdicts_for_samples(
    db: AsyncSession, sample_ids: list[uuid.UUID]
) -> dict[uuid.UUID, list[dict]]:
    """Recorded verdicts, keyed by the annotation each one judges.

    A list per annotation, not a single verdict: a sample can have several
    reviewers and each keeps their own standing decision, so collapsing them
    would silently drop all but one reviewer's opinion.

    Takes a batch of samples in one query because the ZIP writes many samples and
    a per-sample lookup would be a query apiece.
    """
    if not sample_ids:
        return {}
    rows = (
        await db.execute(
            # Read columns, not objects: a reviewed sample can have a verdict
            # per shape.
            select(
                Adjudication.annotation_id, Adjudication.verdict, Adjudication.note, User.full_name
            )
            .join(Annotation, Adjudication.annotation_id == Annotation.id)
            .outerjoin(User, Adjudication.reviewer_id == User.id)
            .where(Annotation.sample_id.in_(sample_ids))
            .order_by(Adjudication.created_at)
        )
    ).all()
    out: dict[uuid.UUID, list[dict]] = {}
    for annotation_id, verdict, note, reviewer_name in rows:
        entry: dict = {"verdict": verdict.value}
        if reviewer_name:
            entry["reviewer"] = reviewer_name
        if note:
            entry["note"] = note
        out.setdefault(annotation_id, []).append(entry)
    return out


def _adjudication_block(
    ann: ExportedAnnotation,
    coco_id_by_uuid: dict[uuid.UUID, int],
    corrected_by: dict[uuid.UUID, list[int]],
    verdicts: dict[uuid.UUID, list[dict]],
) -> dict | None:
    """This annotation's review standing, in COCO ids, or None if it has none.

    ``corrects`` is singular because an annotation corrects at most one original;
    ``corrected_by`` is a list because several reviewers may each have drawn their
    own version of the same annotation.
    """
    block: dict = {}
    if recorded := verdicts.get(ann.id):
        block["verdicts"] = recorded
    target = ann.adjudicates_id
    if target is not None and target in coco_id_by_uuid:
        block["corrects"] = coco_id_by_uuid[target]
    if mine := corrected_by.get(ann.id):
        block["corrected_by"] = mine
    return block or None


def _sample_raters(sample: Sample, names: dict[uuid.UUID, str]) -> tuple[list[str], list[str]]:
    """(annotator names, reviewer names) for a sample, de-duplicated and resolved."""
    ann_ids, rev_ids = rater_ids(sample)
    annotators = sorted({names[u] for u in ann_ids if u in names})
    reviewers = sorted({names[u] for u in rev_ids if u in names})
    return annotators, reviewers


def _scaled(a: ExportedAnnotation, sx: float, sy: float) -> ExportedAnnotation:
    """``a`` with each x multiplied by ``sx`` and each y by ``sy``, rounded
    to 3 decimals."""
    geo = a.geometry or {}
    points = geo.get("points") or []
    if not points:
        return a
    moved = [[round(p[0] * sx, 3), round(p[1] * sy, 3)] for p in points]
    return replace(a, geometry={**geo, "points": moved})


def build_sample_coco(
    sample: Sample,
    dataset: Dataset,
    categories: list[dict],
    cat_id_map: dict[uuid.UUID, int],
    names: dict[uuid.UUID, str],
    coord_w: int,
    coord_h: int,
    verdicts: dict[uuid.UUID, list[dict]] | None = None,
    content: str = "all",
    final_rule: str | None = None,
    final_current: bool | None = None,
    *,
    annotations: list[ExportedAnnotation],
    grid: str = "file",
    native: bool = False,
) -> dict:
    """Thorough COCO for one sample (``annotations``: its annotations, as
    annotations_of reads them). The single source of truth for both the
    dataset ZIP and the editor download, so both produce identical files.

    Includes (beyond standard COCO) the sample status, video metadata, the
    coordinate space, the sample's annotators + reviewers, and each annotation's
    creator/group/instance/source, so multi-annotator work is fully attributable.

    Reviewer decisions are included per annotation under ``adjudication``. Nothing
    is filtered on their account: a rejected annotation is still exported, marked
    as rejected, and a correction is exported beside the original it corrects
    rather than in place of it. Deciding what to do with a rejection is the
    consumer's call, and silently dropping data on export would make the file
    disagree with the platform it came from.

    ``content`` "final" exports only the sample's final set (what review
    settled on; nothing when it has not been built), and "all" exports every
    layer, with each annotation marked as in the final set or not.
    ``final_rule`` is the rule the final set is built by (majority,
    intersection or union); ``final_current`` is whether it was built from the
    annotators' current work (None when not built, or not requested).

    A CT sample's shapes are on the scan file's grid (``grid`` "file"), as
    its 3D mask is, where its slices are axial; else, or with ``grid``
    "editor", in the editor's coordinates (scan_export.file_placement).

    With ``native``, a video's shapes are in the pixels of the video at its
    own size (dataset width and height) rather than of the annotation space
    (coord_w by coord_h) they are stored in.
    """
    annotators, reviewers = _sample_raters(sample, names)
    final_built = sample.final_built_at is not None
    exported = [a for a in annotations if a.is_final] if content == "final" else annotations
    w = media_words.words(dataset)
    scan = w is media_words.SCAN
    own_size = (
        (dataset.width, dataset.height)
        if native and not scan and dataset.width and dataset.height and coord_w and coord_h
        else None
    )
    pic_w, pic_h = own_size or (coord_w, coord_h)
    if own_size:
        sx, sy = own_size[0] / coord_w, own_size[1] / coord_h
        exported = [_scaled(a, sx, sy) for a in exported]

    frames: dict[int, list[ExportedAnnotation]] = {}
    for a in exported:
        frames.setdefault(a.frame_number, []).append(a)
    drawn = _drawing_order(annotations)

    images: list[dict] = []
    annotations_out: list[dict] = []
    # A CT scan's frames are its slices: image names use slice numbers from 1
    # (frame_number is unchanged).
    # On the file's grid, slices, x and y are those of the uploaded scan. On
    # the editor's grid (head first) they can be mirrored relative to the
    # file.
    placement = (
        scan_export.file_placement(dataset.scan_meta, coord_w, coord_h)
        if scan and grid == "file" and dataset.scan_meta and dataset.scan_meta.get("shape")
        else None
    )

    # Number the annotations before building any of them: a correction has to
    # reference the COCO id of the original it corrects, which may be on a later
    # frame. The ordering is not affected, so the ids stay stable.
    numbered: list[tuple[int, int, ExportedAnnotation]] = []  # (img_id, ann_id, annotation)
    coco_id_by_uuid: dict[uuid.UUID, int] = {}
    ann_id = 1
    img_id = 1
    for frame_num in sorted(frames.keys()):
        images.append(
            {
                "id": img_id,
                "file_name": (
                    f"{sample.name}_slice_{frame_num + 1:03d}.jpg"
                    if scan
                    else f"{sample.name}_frame_{frame_num:06d}.jpg"
                ),
                "width": pic_w,
                "height": pic_h,
                "frame_number": frame_num,
            }
        )
        # In the order drawn, the last drawn last (a 3D mask paints them in
        # this order, so where two overlap the one drawn last wins), the same
        # in every export.
        for a in sorted(frames[frame_num], key=drawn):
            numbered.append((img_id, ann_id, a))
            coco_id_by_uuid[a.id] = ann_id
            ann_id += 1
        img_id += 1

    # The reverse of adjudicates_id, so an original can name what corrects it.
    corrected_by: dict[uuid.UUID, list[int]] = {}
    for _, cid, a in numbered:
        if a.adjudicates_id is not None:
            corrected_by.setdefault(a.adjudicates_id, []).append(cid)

    group_ids = _file_group_ids([a for _, _, a in numbered])
    for image_id, annotation_id, a in numbered:
        out = build_coco_annotation(
            a,
            cat_id_map,
            annotation_id,
            image_id,
            creator_name=(names.get(a.created_by_id) if a.created_by_id is not None else None),
            adjudication=_adjudication_block(a, coco_id_by_uuid, corrected_by, verdicts or {}),
        )
        if a.group_id is not None:
            out["group_id"] = group_ids[_group_key(a)]
        out["final"] = bool(a.is_final)
        annotations_out.append(out)

    if placement is not None:
        coordinates = {
            "width": placement.size[0],
            "height": placement.size[1],
            "note": (
                "Coordinates (and each image's width/height) are voxels of the scan "
                "file's slices: x along the file's first axis, y along its second, the "
                "voxel (i, j) spanning i to i+1 and j to j+1."
            ),
        }
    elif own_size:
        coordinates = {
            "width": pic_w,
            "height": pic_h,
            "note": (
                "Coordinates (and each image's width/height) are pixels of the "
                "video at its original resolution (native_width by native_height)."
            ),
        }
    else:
        coordinates = {
            "width": coord_w,
            "height": coord_h,
            "note": (
                "Coordinates (and each image's width/height) are pixels in the "
                "annotation rendition. Multiply by native_width / width to map "
                f"onto the native {'slices' if scan else 'video'}."
            ),
        }
    joined = sample_clips.clips_from(dataset.made_from)
    coco = {
        "info": {
            "description": f"Annotate HQ annotations: {dataset.name} / {sample.name}",
            # 2: a CT sample's shapes on the scan file's grid (scan.coordinates).
            "schema": "annotatehq-coco-2" if placement is not None else "annotatehq-coco-1",
            # What the dataset has: "video" (described by the "video" block
            # below), or "ct" (by the "scan" block, its frames being its slices).
            "media": "ct" if scan else "video",
            "date_created": datetime.now(UTC).isoformat(),
            "dataset": {"id": str(dataset.id), "name": dataset.name},
            **({"clips_from": joined} if joined else {}),
            "sample": {
                "id": str(sample.id),
                "name": sample.name,
                "status": sample.status.value,
                **sample_clips.described(sample),
                **_frames_held(sample, dataset, placement),
            },
            # A scan has slices, not a frame rate or a length in seconds, so it
            # gets a "scan" block instead of a "video" block.
            **(
                {"scan": _scan_block(dataset, placement, coord_w, coord_h)}
                if scan
                else {"video": _video_block(dataset)}
            ),
            ("slice_marks" if scan else "event_tags"): (
                f"{'A slice mark' if scan else 'An event tag'} (annotation_type 'tag') is "
                f"listed on the image of its own {w.frame}; one that covers several "
                f"{w.frames} also has frame_start and frame_end, inclusive."
                + (
                    f" This sample has sampled {w.frames} (info.sample.frames): a tag on one "
                    f"stands for the {w.video} up to the next sampled {w.frame}."
                    if (sample.keyframes or {}).get("frames")
                    else ""
                )
            ),
            "text_annotations": (
                f"Text written on a {w.frame} (annotation_type 'text') is listed the same "
                "way, its label as the category and any words in `text`: a label "
                "noted on its own has none. A shape may have words in `text` too, "
                'such as "left hand".'
            ),
            "coordinate_space": coordinates,
            "annotators": annotators,
            "reviewers": reviewers,
            "content": content,
            "final_set": {
                "built": final_built,
                "built_at": sample.final_built_at.isoformat() if sample.final_built_at else None,
                "rule": final_rule,
                # "built" alone cannot tell whether the annotators changed
                # their work after the build; this can.
                "up_to_date": final_current if final_built else None,
                "note": (
                    "The final set is built from the annotators' work by the rule "
                    "above; annotations in it say final: true."
                ),
            },
        },
        "images": images,
        "annotations": annotations_out,
        "categories": categories,
    }
    if placement is not None:
        scan_export.place_on_file_grid(coco, placement)
    return coco


# A sample name can be up to 300 characters; Windows refuses to extract an
# entry whose path is longer than 260 (PowerShell aborts the whole archive).
_ENTRY_NAME_CHARS = 120


def _zip_entry_name(base: str, used: set[str], fallback: str = "sample") -> str:
    """A filename-safe, collision-free ``<sample>.json`` for the ZIP: short
    enough to extract anywhere, and named after ``fallback`` (the sample's
    id) when nothing of the name is left (for example, a name made only of
    emoji)."""
    safe = "".join(c if (c.isalnum() or c in " ._-") else "_" for c in (base or "")).strip()
    safe = safe[:_ENTRY_NAME_CHARS].strip()
    if not any(c.isalnum() for c in safe):
        safe = fallback
    name = f"{safe}.json"
    i = 2
    # Compared without case: "Case Test.json" and "case test.json" are the
    # same file once extracted on Windows or a Mac, and the second would
    # overwrite the first (or stop the extraction) without warning.
    while name.casefold() in used:
        name = f"{safe}_{i}.json"
        i += 1
    used.add(name.casefold())
    return name


async def _workspace_rule(db: AsyncSession, dataset: Dataset) -> str:
    ws = await db.get(Workspace, dataset.workspace_id)
    return ws.overlap_rule if ws is not None else "majority"


_FINAL_STATUS_README = """final_set_status.csv
One row per sample: its status, whether its final set has been built (and
when), the rule it is built by, and whether it is up to date (built from the
annotators' work as it is now; "no" means they changed their work since, and
the set should be built again). A sample whose final set was not built has
an empty file here. The table is UTF-8 with a byte-order mark, so Excel shows
accented names correctly.
"""


class _ZipDrain(io.RawIOBase):
    """The file a streamed ZIP is written into. Write-only and not seekable,
    so zipfile gives each entry a data descriptor instead of going back to
    its header; ``take`` empties it after each entry."""

    def __init__(self) -> None:
        super().__init__()
        self._parts: list[bytes] = []
        self._written = 0

    def writable(self) -> bool:
        return True

    def write(self, data: "ReadableBuffer") -> int:
        chunk = bytes(data)
        self._parts.append(chunk)
        self._written += len(chunk)
        return len(chunk)

    def tell(self) -> int:
        return self._written

    def take(self) -> bytes:
        out = b"".join(self._parts)
        self._parts.clear()
        return out


_ERRORS_README = """EXPORT_ERRORS.txt
These samples are not in this archive; the rest are complete. A sample
marked "deleted while the export was being made" was deleted by someone
during the export. Any other could not be exported: quote the request id to
the platform's administrators.
"""


async def stream_export_dataset_coco(
    db: AsyncSession, dataset_id: uuid.UUID, content: str = "all", native: bool = False
) -> AsyncIterator[bytes]:
    """Stream a ZIP with one thorough COCO file per sample (named by sample).
    Each sample's entry is sent as soon as it is written, so only one
    sample's file at a time is in memory, never the whole archive. ``db``
    keeps its objects on commit (expire_on_commit off), since each read
    ends before an entry is sent."""
    dataset, labels = await fetch_dataset_and_labels(db, dataset_id)
    workspace_rule = await _workspace_rule(db, dataset)
    if not dataset.width or not dataset.height:
        w = media_words.words(dataset)
        raise ValueError(
            f"{w.Video} dimensions not available yet. Wait for {w.video} processing to complete."
        )
    coord_w, coord_h = coordinate_space(dataset)
    cat_id_map, categories = coco_categories(labels)

    drain = _ZipDrain()
    used: set[str] = set()
    # For the final set: which samples' sets are built, when, and by which rule.
    status_rows = [
        ["sample", "sample_id", "status", "final_set_built", "built_at", "rule", "up_to_date"]
    ]
    failed: list[str] = []
    vanished: list[str] = []
    with zipfile.ZipFile(drain, "w", zipfile.ZIP_DEFLATED) as zf:
        async for batch in _iter_sample_batches(db, dataset_id, vanished):
            verdicts = await _verdicts_for_samples(db, [s.id for s in batch])
            for s in batch:
                rows = await annotations_of(db, s.id)
                names = await _names_for(db, _sample_user_ids(s, rows))
                built = s.final_built_at is not None
                try:
                    # Inside the try: checking whether the set is current
                    # reads the sample again, which fails if it was deleted in
                    # the meantime. Outside a try, that would end the whole
                    # archive (a 200 response with no bytes, which looks like
                    # a success).
                    current = not await approval_blocker(db, s) if built else None
                except InvalidRequestError:
                    vanished.append(f"{s.name} ({s.id}): deleted while the export was being made")
                    continue
                try:
                    # Built off the event loop, as are the JSON and the
                    # compression below, so a large sample does not block
                    # every other request to the server.
                    coco = await asyncio.to_thread(
                        build_sample_coco,
                        s,
                        dataset,
                        categories,
                        cat_id_map,
                        names,
                        coord_w,
                        coord_h,
                        verdicts,
                        content=content,
                        final_rule=built_rule(s) or s.overlap_rule or workspace_rule,
                        final_current=current,
                        annotations=rows,
                        native=native,
                    )
                    entry = await asyncio.to_thread(coco_json_bytes, coco)
                except Exception:
                    # The response has already started, so an error here
                    # would leave an empty file that looks like a success.
                    # Leave out the sample with bad data and name it instead.
                    logger.exception("Export of sample %s failed", s.id)
                    failed.append(f"{s.name} ({s.id})")
                    continue
                await asyncio.to_thread(
                    zf.writestr, _zip_entry_name(s.name, used, f"sample_{s.id}"), entry
                )
                del coco, entry
                # The read ends before the bytes go out: a slow download must
                # not keep a transaction open on the database meanwhile.
                await db.commit()
                yield drain.take()
                status_rows.append(
                    [
                        s.name,
                        str(s.id),
                        s.status.value,
                        "yes" if built else "no",
                        s.final_built_at.isoformat() if s.final_built_at else "",
                        built_rule(s) or s.overlap_rule or workspace_rule,
                        "" if current is None else ("yes" if current else "no"),
                    ]
                )
        if content == "final":
            out = io.StringIO()
            # Sample names are user input: a spreadsheet would run one written
            # as a formula (the statistics export neutralizes them too).
            csv.writer(out).writerows([spreadsheet_safe(c) for c in row] for row in status_rows)
            # With a byte-order mark: Excel on Windows reads a CSV without one
            # in the local code page, which garbles accented names.
            zf.writestr("final_set_status.csv", out.getvalue().encode("utf-8-sig"))
            zf.writestr("README.txt", _FINAL_STATUS_README)
        if failed or vanished:
            zf.writestr(
                "EXPORT_ERRORS.txt",
                _ERRORS_README + "\n" + "\n".join(failed + vanished) + "\n",
            )
    # The last entries and the archive's closing directory.
    if rest := drain.take():
        yield rest


#: Annotations written out to JSON per step (coco_json_bytes).
_ANNOTATIONS_PER_WRITE = 2000


def coco_json_bytes(coco: dict) -> bytes:
    """A sample's COCO as JSON (compact, UTF-8, as a JSONResponse writes it),
    with its annotations written a few thousand at a time. Encoding 100,000
    annotations in one call would keep the interpreter busy for half a
    second, during which no other request is answered."""

    def dumps(value: object) -> str:
        return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))

    annotations = coco.get("annotations") or []
    head = dumps({k: v for k, v in coco.items() if k != "annotations"})
    parts = [
        dumps(annotations[i : i + _ANNOTATIONS_PER_WRITE])[1:-1]
        for i in range(0, len(annotations), _ANNOTATIONS_PER_WRITE)
    ]
    rest = f'"annotations":[{",".join(parts)}]}}'
    return (head[:-1] + ("," if len(head) > 2 else "") + rest).encode("utf-8")


async def build_sample_coco_dict(
    db: AsyncSession,
    sample_id: uuid.UUID,
    content: str = "all",
    grid: str = "file",
    native: bool = False,
) -> dict:
    """Single-sample COCO for the editor download, in the same format as a ZIP
    entry. With ``grid`` "editor", a CT sample's shapes are in the editor's
    coordinates (what the 3D mask is built from), not on the scan file's
    grid. With ``native``, a video's shapes are at the video's own size."""
    sample = (
        await db.execute(
            select(Sample).where(Sample.id == sample_id).options(selectinload(Sample.assignments))
        )
    ).scalar_one_or_none()
    if sample is None:
        raise ValueError("Sample not found")
    dataset, labels = await fetch_dataset_and_labels(db, sample.dataset_id)
    if not dataset.width or not dataset.height:
        w = media_words.words(dataset)
        raise ValueError(
            f"{w.Video} dimensions not available yet. Wait for {w.video} processing to complete."
        )
    coord_w, coord_h = coordinate_space(dataset)
    cat_id_map, categories = coco_categories(labels)
    rows = await annotations_of(db, sample_id)
    names = await _names_for(db, _sample_user_ids(sample, rows))
    verdicts = await _verdicts_for_samples(db, [sample_id])
    current = not await approval_blocker(db, sample) if sample.final_built_at is not None else None
    rule = built_rule(sample) or sample.overlap_rule or await _workspace_rule(db, dataset)
    # Built off the event loop (as for the ZIP): a sample of 100,000 shapes
    # can take seconds to build, and would block every other request.
    return await asyncio.to_thread(
        build_sample_coco,
        sample,
        dataset,
        categories,
        cat_id_map,
        names,
        coord_w,
        coord_h,
        verdicts,
        content=content,
        final_rule=rule,
        final_current=current,
        annotations=rows,
        grid=grid,
        native=native,
    )
