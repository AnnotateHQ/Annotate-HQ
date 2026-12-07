/**
 * The frames a Propagate run goes through, starting from the frame of its
 * shape. On most samples that is every frame of the video. On a sample at a
 * reduced frame rate it is only the frames the sample keeps, and the frames
 * back and forward are counted in kept frames. Going through every video frame
 * there would be many times the work (thirty times at 1 fps out of 30), and
 * the frame limit would cover a much shorter stretch of time. Track goes
 * through the sample's kept frames in the same way.
 */
export interface PropagationStretch {
  /** The frame of the shape the run starts from. */
  from: number;
  /** How many frames to go back and forward from `from` (kept frames on a
   *  reduced sample). */
  before: number;
  after: number;
  /** The first and last frame the run may go through (the sample, or its clip). */
  lo: number;
  hi: number;
  /** The frames a sample at a reduced frame rate keeps, else null. */
  kept: readonly number[] | null;
  /** On a reduced sample, go through every video frame between the first and
   *  the last kept frame of the stretch, not only the kept ones (the
   *  FramesChoice setting). `before` and `after` still count kept frames. */
  everyFrame?: boolean;
}

/** The frames the run goes through, in order, including the shape's own frame. */
export function propagationFrames(s: PropagationStretch): number[] {
  if (!s.kept) {
    const start = Math.max(s.lo, s.from - s.before);
    const end = Math.max(s.from, Math.min(s.hi, s.from + s.after));
    const out: number[] = [];
    for (let f = start; f <= end; f++) out.push(f);
    return out;
  }
  const inside = s.kept.filter((f) => f >= s.lo && f <= s.hi && f !== s.from);
  // The shape's frame is one of them, as shapes are drawn on kept frames only.
  inside.push(s.from);
  inside.sort((a, b) => a - b);
  const at = inside.indexOf(s.from);
  const own = inside.slice(Math.max(0, at - s.before), at + s.after + 1);
  if (!s.everyFrame) return own;
  const out: number[] = [];
  for (let f = own[0]!; f <= own[own.length - 1]!; f++) out.push(f);
  return out;
}

/** How many frames lie before and after the shape's frame within the stretch
 *  (kept frames only, on a reduced sample). These are the largest values
 *  `before` and `after` can usefully take. */
export function framesAround(s: Pick<PropagationStretch, 'from' | 'lo' | 'hi' | 'kept'>): {
  back: number;
  forward: number;
} {
  if (!s.kept) return { back: Math.max(0, s.from - s.lo), forward: Math.max(0, s.hi - s.from) };
  let back = 0;
  let forward = 0;
  for (const f of s.kept) {
    if (f >= s.lo && f < s.from) back++;
    else if (f > s.from && f <= s.hi) forward++;
  }
  return { back, forward };
}
