/** A stretch of frames marked on a label's row of the timeline. */
export interface TimelineRange {
  start: number;
  end: number;
  isOtherUser: boolean;
  /** Which horizontal lane of the label's row this belongs in: see `laneOf`. */
  lane: number;
}

/**
 * ``ranges`` with the ranges that overlap in the same lane, and are drawn the
 * same way, merged into one: fifty boxes on a frame make one mark. The timeline
 * repaints its marks on every frame step, and without merging, a detector's
 * 100,000 boxes would mean 100,000 rectangles per step. Stretches that only
 * touch stay apart, so two events end to end still show as two.
 */
export function mergeOverlaps(ranges: TimelineRange[]): TimelineRange[] {
  const groups = new Map<string, TimelineRange[]>();
  for (const r of ranges) {
    const key = `${r.lane}:${r.isOtherUser}`;
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  const out: TimelineRange[] = [];
  for (const list of groups.values()) {
    list.sort((a, b) => a.start - b.start || a.end - b.end);
    let current: TimelineRange | null = null;
    for (const r of list) {
      if (current && r.start <= current.end) {
        if (r.end > current.end) current.end = r.end;
      } else {
        current = { ...r };
        out.push(current);
      }
    }
  }
  return out;
}
