import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import FrameTimeline from './FrameTimeline';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import type { Label } from '../../api/labels';

// jsdom does not render canvas drawings, so these tests only check the elements
// around the canvas.
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  useAnnotationStore.setState({ annotations: [] });
  usePlaybackStore.setState({ totalFrames: 600, currentFrame: 0 });
});

const labels = (n: number) =>
  Array.from(
    { length: n },
    (_, i) => ({ id: `l${i}`, name: `Label ${i}`, color: '#22c55e' }) as unknown as Label,
  );

/**
 * One row per label, in a box that stops growing after a few rows and scrolls,
 * so that many labels cannot push the video above it down to a thin strip.
 */
describe('FrameTimeline height', () => {
  it('caps the label rows at a few rows (fewer on a short screen) and scrolls the rest', () => {
    const { container } = render(<FrameTimeline allLabels={labels(30)} />);
    const box = container.firstElementChild as HTMLElement;
    expect(box.getAttribute('style')).toMatch(/max-height:\s*min\(8\.75rem,\s*18vh\)/);
    expect(box.className).toMatch(/overflow-y-auto/);
    // Every row is still there, inside: 30 rows of 20 px.
    const rows = box.firstElementChild as HTMLElement;
    expect(rows.style.height).toBe('600px');
  });

  it('stays one row tall with no labels', () => {
    const { container } = render(<FrameTimeline allLabels={[]} />);
    const rows = (container.firstElementChild as HTMLElement).firstElementChild as HTMLElement;
    expect(rows.style.height).toBe('20px');
  });
});

// Long label names are cut short on the canvas (50 labels named "Instrument
// class NN" would all show as "Instrument c…"), so each cut name gets a tooltip.
describe('FrameTimeline label names', () => {
  it('shows the full name of a cut-short label on hover, over its row', () => {
    const named = [
      { id: 'a', name: 'Instrument class 01', color: '#22c55e' },
      { id: 'b', name: 'Hook', color: '#22c55e' },
      { id: 'c', name: 'Instrument class 02', color: '#22c55e' },
    ] as unknown as Label[];
    const { container } = render(<FrameTimeline allLabels={named} />);
    const tips = [...container.querySelectorAll<HTMLElement>('[title]')];
    expect(tips.map((t) => t.title)).toEqual(['Instrument class 01', 'Instrument class 02']);
    expect(tips.map((t) => t.style.top)).toEqual(['0px', '40px']);
    expect(tips[0]!.style.width).toBe('100px');
  });
});

/** The clips of a sample lie side by side, and a click lands on the frame under it. */
describe('FrameTimeline on a sample of clips', () => {
  afterEach(() => {
    usePlaybackStore.setState({ clips: null, rangeStart: 0, rangeEnd: null });
  });

  it('takes a click to the frame of the clip drawn there', () => {
    usePlaybackStore.setState({
      totalFrames: 1000,
      rangeStart: 100,
      rangeEnd: 449,
      currentFrame: 100,
      clips: [
        [100, 149],
        [400, 449],
      ],
    });
    const { container } = render(<FrameTimeline allLabels={[]} />);
    const track = (container.firstElementChild as HTMLElement).firstElementChild as HTMLElement;
    track.setPointerCapture = () => {};
    // 100 frames over the 200 px right of the 100 px label column.
    fireEvent.pointerDown(track, { clientX: 250, pointerId: 1 });
    expect(usePlaybackStore.getState().currentFrame).toBe(425);
    fireEvent.pointerUp(track);
    fireEvent.pointerDown(track, { clientX: 110, pointerId: 1 });
    expect(usePlaybackStore.getState().currentFrame).toBe(105);
  });
});

describe('FrameTimeline while the video plays', () => {
  afterEach(() => {
    usePlaybackStore.setState({ clips: null, rangeStart: 0, rangeEnd: null, isPlaying: false });
  });

  it('stops the video on the frame clicked', () => {
    usePlaybackStore.setState({
      totalFrames: 1000,
      rangeStart: 100,
      rangeEnd: 449,
      currentFrame: 120,
      isPlaying: true,
      clips: [
        [100, 149],
        [400, 449],
      ],
    });
    const { container } = render(<FrameTimeline allLabels={[]} />);
    const track = (container.firstElementChild as HTMLElement).firstElementChild as HTMLElement;
    track.setPointerCapture = () => {};
    fireEvent.pointerDown(track, { clientX: 250, pointerId: 1 });
    expect(usePlaybackStore.getState().isPlaying).toBe(false);
    expect(usePlaybackStore.getState().currentFrame).toBe(425);
  });
});

/**
 * On a wide screen the root font size grows (see index.css), and the rest of the
 * editor grows with it because it is sized in rem. The canvas draws in plain
 * pixels, so the timeline scales its rows by the root font size itself.
 */
describe('FrameTimeline on a wide screen', () => {
  afterEach(() => {
    document.documentElement.style.fontSize = '';
  });

  it('grows its rows with the root font size', () => {
    document.documentElement.style.fontSize = '18.75px';
    const { container } = render(<FrameTimeline allLabels={labels(4)} />);
    const rows = (container.firstElementChild as HTMLElement).firstElementChild as HTMLElement;
    // 20 px rows at 16 px, so round(20 x 18.75 / 16) = 23 px each.
    expect(rows.style.height).toBe('92px');
  });
});

/**
 * While a range is being set up (a propagation, a delete range, a Track run),
 * its From is the frame on screen: a press on the timeline sets its end (To),
 * and only a press on the From line (the playhead) moves the frame on screen.
 */
describe('FrameTimeline with a range being set up', () => {
  // 100 frames over the 200 px right of the 100 px label column: frame f is
  // drawn from x = 100 + 2f to 102 + 2f. The frame on screen is 10, so the
  // From line is at x = 120.
  const track = () => {
    const { container } = render(<FrameTimeline allLabels={[]} />);
    const el = (container.firstElementChild as HTMLElement).firstElementChild as HTMLElement;
    el.setPointerCapture = () => {};
    return el;
  };
  beforeEach(() => {
    usePlaybackStore.setState({ totalFrames: 100, currentFrame: 10 });
  });
  afterEach(() => {
    useEditorUIStore.setState({
      deleteRangePreview: null,
      deleteRangeDragEnd: null,
      propagationPreviewRange: null,
      propagationDragEnd: null,
      trackRangePreview: null,
      trackRangeDragEnd: null,
    });
  });

  it('sets To with a press, and moves it while pressed, leaving the frame on screen', () => {
    useEditorUIStore.setState({ deleteRangePreview: [10, 20] });
    const el = track();
    fireEvent.pointerMove(el, { clientX: 200 });
    expect(el.className).toMatch(/cursor-pointer/);
    expect(el.title).toBe('Click to set To');
    fireEvent.pointerDown(el, { clientX: 161, pointerId: 1 });
    expect(useEditorUIStore.getState().deleteRangeDragEnd).toBe(30);
    fireEvent.pointerMove(el, { clientX: 181 });
    expect(useEditorUIStore.getState().deleteRangeDragEnd).toBe(40);
    fireEvent.pointerUp(el);
    expect(usePlaybackStore.getState().currentFrame).toBe(10);
    // A press in the label column does nothing.
    fireEvent.pointerDown(el, { clientX: 50, pointerId: 1 });
    expect(useEditorUIStore.getState().deleteRangeDragEnd).toBe(40);
  });

  it('moves the frame on screen, and so From, by dragging the From line', () => {
    useEditorUIStore.setState({ deleteRangePreview: [10, 20] });
    const el = track();
    fireEvent.pointerMove(el, { clientX: 121 });
    expect(el.className).toMatch(/cursor-ew-resize/);
    expect(el.title).toBe('Drag to move From');
    fireEvent.pointerDown(el, { clientX: 121, pointerId: 1 });
    expect(usePlaybackStore.getState().currentFrame).toBe(10);
    expect(useEditorUIStore.getState().deleteRangeDragEnd).toBeNull();
    // The line keeps its 1 px from the pointer: at x = 150, the left edge of
    // frame 25.
    fireEvent.pointerMove(el, { clientX: 151 });
    expect(usePlaybackStore.getState().currentFrame).toBe(25);
    // Past the label column, it stops at the first frame.
    fireEvent.pointerMove(el, { clientX: 40 });
    expect(usePlaybackStore.getState().currentFrame).toBe(0);
    expect(useEditorUIStore.getState().deleteRangeDragEnd).toBeNull();
  });

  it('sets the end of a propagation before that of Track', () => {
    useEditorUIStore.setState({ propagationPreviewRange: [10, 30], trackRangePreview: [10, 99] });
    const el = track();
    fireEvent.pointerDown(el, { clientX: 170, pointerId: 1 });
    expect(useEditorUIStore.getState().propagationDragEnd).toBe(35);
    expect(useEditorUIStore.getState().trackRangeDragEnd).toBeNull();
  });

  it('sets the end of a Track run', () => {
    useEditorUIStore.setState({ trackRangePreview: [10, 99] });
    const el = track();
    fireEvent.pointerDown(el, { clientX: 250, pointerId: 1 });
    expect(useEditorUIStore.getState().trackRangeDragEnd).toBe(75);
    expect(usePlaybackStore.getState().currentFrame).toBe(10);
  });

  it('goes to the frame with a press once no range is set up', () => {
    const el = track();
    expect(el.title).toBe('');
    fireEvent.pointerDown(el, { clientX: 250, pointerId: 1 });
    expect(usePlaybackStore.getState().currentFrame).toBe(75);
  });

  // The band was not drawn on a timeline with no label rows, where a press
  // still set the end: the timeline seemed not to answer.
  it('draws the band, and the grip on its From line, on a timeline with no label rows', () => {
    const fills: { style: string; rect: number[] }[] = [];
    const state: Record<string | symbol, unknown> = { fillStyle: '' };
    const ctx = new Proxy(state, {
      get: (t, k) =>
        k === 'fillRect'
          ? (...rect: number[]) => fills.push({ style: String(t.fillStyle), rect })
          : k in t
            ? t[k]
            : () => ({ width: 0 }),
      set: (t, k, v) => {
        t[k] = v;
        return true;
      },
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
    useEditorUIStore.setState({ deleteRangePreview: [10, 20] });
    track();
    expect(fills).toContainEqual({ style: 'rgba(220, 38, 38, 0.16)', rect: [120, 0, 22, 20] });
    const grip = fills.find((f) => f.style === 'rgba(220, 38, 38, 0.85)');
    expect(grip?.rect[0]).toBeCloseTo(116.5);
  });
});

/** A canvas context that records the text drawn on it. */
function recordingContext(texts: string[]) {
  const ctx: Record<string | symbol, unknown> = {};
  return new Proxy(ctx, {
    get: (t, k) => {
      if (k === 'fillText') return (text: string) => texts.push(text);
      if (k === 'measureText') return (text: string) => ({ width: text.length * 6 });
      if (!(k in t)) t[k] = vi.fn();
      return t[k];
    },
    set: (t, k, v) => {
      t[k] = v;
      return true;
    },
  });
}

// "Events" chosen in a workspace with no event label showed every label's
// row, as if nothing had been chosen. It now says there is none.
describe('FrameTimeline with no label of the kind chosen', () => {
  it('says so on the track, and draws no label row', () => {
    const texts: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      recordingContext(texts) as never,
    );
    const { container } = render(
      <FrameTimeline
        allLabels={labels(3)}
        visibleLabelIds={new Set()}
        emptyText="No events defined in the workspace"
      />,
    );
    expect(texts).toContain('No events defined in the workspace');
    expect(texts.some((t) => t.startsWith('Label'))).toBe(false);
    const rows = (container.firstElementChild as HTMLElement).firstElementChild as HTMLElement;
    expect(rows.style.height).toBe('20px');
  });

  it('shows every label when nothing is chosen', () => {
    const texts: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      recordingContext(texts) as never,
    );
    render(<FrameTimeline allLabels={labels(2)} visibleLabelIds={null} emptyText="unused" />);
    expect(texts).toEqual(expect.arrayContaining(['Label 0', 'Label 1']));
    expect(texts).not.toContain('unused');
  });
});
