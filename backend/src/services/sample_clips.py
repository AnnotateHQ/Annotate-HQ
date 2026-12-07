"""A sample made of clips: frame ranges of its dataset's video, one after the other.

Clips are frames of that video under their own numbers, so nothing is cut or
copied, and a frame between two clips is simply not in the sample. They are
stored in ``Sample.keyframes`` as ``{"clips": [[first, last], ...], "event":
name}``, in order and not touching each other, with the sample's
``start_frame`` and ``end_frame`` set to the first and last frame of them, so
code that only reads those two columns still sees the right bounds.
"""

from bisect import bisect_left
from collections.abc import Callable, Iterable, Sequence

from src.models.sample import Sample, SampleType

#: Maximum number of clips in one sample.
MAX_CLIPS = 2000

Clip = tuple[int, int]


def merged_clips(ranges: Iterable[Sequence[int]], first: int, last: int) -> list[Clip]:
    """Frame ranges clipped to ``first..last`` and sorted, with ranges that
    overlap or touch merged into one."""
    inside = sorted((max(min(r), first), min(max(r), last)) for r in ranges)
    out: list[Clip] = []
    for start, end in inside:
        if start > end:
            continue
        if out and start <= out[-1][1] + 1:
            out[-1] = (out[-1][0], max(out[-1][1], end))
        else:
            out.append((start, end))
    return out


def clips_of(sample: Sample) -> list[Clip] | None:
    """The clips of a sample made of them, None for any other."""
    if sample.sample_type != SampleType.clips:
        return None
    return [(int(a), int(b)) for a, b in (sample.keyframes or {}).get("clips", [])]


def clip_holding(clips: Sequence[Clip], frame: int) -> Clip | None:
    at = bisect_left(clips, frame, key=lambda clip: clip[1])
    return clips[at] if at < len(clips) and clips[at][0] <= frame else None


def test_of(clips: Sequence[Clip] | None) -> Callable[[int], bool] | None:
    """A test of whether a frame is in the clips, or None when every frame is
    in the sample."""
    if clips is None:
        return None
    return lambda frame: clip_holding(clips, frame) is not None


def outside_clip(clips: Sequence[Clip], frames: Sequence[int]) -> list[int]:
    """The frames of one annotation that are not in the clip of its first
    frame. A tag across two clips would cover the frames between them."""
    home = clip_holding(clips, frames[0])
    return [f for f in frames if home is None or not home[0] <= f <= home[1]]


def described(sample: Sample) -> dict:
    """What an export writes about a sample's clips: nothing for a sample that
    is not made of clips."""
    clips = clips_of(sample)
    if clips is None:
        return {}
    return {"clips": [list(c) for c in clips], "event": (sample.keyframes or {}).get("event")}
