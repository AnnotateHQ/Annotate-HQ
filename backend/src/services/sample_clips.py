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
    """The clips of a sample made of them (also one at a reduced rate, whose
    frames are those it kept in its clips), None for any other."""
    clips = (sample.keyframes or {}).get("clips") if isinstance(sample.keyframes, dict) else None
    if sample.sample_type != SampleType.clips and not clips:
        return None
    return [(int(a), int(b)) for a, b in clips or []]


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


def within_clips(first: int, last: int, clips: Sequence[Sequence[int]]) -> list[Clip]:
    """The parts of the frames ``first`` to ``last`` that lie in the clips
    (in order, not touching)."""
    out: list[Clip] = []
    for a, b in clips:
        lo, hi = max(first, int(a)), min(last, int(b))
        if lo <= hi:
            out.append((lo, hi))
    return out


def joined_from(made_from: object) -> list[dict[str, str]]:
    """The videos a video joined from clips (Dataset.made_from) has its clips
    from, each once, in the order of its clips: id and name (as when it was
    joined). Empty for any other video."""
    parts = made_from.get("parts") if isinstance(made_from, dict) else None
    out: dict[str, str] = {}
    for p in parts or []:
        if isinstance(p, dict) and p.get("dataset_id"):
            out.setdefault(str(p["dataset_id"]), str(p.get("dataset_name") or ""))
    return [{"id": i, "name": n} for i, n in out.items()]


def clips_from(made_from: object) -> dict[str, object] | None:
    """What an export says of a video joined from clips of other videos
    (Dataset.made_from): the videos, and each part of this video with the
    video and frames it comes from. None for any other video."""
    if not isinstance(made_from, dict) or not made_from.get("parts"):
        return None
    parts = [
        {
            "frame_start": int(p["at"]),
            "frame_end": int(p["at"]) + int(p["frames"]) - 1,
            "video_id": str(p["dataset_id"]),
            "video_name": str(p.get("dataset_name") or ""),
            "video_frame_start": int(p["first"]),
            "video_frame_end": int(p["last"]),
            **({"video_frame_step": int(p["step"])} if int(p.get("step") or 1) > 1 else {}),
            **(
                {
                    "video_samples": [
                        {"id": str(s.get("id") or ""), "name": str(s.get("name") or "")}
                        for s in p["samples"]
                    ]
                }
                if p.get("samples")
                else {}
            ),
        }
        for p in made_from["parts"]
    ]
    return {
        "event": made_from.get("event"),
        "videos": joined_from(made_from),
        "parts": parts,
        "note": (
            "This video is made of clips of other videos, joined in order: the clips of the "
            "event label in them. In each part, the frames frame_start to frame_end of this "
            "video (as frame_number, inclusive) are the frames video_frame_start to "
            "video_frame_end of the video it comes from. A part with video_frame_step has "
            "one frame in that many of them: frame_start is video_frame_start, the next "
            "frame is video_frame_step frames later in the video, and so on. video_samples "
            "are the samples of that video the clip and its annotations come from. Names are "
            "as they were when the clips were joined."
        ),
    }


def joined_groups(made_from: dict[str, object]) -> dict[str, str]:
    """Videos (id -> made_from) in groups that hold the same pictures: a video
    joined from clips with the videos its clips come from, and with any other
    video joined from them. Each video's group is named by the smallest id in
    it."""
    parent: dict[str, str] = {}

    def find(x: str) -> str:
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for vid, made in made_from.items():
        find(vid)
        for src in joined_from(made):
            a, b = find(vid), find(src["id"])
            if a != b:
                parent[max(a, b)] = min(a, b)
    return {vid: find(vid) for vid in made_from}
