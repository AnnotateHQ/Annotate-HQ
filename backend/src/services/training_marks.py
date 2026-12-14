"""Events and text for a training export: in each sample, the event tags (slice
marks on a CT scan) and the text written, from the layer the export asks for,
chosen per sample as for shapes (training_service):

- ``final``: the sample's final set;
- ``rule`` (only as the layer ``auto`` picks): the frames of each label that
  the sample's rule keeps of its annotators' tags (as its final set counts
  them), as its final set would have them (consensus.plan_tags), and every
  distinct text they wrote, which a final set takes whatever its rule, since
  text cannot be decided by a vote;
- ``all``: every annotator's own, a reviewer's correction standing in for what
  it corrects, and what a reviewer rejected left out;
- ``mine``: the caller's own;
- ``person``: one person's own (for Create clips on the workspace page; an
  export does not offer it);
- ``auto``, the default: the final set where the sample has one, else the
  final set its rule would build, else the caller's own.

A sample with events gives every one of its own frames, at its own rate (a
sample at 1 fps of a 30 fps video gives one frame in 30; a sample of clips,
the frames in its clips): a frame that no event covers tells a model as much
as one that an event does. A text gives the sample's frames it is written on.
Exports are made from the workspace page, where a manager can use any layer,
so nobody's work is hidden here (training_service's blind rule).
"""

import uuid
from bisect import bisect_right
from collections import defaultdict
from dataclasses import dataclass, field

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src.models.adjudication import Adjudication, AdjudicationVerdict
from src.models.annotation import Annotation, AnnotationType
from src.models.dataset import Dataset
from src.models.label import Label, LabelType
from src.models.sample import Sample, SampleType
from src.models.user import User
from src.services import (
    agreement_service,
    consensus,
    detection_service,
    final_set_service,
    media_words,
    sample_clips,
    training_service,
)

#: The layers marks can come from (training_service.SOURCES without one person's).
SOURCES = ("auto", "final", "all", "mine")
_KINDS = (AnnotationType.tag, AnnotationType.text)


@dataclass(frozen=True)
class Mark:
    """An event on frames first..last (inclusive), or a text there with its
    words (None: the label noted on its own)."""

    label_id: uuid.UUID
    first: int
    last: int
    words: str | None = None


@dataclass
class SampleMarks:
    sample_id: uuid.UUID
    sample_name: str
    dataset_id: uuid.UUID
    dataset_name: str
    # The layer used: final | rule | all | mine | person.
    source: str
    # How many annotators the rule combined (else None).
    layers: int | None = None
    # The rule a "rule" layer was combined by: majority | intersection | union.
    rule: str | None = None
    events: list[Mark] = field(default_factory=list)
    texts: list[Mark] = field(default_factory=list)
    # The frames it gives: all of the sample's own frames when it has events,
    # else those its texts are written on. As runs of evenly spaced frames,
    # ascending and apart, since a long video has millions of frames.
    runs: list[range] = field(default_factory=list)
    note: str | None = None
    # For a video joined from clips, the videos its clips come from.
    clips_from: list[dict[str, str]] = field(default_factory=list)


def as_runs(frames: list[int]) -> list[range]:
    """Frames (ascending, each once) as runs of evenly spaced frames."""
    runs: list[range] = []
    i = 0
    while i < len(frames):
        j = i + 1
        if j < len(frames):
            step = frames[j] - frames[i]
            while j + 1 < len(frames) and frames[j + 1] - frames[j] == step:
                j += 1
        else:
            step, j = 1, i
        runs.append(range(frames[i], frames[j] + 1, step))
        i = j + 1
    return runs


def in_runs(runs: list[range], frame: int) -> bool:
    at = bisect_right(runs, frame, key=lambda r: r.start)
    return at > 0 and frame in runs[at - 1]


def runs_size(runs: list[range]) -> int:
    return sum(len(r) for r in runs)


def sample_runs(sample: Sample, frame_count: int | None, first: int, last: int) -> list[range]:
    """The sample's own frames from first to last (inclusive), within the
    video: all of them, those in its clips, or its listed frames (a sample at
    a lower frame rate, or of chosen frames)."""
    lo = max(first, sample.start_frame or 0, 0)
    end = sample.end_frame
    if frame_count:
        end = frame_count - 1 if end is None else min(end, frame_count - 1)
    if end is None:
        return []
    hi = min(last, end)
    if lo > hi:
        return []
    if sample.sample_type in (SampleType.keyframes, SampleType.reduced_fps):
        return as_runs(detection_service.frames_of(sample, lo, hi, 1))
    clips = sample_clips.clips_of(sample)
    if clips is None:
        return [range(lo, hi + 1)]
    runs: list[range] = []
    for a, b in sorted(clips):
        a, b = max(a, lo), min(b, hi)
        if a > b:
            continue
        if runs and a <= runs[-1].stop:
            runs[-1] = range(runs[-1].start, max(runs[-1].stop, b + 1))
        else:
            runs.append(range(a, b + 1))
    return runs


def _text_runs(sample: Sample, frame_count: int | None, texts: list[Mark]) -> list[range]:
    """The sample's frames its texts are written on, each once."""
    spans: list[list[int]] = []
    for t in sorted(texts, key=lambda t: (t.first, t.last)):
        if spans and t.first <= spans[-1][1] + 1:
            spans[-1][1] = max(spans[-1][1], t.last)
        else:
            spans.append([t.first, t.last])
    return [r for a, b in spans for r in sample_runs(sample, frame_count, a, b)]


def _words(a: Annotation) -> str | None:
    geo = a.geometry if isinstance(a.geometry, dict) else {}
    words = geo.get("text")
    return words if isinstance(words, str) and words else None


def _mark(a: Annotation, lo: int, hi: int | None) -> Mark | None:
    """An event's or a text's frames, kept within the sample's (lo..hi), with
    a text's words."""
    span = agreement_service._tag_span(a, lo, hi)
    if span is None:
        return None
    words = _words(a) if a.annotation_type == AnnotationType.text else None
    return Mark(a.label_id, span[0], span[1], words)


def _distinct(texts: list[Mark]) -> list[Mark]:
    """Each text once, in order: the same words under the same label on the
    same frames, written by several annotators, are one text."""
    seen: dict[Mark, None] = {}
    for t in texts:
        seen.setdefault(t, None)
    return list(seen)


async def marks(
    db: AsyncSession,
    workspace_id: uuid.UUID,
    label_ids: list[uuid.UUID],
    source: str,
    user: User,
    *,
    sample_ids: set[uuid.UUID] | None = None,
    person_id: uuid.UUID | None = None,
    label_types: tuple[LabelType, ...] = (LabelType.event, LabelType.text),
) -> list[SampleMarks]:
    """The events and texts of the labels (those of ``label_types``, of this
    workspace) in each sample, from the layer ``source`` picks (``person``:
    the layer of ``person_id``). Samples that give nothing are
    left out, unless their layer might have given something: then they are
    listed with a note saying why it did not."""
    if source not in SOURCES and not (source == "person" and person_id is not None):
        raise ValueError(f"Unknown source {source!r}")
    labels = {
        lab.id: lab
        for lab in (
            await db.execute(
                select(Label).where(
                    Label.id.in_(label_ids),
                    Label.workspace_id == workspace_id,
                    Label.label_type.in_(label_types),
                )
            )
        ).scalars()
    }
    if not labels:
        return []
    q = (
        select(Sample, Dataset)
        .join(Dataset, Dataset.id == Sample.dataset_id)
        .where(Dataset.workspace_id == workspace_id)
        .order_by(Dataset.name, Dataset.id, Sample.name, Sample.id)
        .options(selectinload(Sample.assignments))
    )
    if sample_ids is not None:
        q = q.where(Sample.id.in_(sample_ids))
    pairs: list[tuple[Sample, Dataset]] = [(s, d) for s, d in (await db.execute(q)).all()]
    if not pairs:
        return []
    rows = (
        (
            await db.execute(
                select(Annotation)
                .where(
                    Annotation.sample_id.in_([s.id for s, _ in pairs]),
                    Annotation.label_id.in_(list(labels)),
                    Annotation.annotation_type.in_(_KINDS),
                )
                .order_by(Annotation.frame_number, Annotation.created_at, Annotation.id)
            )
        )
        .scalars()
        .all()
    )
    by_sample: dict[uuid.UUID, list[Annotation]] = defaultdict(list)
    for a in rows:
        by_sample[a.sample_id].append(a)
    pairs = [(s, d) for s, d in pairs if by_sample.get(s.id)]
    if not pairs:
        return []
    ids = [s.id for s, _ in pairs]
    # As for shapes: a sample with a final set of any label uses it in "auto".
    with_final = set(
        (
            await db.execute(
                select(Annotation.sample_id)
                .where(Annotation.sample_id.in_(ids), Annotation.is_final.is_(True))
                .distinct()
            )
        ).scalars()
    )
    corrected = {
        aid
        for aid in (
            await db.execute(
                select(Annotation.adjudicates_id).where(
                    Annotation.sample_id.in_(ids), Annotation.adjudicates_id.is_not(None)
                )
            )
        ).scalars()
        if aid is not None
    }
    rejected = set(
        (
            await db.execute(
                select(Adjudication.annotation_id)
                .join(Annotation, Annotation.id == Adjudication.annotation_id)
                .where(
                    Annotation.sample_id.in_(ids),
                    Adjudication.verdict == AdjudicationVerdict.rejected,
                )
            )
        ).scalars()
    )
    raters_of = (
        await training_service._raters_by_sample(db, [s for s, _ in pairs])
        if source == "auto"
        else {}
    )
    ws_rule = await final_set_service.rule_of_workspace(db, workspace_id)

    out: list[SampleMarks] = []
    for sample, ds in pairs:
        here = by_sample[sample.id]
        w = media_words.words(ds)
        has_final = sample.final_built_at is not None or sample.id in with_final
        chosen, raters, note = source, [], None
        # The rule its final set is built by (final_set_service.effective_rule).
        rule = sample.overlap_rule or ws_rule
        if source == "auto" and has_final:
            chosen = "final"
        elif source == "auto":
            raters = raters_of.get(sample.id, [])
            chosen = "rule" if raters and raters != [user.id] else "mine"
        if chosen == "final" and has_final and await final_set_service.approval_blocker(db, sample):
            note = "Its final set was built before later changes to the annotators' work."
        lo = sample.start_frame or 0
        hi = sample.end_frame
        if hi is None and ds.frame_count:
            hi = ds.frame_count - 1
        if hi is not None and ds.frame_count:
            hi = min(hi, ds.frame_count - 1)

        events: list[Mark] = []
        texts: list[Mark] = []
        might = False
        taken: list[Annotation] = []
        if chosen == "final":
            taken = [a for a in here if a.is_final]
            might = has_final
        elif chosen == "rule":
            might = bool(raters)
            work = [
                a
                for a in here
                if not a.is_final and a.adjudicates_id is None and a.created_by_id in raters
            ]
            index = {uid: i for i, uid in enumerate(raters)}
            tags: list[consensus.Tag] = []
            for a in work:
                if (m := _mark(a, lo, hi)) is None or a.created_by_id is None:
                    continue
                if a.annotation_type == AnnotationType.text:
                    texts.append(m)
                else:
                    rater = index[a.created_by_id]
                    tags.append(consensus.Tag(str(a.id), rater, str(a.label_id), m.first, m.last))
            for ft in consensus.plan_tags(tags, len(raters), rule):
                events.append(Mark(uuid.UUID(ft.label), ft.first, ft.last))
        elif chosen == "mine":
            taken = [
                a
                for a in here
                if not a.is_final and a.adjudicates_id is None and a.created_by_id == user.id
            ]
            might = source == "auto"
        elif chosen == "person":
            taken = [
                a
                for a in here
                if not a.is_final and a.adjudicates_id is None and a.created_by_id == person_id
            ]
        else:  # all
            taken = [
                a for a in here if not a.is_final and a.id not in corrected and a.id not in rejected
            ]
            might = any(not a.is_final for a in here)
        for a in taken:
            if (m := _mark(a, lo, hi)) is None:
                continue
            (texts if a.annotation_type == AnnotationType.text else events).append(m)
        events.sort(key=lambda m: (m.first, m.last, str(m.label_id)))
        texts = _distinct(sorted(texts, key=lambda m: (m.first, m.last, str(m.label_id))))
        sm = SampleMarks(
            sample.id,
            sample.name,
            ds.id,
            ds.name,
            chosen,
            layers=len(raters) if chosen == "rule" and raters else None,
            rule=rule if chosen == "rule" else None,
            events=events,
            texts=texts,
            note=note,
            clips_from=sample_clips.joined_from(ds.made_from),
        )
        if events:
            sm.runs = sample_runs(sample, ds.frame_count, lo, hi if hi is not None else lo)
        else:
            sm.runs = _text_runs(sample, ds.frame_count, texts)
        if might and not events and not texts and not sm.note:
            kinds = f"{'Slice marks' if w is media_words.SCAN else 'Events'} or texts"
            sm.note = {
                "final": f"{kinds}: none in its final set.",
                "rule": f"{kinds}: {training_service._keeps(rule, len(raters))} keeps none.",
                "mine": f"{kinds}: none made by you.",
            }.get(chosen, f"{kinds}: all rejected or corrected.")
        if events or texts or (might and sm.note):
            out.append(sm)
    return out
