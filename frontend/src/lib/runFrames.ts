import type { Clip } from './sampleClips';

/** The frame steps offered for a run on the server (tracking, detection). A
 *  step of N makes the run about N times faster. */
const FRAME_STEPS = [
  { value: 1, label: 'Every frame' },
  { value: 2, label: 'Every 2nd frame' },
  { value: 3, label: 'Every 3rd frame' },
  { value: 5, label: 'Every 5th frame' },
  { value: 10, label: 'Every 10th frame' },
];

/** The frame step choices, worded for frames or for a scan's slices ("Every 2nd slice"). */
export function frameSteps(word: 'frame' | 'slice') {
  return FRAME_STEPS.map((o) => ({ value: o.value, label: o.label.replace('frame', word) }));
}

/**
 * How many frames a run from `from` to `to` (both included) goes through,
 * counted the way the server counts them (detection_service.frames_of), so the
 * number on the button matches the run. That is every `step`-th frame; in a
 * sample of clips, only those inside a clip; and in a sample of separate
 * frames, the sample's own frames, whatever the step. Null while the last frame
 * is not known.
 */
export function framesInRun(
  from: number,
  to: number | null,
  step: number,
  sample: { keyframes: number[] | null; clips: Clip[] | null },
): number | null {
  if (to == null) return null;
  if (to < from) return 0;
  if (sample.keyframes) {
    return new Set(sample.keyframes.filter((f) => f >= from && f <= to)).size;
  }
  const every = Math.max(1, Math.floor(step));
  // Which of from, from + every, from + 2 * every... fall between lo and hi.
  const between = (lo: number, hi: number) => {
    if (lo > hi) return 0;
    const first = Math.ceil((lo - from) / every);
    const last = Math.floor((hi - from) / every);
    return Math.max(0, last - first + 1);
  };
  if (!sample.clips) return between(from, to);
  return sample.clips.reduce(
    (n, [first, last]) => n + between(Math.max(first, from), Math.min(last, to)),
    0,
  );
}
