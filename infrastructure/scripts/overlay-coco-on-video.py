#!/usr/bin/env python3
"""Draw an Annotate HQ COCO export onto its source video, to see what was exported.

An export is a large JSON file, but the questions people usually have about it
are visual: are the shapes where they were drawn, did the reviewer's layer
come through next to the annotators' layers, are the events on the right
frames? This script draws the export over the video, so you can answer them by
watching a clip.

    python overlay-coco-on-video.py EXPORT.json VIDEO.mov [-o OUT.mp4]

It decodes only the stretch of video from the first to the last annotated
frame, and writes only the annotated frames. Nothing is uploaded, and nothing
is written except the output clip.

By default the colours are by rater, which keeps a multi-annotator export
readable: each person (and the reviewer) has their own colour, listed in the
legend on every frame, and the number of annotations drawn per person is
printed at the end. Use --color-by label to colour by label instead.

Requires: opencv-python, numpy.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

try:
    import cv2
    import numpy as np
except ImportError:  # pragma: no cover - prints how to install the missing packages
    sys.exit("Needs OpenCV and NumPy:  pip install opencv-python numpy")

# Distinct colours, chosen to be reasonably easy to tell apart with colour
# blindness, in BGR order (as OpenCV expects).
PALETTE = [
    (255, 128, 0),  # azure blue
    (0, 200, 255),  # yellow
    (80, 200, 80),  # green
    (200, 80, 220),  # magenta
    (0, 140, 255),  # orange
    (220, 220, 80),  # cyan
    (120, 120, 255),  # red-pink
    (255, 200, 120),  # pale blue
]


def load_export(path: Path) -> dict:
    with path.open(encoding="utf-8") as fh:
        data = json.load(fh)
    for key in ("images", "categories", "annotations"):
        if not isinstance(data.get(key), list):
            sys.exit(f"{path.name} is not an Annotate HQ COCO export (missing '{key}')")
    return data


def describe(data: dict) -> None:
    """Print a summary of what the file contains."""
    info = data.get("info", {})
    video = info.get("video", {})
    space = info.get("coordinate_space", {})
    cats = {c["id"]: c for c in data["categories"]}
    anns = data["annotations"]

    print(f"  sample          {info.get('sample', {}).get('name', '?')}")
    print(f"  dataset         {info.get('dataset', {}).get('name', '?')}")
    print(f"  annotators      {', '.join(info.get('annotators') or []) or '(none listed)'}")
    print(f"  reviewers       {', '.join(info.get('reviewers') or []) or '(none listed)'}")
    print(f"  coordinates in  {space.get('width')}x{space.get('height')}")
    print(
        f"  native video    {video.get('native_width')}x{video.get('native_height')} @ {video.get('fps')} fps"
    )

    kinds: Counter[str] = Counter()
    for a in anns:
        cat = cats.get(a.get("category_id"), {})
        is_event = a.get("annotation_type") == "tag" or cat.get("supercategory") == "event"
        kinds["events" if is_event else "shapes"] += 1
    print(f"  annotations     {len(anns)} ({kinds['shapes']} shapes, {kinds['events']} events)")

    per_rater = Counter(a.get("created_by") or "(unattributed)" for a in anns)
    for who, n in per_rater.most_common():
        print(f"                    {who}: {n}")

    adjudicated = sum(1 for a in anns if a.get("adjudication"))
    if adjudicated:
        corrections = sum(1 for a in anns if "corrects" in (a.get("adjudication") or {}))
        print(
            f"  adjudication    {adjudicated} annotations have a verdict/link ({corrections} corrections)"
        )


def polygon_of(ann: dict) -> list[tuple[float, float]] | None:
    """The annotation's outline in export coordinates, or None if it has none."""
    seg = ann.get("segmentation") or []
    flat = seg[0] if seg and isinstance(seg[0], list) else None
    if flat and len(flat) >= 6:
        return [(flat[i], flat[i + 1]) for i in range(0, len(flat) - 1, 2)]
    box = ann.get("bbox")
    if isinstance(box, list) and len(box) == 4:
        x, y, w, h = box
        return [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
    kp = ann.get("keypoints")
    if isinstance(kp, list) and len(kp) >= 2:  # a point: a small diamond so it is visible
        x, y, r = kp[0], kp[1], 4
        return [(x - r, y), (x, y - r), (x + r, y), (x, y + r)]
    return None


def main() -> None:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("export", type=Path, help="the COCO .json from Annotate HQ")
    ap.add_argument("video", type=Path, help="the source video the export came from")
    # The default name ends in _overlay.mp4, which .gitignore excludes. If you
    # pass your own -o, keep that suffix or write outside the repository: the
    # output is as large as a video, and a `git add -A` would add it to the git
    # history permanently.
    ap.add_argument(
        "-o",
        "--out",
        type=Path,
        help="output .mp4 (default: <export>_overlay.mp4 beside the export)",
    )
    ap.add_argument("--color-by", choices=("rater", "label"), default="rater")
    ap.add_argument("--alpha", type=float, default=0.35, help="fill opacity, 0..1 (default 0.35)")
    ap.add_argument("--max-frames", type=int, default=0, help="stop after N annotated frames")
    args = ap.parse_args()

    if not args.export.is_file():
        sys.exit(f"No such export: {args.export}")
    if not args.video.is_file():
        sys.exit(f"No such video: {args.video}")

    data = load_export(args.export)
    print(f"Export: {args.export.name}")
    describe(data)

    cats = {c["id"]: c for c in data["categories"]}
    frame_of = {im["id"]: im.get("frame_number", 0) for im in data["images"]}
    space = data.get("info", {}).get("coordinate_space", {})

    # Group annotations by the video frame they belong to.
    by_frame: dict[int, list[dict]] = defaultdict(list)
    for ann in data["annotations"]:
        fr = frame_of.get(ann.get("image_id"))
        if fr is not None:
            by_frame[fr].append(ann)
    if not by_frame:
        sys.exit("The export has no annotations to draw.")

    cap = cv2.VideoCapture(str(args.video))
    if not cap.isOpened():
        sys.exit(f"OpenCV could not open {args.video.name}")
    vid_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    vid_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    fps = cap.get(cv2.CAP_PROP_FPS) or float(data.get("info", {}).get("video", {}).get("fps") or 30)
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    print(f"\nVideo:  {args.video.name}  {vid_w}x{vid_h} @ {fps:.3f} fps, {total} frames")

    # Annotation coordinates are in the pixels of the video rendition used for
    # annotating; scale them to this file's size.
    src_w = float(space.get("width") or vid_w)
    src_h = float(space.get("height") or vid_h)
    sx, sy = vid_w / src_w, vid_h / src_h
    print(f"Scale:  {src_w:.0f}x{src_h:.0f} -> {vid_w}x{vid_h}  (x{sx:.4f}, x{sy:.4f})")

    frames = sorted(by_frame)
    if args.max_frames:
        frames = frames[: args.max_frames]
    if total and frames[-1] >= total:
        print(
            f"\n  ! The export references frame {frames[-1]} but this video has {total}."
            "\n  ! Is this the same video the dataset was built from?"
        )

    # Colours are assigned in sorted order of rater or label, so the same
    # export gets the same colours on every run.
    if args.color_by == "rater":
        keys = sorted({a.get("created_by") or "(unattributed)" for a in data["annotations"]})
        key_of = lambda a: a.get("created_by") or "(unattributed)"  # noqa: E731
    else:
        keys = sorted({c["name"] for c in data["categories"]})
        key_of = lambda a: cats.get(a.get("category_id"), {}).get("name", "?")  # noqa: E731
    color = {k: PALETTE[i % len(PALETTE)] for i, k in enumerate(keys)}
    drawn_per_key: Counter[str] = Counter()

    out_path = args.out or args.export.with_name(args.export.stem + "_overlay.mp4")
    if out_path.suffix.lower() == ".mp4" and not out_path.stem.endswith("_overlay"):
        # Not an error, but warn: under any other name, a clip written inside
        # the repository is not ignored by git.
        print(f"  note: '{out_path.name}' is not ignored by git; _overlay.mp4 names are.")
    writer = cv2.VideoWriter(str(out_path), cv2.VideoWriter_fourcc(*"mp4v"), fps, (vid_w, vid_h))
    if not writer.isOpened():
        sys.exit(f"Could not open {out_path} for writing")

    # Seek once, then read forward: seeking for every frame of a long file is
    # slow, and inexact with codecs that encode frames relative to each other.
    cap.set(cv2.CAP_PROP_POS_FRAMES, frames[0])
    want = set(frames)
    written = missing = 0
    pos = frames[0]

    while pos <= frames[-1]:
        ok, frame = cap.read()
        if not ok:
            missing += 1
            break
        if pos in want:
            overlay = frame.copy()
            events: list[tuple[str, str]] = []
            for ann in by_frame[pos]:
                cat = cats.get(ann.get("category_id"), {})
                who = key_of(ann)
                col = color.get(who, (200, 200, 200))
                is_event = (
                    ann.get("annotation_type") == "tag" or cat.get("supercategory") == "event"
                )
                if is_event:
                    # Events have no shape: they are listed as text in the legend
                    # instead of being drawn.
                    events.append((cat.get("name", "?"), ann.get("created_by") or "?"))
                    drawn_per_key[who] += 1
                    continue
                poly = polygon_of(ann)
                if not poly:
                    continue
                pts = np.array([[int(x * sx), int(y * sy)] for x, y in poly], dtype=np.int32)
                cv2.fillPoly(overlay, [pts], col)
                cv2.polylines(frame, [pts], True, col, 2, cv2.LINE_AA)
                drawn_per_key[who] += 1
                # A correction is labelled on the frame, so it is not mistaken
                # for an independent annotation drawn from scratch.
                if "corrects" in (ann.get("adjudication") or {}):
                    x0, y0 = pts[0]
                    cv2.putText(
                        frame,
                        "correction",
                        (x0, max(12, y0 - 6)),
                        cv2.FONT_HERSHEY_SIMPLEX,
                        0.45,
                        col,
                        1,
                        cv2.LINE_AA,
                    )
            cv2.addWeighted(overlay, args.alpha, frame, 1 - args.alpha, 0, frame)

            # Legend: who is which colour, plus this frame's events.
            y = 26
            cv2.putText(
                frame,
                f"frame {pos}",
                (12, y),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.7,
                (255, 255, 255),
                2,
                cv2.LINE_AA,
            )
            for k in keys:
                y += 22
                cv2.rectangle(frame, (12, y - 11), (28, y + 3), color[k], -1)
                cv2.putText(
                    frame,
                    k,
                    (34, y),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.55,
                    (255, 255, 255),
                    1,
                    cv2.LINE_AA,
                )
            for name, who in events:
                y += 22
                cv2.putText(
                    frame,
                    f"[event] {name} - {who}",
                    (12, y),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.55,
                    (255, 255, 255),
                    1,
                    cv2.LINE_AA,
                )

            writer.write(frame)
            written += 1
            if written % 100 == 0:
                print(f"  ... {written}/{len(frames)} frames")
        pos += 1

    cap.release()
    writer.release()

    print(f"\nWrote {written} frames to {out_path}")
    if missing:
        print("  ! The video ended before the last annotated frame.")
    print("Drawn per " + args.color_by + ":")
    for k in keys:
        print(f"  {k}: {drawn_per_key[k]}")
    total_drawn = sum(drawn_per_key.values())
    if total_drawn < len(data["annotations"]):
        print(f"  ({len(data['annotations']) - total_drawn} not drawn: outside the rendered range)")


if __name__ == "__main__":
    main()
