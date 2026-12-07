/**
 * The frame-to-pixel mapping of the editor timeline. Painting and click
 * handling both use these two functions, so a painted mark and a click on it
 * always map to the same frame. With different formulas (dividing the track by
 * `winFrames` for painting but by `winFrames - 1` for clicks), every mark in
 * the right half of the window would map back one frame short, and a click on
 * an issue tick would land on the frame before it, where the issue's region
 * box is not drawn.
 *
 * The model: the track is `winFrames` equal cells, and frame f owns the cell
 * that starts at frameToX(f). A click anywhere inside a cell selects that
 * cell's frame (floor, not round).
 */

export interface TimelineWindow {
  /** Width of the label gutter on the left, in px. */
  labelWidth: number;
  /** Width of the frame track (total width minus the gutter), in px. */
  trackWidth: number;
  /** First frame of the navigable window. */
  winStart: number;
  /** Number of frames in the window (>= 1). */
  winFrames: number;
}

/** Left edge of frame f's cell, in canvas x. */
export function frameToX(f: number, w: TimelineWindow): number {
  return w.labelWidth + (f - w.winStart) * (w.trackWidth / w.winFrames);
}

/** The frame whose cell contains canvas x; null in the label gutter. */
export function xToFrame(x: number, w: TimelineWindow): number | null {
  if (x < w.labelWidth) return null;
  if (w.trackWidth <= 0) return w.winStart;
  // The epsilon absorbs floating-point error at exact cell edges: d·cw/cw can
  // come out slightly under d and floor into the previous cell, which would put
  // a click on a frame's painted left edge one frame off.
  const cell = Math.floor((x - w.labelWidth) / (w.trackWidth / w.winFrames) + 1e-6);
  return w.winStart + Math.max(0, Math.min(w.winFrames - 1, cell));
}
