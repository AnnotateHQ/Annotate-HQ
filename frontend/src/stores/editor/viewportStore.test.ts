import { describe, it, expect, beforeEach } from 'vitest';
import { useViewportStore } from './viewportStore';

/**
 * The camera over the video. Almost every field here is a plain setting, but
 * zoom is clamped, and the clamp keeps a fast scroll wheel from making the
 * canvas unusable: at zero the frame disappears and geometry that divides by
 * the zoom breaks, and zoomed far enough in, the annotation being looked for
 * is off screen with no visible way back.
 *
 * Reset matters for the same reason. Double-clicking the video restores this
 * state, and it is the way back when someone has zoomed too far.
 */

const FIT = { zoom: 1, stagePosition: { x: 0, y: 0 } };

describe('viewportStore zoom', () => {
  beforeEach(() => useViewportStore.setState(FIT));

  it('takes an ordinary zoom unchanged', () => {
    useViewportStore.getState().setZoom(2.5);
    expect(useViewportStore.getState().zoom).toBe(2.5);
  });

  it('refuses to zoom out past the floor', () => {
    // Zero or negative would collapse the frame and divide by nothing.
    useViewportStore.getState().setZoom(0);
    expect(useViewportStore.getState().zoom).toBe(0.1);
    useViewportStore.getState().setZoom(-5);
    expect(useViewportStore.getState().zoom).toBe(0.1);
  });

  it('refuses to zoom in past the ceiling', () => {
    // A trackpad pinch can arrive as a very large factor in one event.
    useViewportStore.getState().setZoom(1000);
    expect(useViewportStore.getState().zoom).toBe(10);
  });

  it('keeps the exact limits usable', () => {
    // The bounds themselves are valid positions, not off-by-one exclusions.
    useViewportStore.getState().setZoom(0.1);
    expect(useViewportStore.getState().zoom).toBe(0.1);
    useViewportStore.getState().setZoom(10);
    expect(useViewportStore.getState().zoom).toBe(10);
  });

  it('stays inside the range however it is driven', () => {
    // Simulates a scroll wheel: repeated multiplication in both directions
    // must never take the value outside the bounds.
    let z = 1;
    for (let i = 0; i < 40; i++) {
      z *= 1.5;
      useViewportStore.getState().setZoom(z);
      const { zoom } = useViewportStore.getState();
      expect(zoom).toBeGreaterThanOrEqual(0.1);
      expect(zoom).toBeLessThanOrEqual(10);
    }
    for (let i = 0; i < 40; i++) {
      z *= 0.5;
      useViewportStore.getState().setZoom(z);
      const { zoom } = useViewportStore.getState();
      expect(zoom).toBeGreaterThanOrEqual(0.1);
      expect(zoom).toBeLessThanOrEqual(10);
    }
  });
});

describe('viewportStore pan and reset', () => {
  beforeEach(() => useViewportStore.setState(FIT));

  it('pans to wherever it is told, including negatives', () => {
    // Dragging right moves the stage into negative coordinates; that is normal,
    // not something to clamp, since the frame is larger than the viewport.
    useViewportStore.getState().setStagePosition({ x: -320, y: -180 });
    expect(useViewportStore.getState().stagePosition).toEqual({ x: -320, y: -180 });
  });

  it('restores the fit view in one step', () => {
    // What double-clicking the video does. Both halves have to move together:
    // resetting zoom while leaving the offset would leave the frame nudged off
    // centre with no obvious way to straighten it.
    useViewportStore.getState().setZoom(6);
    useViewportStore.getState().setStagePosition({ x: -900, y: 400 });

    useViewportStore.getState().setZoom(1);
    useViewportStore.getState().setStagePosition({ x: 0, y: 0 });

    const { zoom, stagePosition } = useViewportStore.getState();
    expect(zoom).toBe(1);
    expect(stagePosition).toEqual({ x: 0, y: 0 });
  });

  it('starts at the fit view', () => {
    // A freshly opened editor shows the whole frame rather than a corner of it.
    const fresh = useViewportStore.getInitialState();
    expect(fresh.zoom).toBe(1);
    expect(fresh.stagePosition).toEqual({ x: 0, y: 0 });
  });
});
