import { formatNumber } from './formatNumber';

/**
 * A sample made of clips: stretches of its video, one after the other. Frames
 * keep their video frame numbers, so the rest of the editor works with them
 * unchanged. What differs is which frames can be reached, and the timeline,
 * which lays the clips side by side instead of showing them as slivers of the
 * whole video.
 */

export type Clip = [number, number];

/** Index of the first clip ending at or after a frame: the clip containing it, or the next. */
function clipIndexAt(clips: Clip[], frame: number): number {
  let lo = 0;
  let hi = clips.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (clips[mid]![1] < frame) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function clipHolding(clips: Clip[], frame: number): Clip | null {
  const clip = clips[clipIndexAt(clips, frame)];
  return clip && clip[0] <= frame ? clip : null;
}

/** The clip a frame is in or comes before, counted from 1. */
export function clipNumber(clips: Clip[], frame: number): number {
  return Math.min(clipIndexAt(clips, frame) + 1, clips.length);
}

/** Clips in order, with clips that overlap or touch joined into one. */
export function mergedClips(clips: Clip[]): Clip[] {
  const out: Clip[] = [];
  for (const [s, e] of [...clips].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

export function framesInClips(clips: Clip[]): number {
  return clips.reduce((n, [first, last]) => n + last - first + 1, 0);
}

/** "3 clips, 151 frames"; of a CT scan, "3 slice ranges, 151 slices". */
/** How many clips: "4 clips" (slice ranges for a scan). */
export function clipsCount(clips: Clip[], scan = false): string {
  const n = clips.length;
  const clipWord = scan ? (n === 1 ? 'slice range' : 'slice ranges') : n === 1 ? 'clip' : 'clips';
  return `${formatNumber(n)} ${clipWord}`;
}

export function clipsSummary(clips: Clip[], scan = false): string {
  const n = clips.length;
  const clipWord = scan ? (n === 1 ? 'slice range' : 'slice ranges') : n === 1 ? 'clip' : 'clips';
  const frames = framesInClips(clips);
  const frameWord = scan ? (frames === 1 ? 'slice' : 'slices') : frames === 1 ? 'frame' : 'frames';
  return `${formatNumber(n)} ${clipWord}, ${formatNumber(frames)} ${frameWord}`;
}

/** The frame to show when `frame` is asked for, coming from `from`. A frame in
 *  a gap between two clips moves on in the direction of travel: forward to the
 *  start of the next clip, or back to the end of the one before. */
export function snapToClip(clips: Clip[], frame: number, from: number): number {
  const at = clipIndexAt(clips, frame);
  const after = clips[at];
  if (after && after[0] <= frame) return frame;
  const before = clips[at - 1];
  if (!after) return before ? before[1] : frame;
  if (!before) return after[0];
  return frame >= from ? after[0] : before[1];
}

/** Clamps `frame` to the clip that contains `own`, so that a tag cannot span
 *  two clips and cover the gap between them. */
export function keptToClipOf(clips: Clip[], own: number, frame: number): number {
  const clip = clipHolding(clips, own);
  return clip ? Math.max(clip[0], Math.min(clip[1], frame)) : frame;
}

/** The clips side by side: a cell of the timeline for each of their frames. */
export interface JoinedClips {
  frames: number;
  /** The cell of a frame. A frame between two clips gets the cell of the next clip's start. */
  cellOf: (frame: number) => number;
  frameOf: (cell: number) => number;
}

export function joinClips(clips: Clip[]): JoinedClips {
  const starts: number[] = [];
  let frames = 0;
  for (const [first, last] of clips) {
    starts.push(frames);
    frames += last - first + 1;
  }
  const cellOf = (frame: number) => {
    const at = clipIndexAt(clips, frame);
    const clip = clips[at];
    if (!clip) return frames;
    return starts[at]! + Math.max(0, frame - clip[0]);
  };
  const frameOf = (cell: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= cell) lo = mid;
      else hi = mid - 1;
    }
    return clips[lo]![0] + cell - starts[lo]!;
  };
  return { frames, cellOf, frameOf };
}

/** Moves `steps` frames forward (or back, when negative) from a frame, through
 *  the clips as if they were joined, stopping at the ends. */
export function stepInClips(clips: Clip[], frame: number, steps: number): number {
  const joined = joinClips(clips);
  const cell = joined.cellOf(snapToClip(clips, frame, frame - steps)) + steps;
  return joined.frameOf(Math.max(0, Math.min(joined.frames - 1, cell)));
}

/** Where a clip of a video joined from clips of other videos comes from: its
 *  video, and its first and last frames there. */
export interface ClipSource {
  name: string;
  first: number;
  last: number;
}

/** The clips of a dataset joined from clips of other videos, in its own
 *  frames, with where each comes from; null for any other dataset. */
export function joinedParts(
  madeFrom:
    | { parts: { dataset_name: string; first: number; last: number; at: number; frames: number }[] }
    | null
    | undefined,
): { clips: Clip[]; sources: ClipSource[] } | null {
  const parts = madeFrom?.parts;
  if (!parts?.length) return null;
  return {
    clips: parts.map((p) => [p.at, p.at + p.frames - 1] as Clip),
    sources: parts.map((p) => ({ name: p.dataset_name, first: p.first, last: p.last })),
  };
}

/** The frame rates of `ids`, each once, lowest first (rates within a millionth
 *  are one rate). Unknown rates are left out. */
export function ratesOf(ids: string[], fps: Record<string, number | null>): number[] {
  const rates: number[] = [];
  for (const id of ids) {
    const r = fps[id];
    if (r && !rates.some((x) => Math.abs(x - r) < 1e-6)) rates.push(r);
  }
  return rates.sort((a, b) => a - b);
}
