/**
 * Estimates the time left for work a page is watching (a video's processing, a
 * Propagate run, a training) from how fast the completed share has grown while
 * the page was open.
 *
 * Two rules keep the estimate realistic. First, the first value seen is never
 * a starting point: a page shown again is first served the share it had
 * minutes ago, and measuring from it would make the next fresh value look like
 * a burst of speed (promising "less than a minute" for an hour of work). The
 * measurement therefore starts at the first change the page sees. Second, a
 * measurement goes stale: when the share has not moved for a long time, no
 * estimate is given rather than one that grows by a second every second, and
 * none is given above 6 hours, where it would not be useful.
 */
export interface Pace {
  /** The share last seen, 0 to 1. */
  seen: number;
  /** Where the measure starts: the first change seen. */
  from: { p: number; t: number } | null;
  /** When the share last moved (ms). `moves` counts the moves since `from`. */
  moved: number | null;
  moves: number;
}

/** Returns the pace after seeing the share `p` at `now` (ms). A share lower
 *  than the last one means new work, so the measurement starts again. */
export function watchPace(pace: Pace | null, p: number, now: number): Pace {
  if (!pace || p < pace.seen) return { seen: p, from: null, moved: null, moves: 0 };
  if (p === pace.seen) return pace;
  if (!pace.from) return { seen: p, from: { p, t: now }, moved: now, moves: 0 };
  return { seen: p, from: pace.from, moved: now, moves: pace.moves + 1 };
}

/** Seconds left at the measured pace, or null when there is no estimate:
 *  less than 2% of the work or 5 seconds measured, no move for two minutes (or
 *  for three times the usual wait between moves, for work that moves in
 *  steps), the work done, or more than 6 hours left. */
export function paceLeft(pace: Pace | null, p: number, now: number): number | null {
  if (!pace?.from || pace.moved == null || p >= 1) return null;
  const dp = p - pace.from.p;
  const dt = (now - pace.from.t) / 1000;
  if (dp < 0.02 || dt < 5) return null;
  const usualWait = pace.moves > 0 ? (pace.moved - pace.from.t) / pace.moves : 0;
  if (now - pace.moved > Math.max(120_000, 3 * usualWait)) return null;
  const left = Math.round(((1 - p) * dt) / dp);
  return left <= 6 * 3600 ? left : null;
}
