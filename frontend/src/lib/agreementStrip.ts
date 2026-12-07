import type { JoinedClips } from './sampleClips';

/** A stretch of frames, first and last included. */
type Range = [number, number];

/**
 * One bar of the agreement strip: the per-frame shape agreement drawn along
 * the stretch of the sample that has shapes, so a reviewer can see where the
 * annotators disagree and where the playhead is relative to those places.
 *
 * Frames are grouped into at most `maxBins` equal stretches. Each stretch
 * shows the lowest score in it (one bad frame must not disappear into an
 * average of good ones). A frame drawn by one annotator only has no score: it
 * is counted apart, and a stretch with only such frames shows as a neutral
 * bar. A stretch where nobody drew a shape is empty.
 */
export interface StripBin {
  /** First and last frame the stretch covers. */
  first: number;
  last: number;
  /** Lowest score in the stretch, 0..1, or null where nothing was compared. */
  worst: number | null;
  /** How many of its frames have a score. */
  scored: number;
  /** How many of its frames were drawn by one annotator only. */
  alone: number;
}

/** The stretch with shapes: from the first frame on which anyone drew a shape
 *  to the last, or null when there are none. */
export function shapeStretch(perFrame: Record<string, number>, alone: Range[]): Range | null {
  let first = Infinity;
  let last = -Infinity;
  for (const key of Object.keys(perFrame)) {
    const frame = Number(key);
    if (!Number.isFinite(frame)) continue;
    first = Math.min(first, frame);
    last = Math.max(last, frame);
  }
  for (const [from, to] of alone) {
    first = Math.min(first, from);
    last = Math.max(last, to);
  }
  return last >= first ? [first, last] : null;
}

/** Whether a frame is in one of the ranges (sorted, as the server gives them). */
export function inRanges(ranges: Range[], frame: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [from, to] = ranges[mid]!;
    if (frame < from) hi = mid - 1;
    else if (frame > to) lo = mid + 1;
    else return true;
  }
  return false;
}

export function agreementStrip(
  perFrame: Record<string, number>,
  alone: Range[],
  first: number,
  last: number,
  maxBins = 120,
): StripBin[] {
  if (!(last >= first)) return [];
  const span = last - first + 1;
  const count = Math.min(maxBins, span);
  const bins: StripBin[] = Array.from({ length: count }, (_, i) => ({
    first: first + Math.floor((i * span) / count),
    last: first + Math.floor(((i + 1) * span) / count) - 1,
    worst: null,
    scored: 0,
    alone: 0,
  }));
  // The bin whose range contains the frame, which is the last i with
  // floor(i * span / count) <= offset.
  const binOf = (frame: number) =>
    Math.min(count - 1, Math.ceil(((frame - first + 1) * count) / span) - 1);
  for (const [key, score] of Object.entries(perFrame)) {
    const frame = Number(key);
    if (!Number.isFinite(frame) || frame < first || frame > last) continue;
    const bin = bins[binOf(frame)];
    if (!bin) continue;
    bin.worst = bin.worst === null ? score : Math.min(bin.worst, score);
    bin.scored += 1;
  }
  for (const [from, to] of alone) {
    const a = Math.max(from, first);
    const b = Math.min(to, last);
    if (a > b) continue;
    // A long range spreads over several bins: each counts the frames it shares.
    for (let i = binOf(a); i <= binOf(b); i++) {
      const bin = bins[i];
      if (bin) bin.alone += Math.min(b, bin.last) - Math.max(a, bin.first) + 1;
    }
  }
  return bins;
}

/** Builds the same strip over a sample's clips placed side by side, from the
 *  clip cell of `first` to that of `last`. A strip from the first frame to the
 *  last would mostly show the gaps between the clips. */
export function agreementStripOfClips(
  perFrame: Record<string, number>,
  alone: Range[],
  joined: JoinedClips,
  first: number,
  last: number,
  maxBins = 120,
): StripBin[] {
  const byCell: Record<string, number> = {};
  for (const [key, score] of Object.entries(perFrame)) {
    byCell[String(joined.cellOf(Number(key)))] = score;
  }
  const aloneCells: Range[] = alone.map(([from, to]) => [joined.cellOf(from), joined.cellOf(to)]);
  return agreementStrip(byCell, aloneCells, joined.cellOf(first), joined.cellOf(last), maxBins).map(
    (bin) => ({
      ...bin,
      first: joined.frameOf(bin.first),
      last: joined.frameOf(bin.last),
    }),
  );
}

/** Where the middle of `frame` sits along the strip, as a percentage of its
 *  width. A frame outside the strip is placed at the nearest end. */
export function stripPosition(frame: number, first: number, last: number): number {
  if (!(last >= first)) return 0;
  const clamped = Math.min(Math.max(frame, first), last);
  return ((clamped - first + 0.5) / (last - first + 1)) * 100;
}

/** The colour band of a score, matching the panel's figures and legend: good
 *  from 75%, fair from 50%, poor below. */
export function agreementBand(score: number): 'good' | 'fair' | 'poor' {
  return score >= 0.75 ? 'good' : score >= 0.5 ? 'fair' : 'poor';
}
