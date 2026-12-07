/** What the AI service's GPU (or CPU) is doing for the whole platform: counts
 *  only, with no names and no one else's progress. */
export interface GpuUse {
  /** Tracking runs under way or waiting for their turn. */
  tracking: number;
  /** Detection runs under way or waiting for their turn. */
  detection: number;
  /** Models training (0 or 1). */
  training: number;
  /** People who used AI Segment or Propagate in the last 20 seconds. */
  people: number;
}
