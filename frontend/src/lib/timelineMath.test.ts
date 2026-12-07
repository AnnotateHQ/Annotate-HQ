import { describe, it, expect } from 'vitest';
import { frameToX, xToFrame, type TimelineWindow } from './timelineMath';

const win = (over: Partial<TimelineWindow> = {}): TimelineWindow => ({
  labelWidth: 100,
  trackWidth: 900,
  winStart: 0,
  winFrames: 150,
  ...over,
});

describe('timeline frame↔pixel mapping', () => {
  it('round-trips every frame in the window, not just the left half', () => {
    // Painting and clicks must use the same cell width. Dividing by winFrames
    // for one and winFrames - 1 for the other maps frames past the midpoint one
    // short, so an issue tick at frame 120 of 150 would select 119.
    for (const w of [
      win(),
      win({ winFrames: 1 }),
      win({ winFrames: 2 }),
      win({ winStart: 200, winFrames: 201 }),
      win({ trackWidth: 613, winFrames: 97 }), // odd sizes, fractional cells
    ]) {
      for (let f = w.winStart; f < w.winStart + w.winFrames; f++) {
        expect(xToFrame(frameToX(f, w), w)).toBe(f);
      }
    }
  });

  it('selects the same frame anywhere inside its painted cell', () => {
    const w = win();
    const cellWidth = w.trackWidth / w.winFrames;
    for (const f of [0, 74, 75, 120, 149]) {
      const left = frameToX(f, w);
      expect(xToFrame(left, w)).toBe(f);
      expect(xToFrame(left + cellWidth * 0.5, w)).toBe(f);
      expect(xToFrame(left + cellWidth * 0.99, w)).toBe(f);
    }
  });

  it('hits the 2px issue tick exactly', () => {
    // Ticks are drawn at frameToX(f)-1 with width 2; both pixels must map back
    // to f... except the one pixel that genuinely lies in the previous cell.
    const w = win();
    const f = 120;
    const tick = frameToX(f, w) - 1;
    expect(xToFrame(tick + 1, w)).toBe(f);
    expect(xToFrame(tick + 2, w)).toBe(f);
  });

  it('clamps clicks past either end of the track to the window', () => {
    const w = win({ winStart: 10, winFrames: 20 });
    expect(xToFrame(w.labelWidth + w.trackWidth + 50, w)).toBe(29);
    expect(xToFrame(w.labelWidth, w)).toBe(10);
  });

  it('returns null in the label gutter', () => {
    expect(xToFrame(50, win())).toBeNull();
  });

  it('degrades to the window start when the track has no width yet', () => {
    expect(xToFrame(150, win({ trackWidth: 0, winStart: 7 }))).toBe(7);
  });
});
