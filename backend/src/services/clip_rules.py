"""What a sample made of clips takes from the samples its clips come from.

The samples whose clips go into one sample are at one frame rate: every frame,
or the same reduced rate (such as 1 fps), or the same share of sampled frames.
Annotations made at 1 fps put into a sample of every frame would show on one
frame in 30. For one sample of clips per video, that holds within each video;
for one video joined from the clips of several, across all of them.

Several samples of one video can be used: the sample made has the clips of
each, and the annotations of each inside them.

Joined into one video, what counts is the frame rate the samples were
annotated at: a sample of every frame of a video at 1 fps and a sample at
1 fps of a video at 30 fps are both at 1 fps, and can be joined. The video
made is then at that rate, with only the annotated frames (join_choice).

The sample made keeps that rate: from samples of sampled frames it is a
sample of the same kind, on the frames of the sources inside the clips, so
every annotation is on one of its frames. Nobody is assigned to it and its
status is pending, as for any new sample: someone who annotates one source
may review another, so the people are chosen again.
"""

from __future__ import annotations

import itertools
import uuid
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from fractions import Fraction
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from src.models.sample import Sample, SampleType
from src.services import media_words

#: A sample's rate: ("all",) for every frame, ("fps", rate) for a reduced
#: rate, (mode, percent) for a share of frames at random or evenly spaced.
Rate = tuple[Any, ...]

EVERY_FRAME: Rate = ("all",)


def frames_of(sample: Sample) -> list[int] | None:
    """The frames of a sample of sampled frames, None for one of every frame."""
    frames = (sample.keyframes or {}).get("frames")
    return [int(f) for f in frames] if frames else None


def rate_of(sample: Sample) -> Rate:
    """The rate a sample was annotated at."""
    meta = sample.keyframes or {}
    if not meta.get("frames"):
        return EVERY_FRAME
    if sample.sample_type == SampleType.reduced_fps or meta.get("mode") in ("stride", "fps"):
        return ("fps", round(float(meta.get("fps") or 0), 2))
    return (str(meta.get("mode")), round(float(meta.get("percent") or 0), 2))


def rate_words(rate: Rate, w: media_words.Words = media_words.VIDEO) -> str:
    """A rate as the sample list shows it: "every frame", "1 fps", "10% at random"."""
    if rate == EVERY_FRAME:
        return f"every {w.frame}"
    kind, value = rate
    if kind == "fps":
        return f"{value:g} fps"
    return f"{value:g}% {'at random' if kind == 'random' else 'evenly spaced'}"


def _order(rate: Rate) -> tuple[Any, ...]:
    """Every frame first, then reduced rates from the lowest, then shares."""
    if rate == EVERY_FRAME:
        return (0,)
    return (1, rate[1]) if rate[0] == "fps" else (2, str(rate[0]), rate[1])


def rate_shown(sample: Sample, fps: float | None, w: media_words.Words) -> str:
    """A sample's rate as the list of Create clips shows it: a video sample of
    every frame by its video's frame rate ("30 fps"), else as rate_words."""
    rate = rate_of(sample)
    if rate == EVERY_FRAME and w is media_words.VIDEO and fps:
        return f"{round(float(fps), 2):g} fps"
    return rate_words(rate, w)


def check_choice(
    samples: Sequence[Sample],
    w: media_words.Words = media_words.VIDEO,
    video: str | None = None,
) -> Rate:
    """Refuses (ValueError) samples at different rates, which cannot give
    clips together. Returns their rate. ``video`` names the video when they
    are all samples of one, whose clips go into one sample; without it they
    are the samples of the videos joined into one."""
    rates = sorted(set(rate_of(s) for s in samples), key=_order)
    if len(rates) > 1:
        kind = "rate" if w is media_words.SCAN else "frame rate"
        found = ", ".join(rate_words(r, w) for r in rates)
        if video is not None:
            raise ValueError(
                f"The samples of one {w.video} must be at the same {kind}. "
                f"Those of {video or f'one {w.video}'} are at {found}."
            )
        raise ValueError(f"Only samples at the same {kind} can be joined. These are at {found}.")
    return rates[0] if rates else EVERY_FRAME


@dataclass(frozen=True)
class JoinedVideo:
    """A video whose samples' clips are joined with those of other videos."""

    name: str
    fps: float
    samples: Sequence[Sample]


@dataclass(frozen=True)
class JoinChoice:
    #: The rate of the first sample of the video made: every frame, or, when
    #: the video made keeps every frame of the clips, the samples' own.
    rate: Rate
    #: For each video, in the order given: the video made takes one frame in
    #: this many of its clips (1: every frame).
    steps: tuple[int, ...]


def _file_rate(fps: float) -> Fraction:
    return Fraction(fps).limit_denominator(1001)


def join_choice(videos: Sequence[JoinedVideo]) -> JoinChoice:
    """How the clips of ``videos`` are joined into one video. Refuses
    (ValueError) samples that are not at the same frame rate.

    When the videos' files are at one frame rate and the samples at one rate,
    the video made has every frame of the clips, and its sample the rate of
    the samples. Otherwise the samples must be annotated at the same frame
    rate (every frame of a video at that rate, or a reduced rate): the video
    made is at that rate, with the annotated frames only."""
    for v in videos:
        check_choice(v.samples, media_words.VIDEO, v.name)
    rates = [rate_of(v.samples[0]) if v.samples else EVERY_FRAME for v in videos]
    files = {_file_rate(v.fps) for v in videos}
    if len(set(rates)) <= 1 and len(files) <= 1:
        return JoinChoice(rates[0] if rates else EVERY_FRAME, tuple(1 for _ in videos))
    shown = {
        rate_shown(v.samples[0], v.fps, media_words.VIDEO): _order(r)
        for v, r in zip(videos, rates, strict=True)
        if v.samples
    }
    if len(shown) > 1:
        found = ", ".join(sorted(shown, key=lambda k: (shown[k], k)))
        raise ValueError(
            f"Only samples at the same frame rate can be joined. These are at {found}."
        )
    if any(r != EVERY_FRAME and r[0] != "fps" for r in rates):
        found = ", ".join(f"{round(float(f), 2):g}" for f in sorted(files))
        raise ValueError(
            f"Only videos at the same frame rate can be joined. These have {found} fps."
        )
    steps = []
    for v, r in zip(videos, rates, strict=True):
        step = 1
        if r != EVERY_FRAME:
            found_steps = {_step(s) for s in v.samples}
            if len(found_steps) != 1 or None in found_steps:
                raise ValueError(f"The frames of the samples of {v.name} are not at regular steps.")
            step = int(found_steps.pop() or 1)
        steps.append(step)
    return JoinChoice(EVERY_FRAME, tuple(steps))


def _step(sample: Sample) -> int | None:
    """How many frames lie from one frame of a sample at a reduced frame rate
    to the next; None when they are not at one regular step."""
    frames = frames_of(sample) or []
    gaps = {b - a for a, b in itertools.pairwise(frames)}
    if len(gaps) > 1:
        return None
    stride = (sample.keyframes or {}).get("stride")
    return gaps.pop() if gaps else (int(stride) if stride else None)


def at_step(sources: Sequence[Sample], first: int, last: int, step: int) -> bool:
    """Whether the frames of ``sources`` in the clip ``first`` to ``last`` are
    its first frame and every ``step``-th after it: what the video made takes
    of the clip."""
    return frames_in(sources, [(first, last)]) == list(range(first, last + 1, step))


def frames_in(sources: Sequence[Sample], clips: Sequence[Sequence[int]]) -> list[int]:
    """The sampled frames of ``sources`` that lie in the clips, in order,
    each once."""
    frames: set[int] = set()
    for s in sources:
        frames.update(frames_inside(frames_of(s) or [], clips))
    return sorted(frames)


def sampled_meta(source: Sample, frames: list[int], clips: Iterable[Sequence[int]]) -> dict:
    """The keyframes of a sample of clips at the rate of ``source``: how
    ``source`` was sampled, its ``frames`` (inside the clips) and the clips."""
    meta = {k: v for k, v in (source.keyframes or {}).items() if k not in ("frames", "clips")}
    return {**meta, "frames": frames, "clips": [list(c) for c in clips]}


def frames_inside(frames: Sequence[int], clips: Sequence[Sequence[int]]) -> list[int]:
    """The frames that lie in one of the clips (both in order)."""
    out: list[int] = []
    at = 0
    for f in frames:
        while at < len(clips) and clips[at][1] < f:
            at += 1
        if at == len(clips):
            break
        if clips[at][0] <= f:
            out.append(f)
    return out


async def sampled_joined_sample(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    rate: Rate,
    parts: Sequence[dict[str, Any]],
    sources: dict[str, Sequence[Sample]],
) -> Sample:
    """The first sample of a video joined from clips of samples of sampled
    frames: the frames those samples had in the clips, where the clips are
    in the joined video (each part's frames ``first`` to ``last`` of a video
    from frame ``at``). ``sources`` gives the samples of each video by dataset
    id. Named "Full video", as a joined video's sample of every frame is: the
    rate it keeps is shown next to it."""
    frames: list[int] = []
    for p in parts:
        inside = frames_in(sources[p["dataset_id"]], [(p["first"], p["last"])])
        frames += [p["at"] + f - p["first"] for f in inside]
    if not frames:
        raise ValueError("None of the sampled frames are in these clips.")
    first = next(iter(sources.values()))[0]
    meta = {k: v for k, v in (first.keyframes or {}).items() if k not in ("frames", "clips")}
    sample = Sample(
        dataset_id=dataset_id,
        name="Full video",
        sample_type=first.sample_type,
        start_frame=0,
        end_frame=None,
        keyframes={**meta, "frames": frames},
    )
    db.add(sample)
    await db.flush()
    sample._annotation_counts = {}
    sample._issue_count = 0
    return sample
