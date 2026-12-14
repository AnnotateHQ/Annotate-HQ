"""Clips of one event in every video of a workspace.

Create clips on the workspace page makes one sample of clips in each video
where the event is tagged. As a fine-tune does for shapes, each sample gives
the tags of one layer (training_marks: its final set, the final set its rule
would build, every annotator's, the caller's own or one person's), and only
the samples chosen are used. The clips of a video are the stretches covered
by those tags of the event, on its chosen samples, joined together.

On a sample of sampled frames (such as one at 1 fps), a sampled frame stands
for the video up to the next one, as in the editor
(frontend/src/stores/editor/annotationStore.ts, sampledTagStretches).
"""

import uuid
from collections import Counter, defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.annotation import Annotation, AnnotationType
from src.models.dataset import Dataset
from src.models.label import Label, LabelType
from src.models.sample import Sample, SampleType
from src.models.user import User
from src.services import (
    clip_rules,
    media_words,
    sample_clips,
    sample_service,
    training_marks,
    training_service,
)
from src.services.sample_clips import Clip

#: Larger than any frame number, so joining spans clips nothing.
_NO_LIMIT = 2**31 - 1


def joined(spans: Iterable[Sequence[int]]) -> list[Clip]:
    """Spans in order, with spans that overlap or touch joined into one."""
    return sample_clips.merged_clips(spans, 0, _NO_LIMIT)


def sampled_stretches(
    spans: Sequence[Clip],
    frames: Sequence[int],
    end: int | None,
    clips: Sequence[Sequence[int]] | None = None,
) -> list[Clip]:
    """The video stretches that tags on a sample of sampled frames stand for.

    Tags on neighbouring sampled frames make one stretch, which ends just
    before the next sampled frame, or at ``end`` after the last one. A tag on
    no sampled frame, such as one imported, keeps its own frames. On a sample
    of clips at a reduced rate, a stretch ends with its clip.
    """
    if clips:
        return joined(
            part
            for a, b in sampled_stretches(spans, frames, end)
            for part in sample_clips.within_clips(a, b, clips)
        )
    tagged = joined(spans)
    ordered = sorted(frames)
    out: list[Clip] = []
    holding: set[int] = set()
    at = 0
    start: int | None = None
    for f in ordered:
        while at < len(tagged) and tagged[at][1] < f:
            at += 1
        in_tag = at < len(tagged) and tagged[at][0] <= f
        if in_tag:
            holding.add(at)
        if in_tag and start is None:
            start = f
        elif not in_tag and start is not None:
            out.append((start, f - 1))
            start = None
    if start is not None:
        last = end if end is not None else ordered[-1]
        out.append((start, max(start, last)))
    return joined(out + [t for i, t in enumerate(tagged) if i not in holding])


def tag_span(frame: int, geometry: object) -> Clip:
    """The frames a tag covers: the span stored with it (geometry frame_start
    to frame_end), or else its own frame. As the editor reads it (tagSpan)."""
    geo = geometry if isinstance(geometry, dict) else {}
    first, last = geo.get("frame_start"), geo.get("frame_end")
    if isinstance(first, int) and isinstance(last, int):
        return (min(first, last), max(first, last))
    return (frame, frame)


@dataclass
class VideoClips:
    dataset_id: uuid.UUID
    dataset_name: str
    clips: list[Clip]
    #: The samples of the video the clips come from, whose annotations inside
    #: them a sample of the clips starts with.
    sample_ids: tuple[uuid.UUID, ...] = ()
    #: The clips each of those samples has, before they are joined.
    own_clips: tuple[tuple[uuid.UUID, tuple[Clip, ...]], ...] = ()

    def samples_in(self, first: int, last: int) -> list[uuid.UUID]:
        """The samples whose clips have frames in ``first`` to ``last``."""
        return [
            sample_id
            for sample_id, clips in self.own_clips
            if any(a <= last and b >= first for a, b in clips)
        ]

    @property
    def frames(self) -> int:
        return sum(b - a + 1 for a, b in self.clips)

    @property
    def too_many(self) -> bool:
        return len(self.clips) > sample_clips.MAX_CLIPS


@dataclass
class SampleClips:
    """An event's clips in one sample: the stretches its tags in the chosen
    layer stand for."""

    sample_id: uuid.UUID
    sample_name: str
    dataset_id: uuid.UUID
    dataset_name: str
    #: Frames of the video, to join the clips of its samples within it.
    frame_count: int
    clips: list[Clip]
    #: The layer used: final | rule | all | mine | person (training_marks).
    layer: str
    #: How many annotators the rule combined, and by which rule (a "rule" layer).
    layers: int | None = None
    rule: str | None = None
    note: str | None = None
    #: The rate it was annotated at, as the list shows it (clip_rules.rate_shown).
    rate: str = "every frame"
    #: On sampled frames (a reduced rate, or a share of the frames).
    sampled: bool = False
    #: Why a sample with tags of the event has no clips in this layer.
    no_clips: str | None = None

    @property
    def frames(self) -> int:
        return sum(b - a + 1 for a, b in self.clips)


@dataclass
class Tagger:
    """Someone who tagged an event, with how many of their own tags it has."""

    id: uuid.UUID
    name: str
    tags: int


@dataclass
class EventClips:
    label_id: uuid.UUID
    name: str
    #: The samples with tags of the event: those whose layer gives clips of
    #: it, and those it gives none (``no_clips``). None for one person's layer
    #: while nobody is chosen.
    samples: list[SampleClips] = field(default_factory=list)
    #: Everyone who tagged it, for choosing one person's layer.
    people: list[Tagger] = field(default_factory=list)

    @property
    def videos(self) -> list[VideoClips]:
        """The clips of each video: those of its samples, joined. Videos in
        dataset name order."""
        by_video: dict[uuid.UUID, list[SampleClips]] = defaultdict(list)
        for s in self.samples:
            if s.clips:
                by_video[s.dataset_id].append(s)
        videos = []
        for dataset_id, parts in by_video.items():
            spans = [c for p in parts for c in p.clips]
            clips = sample_clips.merged_clips(spans, 0, parts[0].frame_count - 1)
            if clips:
                videos.append(
                    VideoClips(
                        dataset_id,
                        parts[0].dataset_name,
                        clips,
                        tuple(dict.fromkeys(p.sample_id for p in parts)),
                        tuple((p.sample_id, tuple(p.clips)) for p in parts),
                    )
                )
        videos.sort(key=lambda v: (v.dataset_name.casefold(), str(v.dataset_id)))
        return videos


def _no_clips(sm: training_marks.SampleMarks | None, source: str, w: media_words.Words) -> str:
    """Why the layer used for a sample gives no clips of an event tagged in
    it. ``sm``: what the layer gave of the other labels, None when nothing."""
    tags = "slice marks" if w is media_words.SCAN else "tags"
    layer = sm.source if sm else source
    if layer == "final":
        return f"Its final set has no {tags} of this label." if sm else "It has no final set."
    if sm and layer == "rule" and sm.layers and sm.layers > 1:
        if sm.rule == "intersection":
            return f"The {tags} of its {sm.layers} annotators do not overlap."
        if sm.rule == "majority":
            return f"No {w.frame} was tagged by most of its {sm.layers} annotators."
    if layer == "mine":
        return f"You have no {tags} of this label in it."
    if layer == "person":
        return f"This person has no {tags} of this label in it."
    return f"No {tags} of this label in this layer."


def _sample_end(sample: Sample, frame_count: int) -> int:
    last = frame_count - 1
    return last if sample.end_frame is None else min(sample.end_frame, last)


async def event_clips(
    db: AsyncSession,
    workspace_id: uuid.UUID,
    user: User,
    source: str = "auto",
    person_id: uuid.UUID | None = None,
    sample_ids: Iterable[uuid.UUID] | None = None,
) -> list[EventClips]:
    """Each event tagged in the workspace (in any layer), with its clips in
    each sample (of ``sample_ids``, else every sample) whose layer gives some:
    the layer ``source`` picks for that sample, as for a fine-tune
    (training_service.SOURCES; ``person``: the layer of ``person_id``).
    Events in label name order, samples in video then sample name order."""
    if source not in training_service.SOURCES:
        raise ValueError(f"Unknown source {source!r}")
    datasets = {
        d.id: d
        for d in (
            await db.execute(
                select(Dataset).where(
                    Dataset.workspace_id == workspace_id,
                    Dataset.frame_count.is_not(None),
                    Dataset.frame_count > 0,
                )
            )
        ).scalars()
    }
    if not datasets:
        return []
    q = select(Sample).where(Sample.dataset_id.in_(datasets))
    if sample_ids is not None:
        q = q.where(Sample.id.in_(list(sample_ids)))
    samples = {s.id: s for s in (await db.execute(q)).scalars()}
    if not samples:
        return []
    tags = (
        await db.execute(
            select(
                Annotation.label_id,
                Annotation.created_by_id,
                Annotation.is_final,
                Annotation.adjudicates_id,
                Annotation.sample_id,
            ).where(
                Annotation.sample_id.in_(list(samples)),
                Annotation.annotation_type == AnnotationType.tag,
            )
        )
    ).all()
    if not tags:
        return []
    # Each person's own tags, as the fine-tune counts their shapes: neither
    # the final set nor a reviewer's correction.
    counts: dict[uuid.UUID, Counter[uuid.UUID]] = defaultdict(Counter)
    tagged: dict[uuid.UUID, set[uuid.UUID]] = defaultdict(set)
    for label_id, created_by_id, is_final, adjudicates_id, sample_id in tags:
        tagged[label_id].add(sample_id)
        # Every tagged label is listed, also one with only final-set tags.
        own = counts[label_id]
        if created_by_id is not None and not is_final and adjudicates_id is None:
            own[created_by_id] += 1
    taggers = {uid for c in counts.values() for uid in c}
    names = dict(
        (await db.execute(select(Label.id, Label.name).where(Label.id.in_(list(counts)))))
        .tuples()
        .all()
    )
    who = (
        dict(
            (await db.execute(select(User.id, User.full_name).where(User.id.in_(list(taggers)))))
            .tuples()
            .all()
        )
        if taggers
        else {}
    )
    events = {
        label_id: EventClips(
            label_id,
            names.get(label_id, ""),
            people=sorted(
                (Tagger(uid, who.get(uid) or "Unknown", n) for uid, n in c.items()),
                key=lambda t: (t.name.lower(), str(t.id)),
            ),
        )
        for label_id, c in counts.items()
    }

    found = (
        []
        if source == "person" and person_id is None
        else await training_marks.marks(
            db,
            workspace_id,
            list(events),
            source,
            user,
            sample_ids=set(samples),
            person_id=person_id,
            # A tag under a label of another type counts, as in the editor.
            label_types=tuple(LabelType),
        )
    )
    layer_of: dict[uuid.UUID, training_marks.SampleMarks] = {}
    for sm in found:
        layer_of[sm.sample_id] = sm
        sample = samples[sm.sample_id]
        dataset = datasets[sample.dataset_id]
        assert dataset.frame_count is not None
        by_label: dict[uuid.UUID, list[Clip]] = defaultdict(list)
        for m in sm.events:
            by_label[m.label_id].append((m.first, m.last))
        frames = (sample.keyframes or {}).get("frames")
        for label_id, spans in by_label.items():
            if frames:
                got = sampled_stretches(
                    spans,
                    frames,
                    _sample_end(sample, dataset.frame_count),
                    (sample.keyframes or {}).get("clips"),
                )
            else:
                got = joined(spans)
            clips = sample_clips.merged_clips(got, 0, dataset.frame_count - 1)
            if clips and label_id in events:
                row = SampleClips(
                    sample.id,
                    sample.name,
                    dataset.id,
                    dataset.name,
                    dataset.frame_count,
                    clips,
                    sm.source,
                    layers=sm.layers,
                    rule=sm.rule,
                    note=sm.note,
                    rate=clip_rules.rate_shown(sample, dataset.fps, media_words.words(dataset)),
                    sampled=bool(frames),
                )
                events[label_id].samples.append(row)
    # A sample with tags of an event and no clips of it in this layer is
    # listed too, saying so: left out, it looks as if its tags were lost.
    if not (source == "person" and person_id is None):
        for label_id, event in events.items():
            with_clips = {r.sample_id for r in event.samples}
            for sample_id in tagged[label_id] - with_clips:
                sample = samples[sample_id]
                dataset = datasets[sample.dataset_id]
                assert dataset.frame_count is not None
                found_layer = layer_of.get(sample_id)
                w = media_words.words(dataset)
                event.samples.append(
                    SampleClips(
                        sample.id,
                        sample.name,
                        dataset.id,
                        dataset.name,
                        dataset.frame_count,
                        [],
                        found_layer.source if found_layer else source,
                        layers=found_layer.layers if found_layer else None,
                        rule=found_layer.rule if found_layer else None,
                        rate=clip_rules.rate_shown(sample, dataset.fps, w),
                        sampled=bool((sample.keyframes or {}).get("frames")),
                        no_clips=_no_clips(found_layer, source, w),
                    )
                )
            event.samples.sort(
                key=lambda r: (
                    r.dataset_name.casefold(),
                    str(r.dataset_id),
                    r.sample_name.casefold(),
                    str(r.sample_id),
                )
            )
    return sorted(events.values(), key=lambda e: (e.name.casefold(), str(e.label_id)))


async def create_event_clips(
    db: AsyncSession,
    workspace_id: uuid.UUID,
    user: User,
    label_id: uuid.UUID,
    name: str,
    source: str = "auto",
    person_id: uuid.UUID | None = None,
    sample_ids: Iterable[uuid.UUID] | None = None,
    words: media_words.Words = media_words.VIDEO,
) -> tuple[list[tuple[VideoClips, Sample]], list[VideoClips]]:
    """Makes one sample of clips named ``name`` in each video where the event
    has clips in the chosen samples and layer (event_clips). Returns the
    samples made, with their video, and the videos left out because they have
    more clips than a sample takes."""
    videos = await chosen_videos(db, workspace_id, user, label_id, source, person_id, sample_ids)
    if not videos:
        raise ValueError(f"No {words.clips} of this label in the chosen samples.")
    # Before any sample is made: the samples of each video are at one rate.
    # Two videos need not match, since each gets its own sample.
    for video in videos:
        await sources_of(db, [video], video.dataset_name)
    event_name = (await db.execute(select(Label.name).where(Label.id == label_id))).scalar_one()
    made: list[tuple[VideoClips, Sample]] = []
    left_out: list[VideoClips] = []
    for video in videos:
        if video.too_many:
            left_out.append(video)
            continue
        sample = await sample_service.create_sample(
            db,
            video.dataset_id,
            name,
            sample_type=SampleType.clips,
            clips=video.clips,
            event=event_name,
            copy_from=video.sample_ids,
        )
        made.append((video, sample))
    return made, left_out


async def chosen_videos(
    db: AsyncSession,
    workspace_id: uuid.UUID,
    user: User,
    label_id: uuid.UUID,
    source: str = "auto",
    person_id: uuid.UUID | None = None,
    sample_ids: Iterable[uuid.UUID] | None = None,
) -> list[VideoClips]:
    """The clips of an event in each video, from the chosen samples and layer:
    what Create clips makes, one sample per video, or joins into one video."""
    event = next(
        (
            e
            for e in await event_clips(db, workspace_id, user, source, person_id, sample_ids)
            if e.label_id == label_id
        ),
        None,
    )
    return event.videos if event is not None else []


async def samples_of(db: AsyncSession, videos: Sequence[VideoClips]) -> dict[uuid.UUID, Sample]:
    """The samples the clips of ``videos`` come from, by id."""
    ids = [i for v in videos for i in v.sample_ids]
    if not ids:
        return {}
    return {s.id: s for s in (await db.execute(select(Sample).where(Sample.id.in_(ids)))).scalars()}


async def sources_of(
    db: AsyncSession, videos: Sequence[VideoClips], video: str | None = None
) -> tuple[clip_rules.Rate, dict[uuid.UUID, Sample]]:
    """The samples the clips of ``videos`` come from, by id, and their rate.
    Refuses (ValueError) samples at different rates (clip_rules.check_choice;
    ``video`` names the video when they are all samples of one)."""
    samples = await samples_of(db, videos)
    words = media_words.words(await db.get(Dataset, videos[0].dataset_id)) if videos else None
    rate = clip_rules.check_choice(list(samples.values()), words or media_words.VIDEO, video)
    return rate, samples
