/**
 * The part of a video or scan a sample covers, written the same way on every
 * page: "Full video" (or "Whole scan") when it runs from the first frame to the
 * end, else "Frames 100–900" (on a scan "Slices 101–901", counted from 1). A
 * sample at a lower rate also says what it kept: "1 fps", or "120 frames".
 */
import type { Sample } from '../types';
import { formatNumber } from './formatNumber';
import { formatFps } from './streamQuality';

type Covered = Pick<Sample, 'sample_type' | 'start_frame' | 'end_frame' | 'keyframes'>;

/** From the first frame to the end: a full video, or a sample at a lower rate taken over all of it. */
export function coversWhole(s: Covered): boolean {
  if (s.sample_type === 'full_video') return true;
  return s.sample_type !== 'clips' && s.start_frame === 0 && s.end_frame == null;
}

export function wholeName(scan: boolean): string {
  return scan ? 'Whole scan' : 'Full video';
}

/** "Full video", "Frames 100–900", "Slices 101–901". Not for a sample of clips. */
export function rangeText(s: Covered, scan: boolean): string {
  if (coversWhole(s)) return wholeName(scan);
  return scan
    ? `Slices ${s.start_frame + 1}–${s.end_frame != null ? s.end_frame + 1 : 'end'}`
    : `Frames ${s.start_frame}–${s.end_frame ?? 'end'}`;
}

/** What a sample at a lower rate kept: its rate, or its number of frames when it has
 *  none (random or even sampling). Null for other samples. */
export function keptText(s: Covered, scan: boolean): string | null {
  if ((s.sample_type !== 'keyframes' && s.sample_type !== 'reduced_fps') || !s.keyframes) {
    return null;
  }
  return s.keyframes.fps != null && !scan
    ? `${formatFps(s.keyframes.fps)} fps`
    : `${formatNumber(s.keyframes.frames?.length ?? 0)} ${scan ? 'slices' : 'frames'}`;
}

/** The range and, for a sample at a lower rate, what it kept: "Full video · 1 fps". */
export function rangeAndKept(s: Covered, scan: boolean): string {
  const kept = keptText(s, scan);
  return kept ? `${rangeText(s, scan)} · ${kept}` : rangeText(s, scan);
}
