import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import ScanViewer, { ScanLoadFailed, ScanOverlay } from './ScanViewer';
import ScanSidePanel from './ScanSidePanel';
import ScanViewsGrid from './ScanViewsGrid';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  useViewportStore,
} from '../../stores/editor';
import { scanWindow, useScanStore } from '../../stores/editor/scanStore';
import { useFrameNaming } from '../../lib/frameNaming';
import { useToastStore } from '../../stores/toastStore';
import { useAuthStore } from '../../stores/authStore';
import type { ScanMeta } from '../../types';

/** 4 slices of 2 rows of 3 columns, head first. */
const META: ScanMeta = {
  version: 1,
  shape: [4, 2, 3],
  spacing: [0.7, 0.7, 2.5],
  origin: [0, 0, 100],
  orientation: 'LPI',
  direction: [1, 0, 0, 0, 1, 0, 0, 0, -1],
  hounsfield: true,
  modality: 'CT',
  description: 'Chest 2.5mm',
  window: { center: 40, width: 400 },
  presets: [
    { name: 'Soft tissue', center: 40, width: 400 },
    { name: 'Lung', center: -600, width: 1500 },
  ],
  range: [-1000, 500],
  notes: [],
};

async function gzipped(values: Int16Array): Promise<Uint8Array> {
  const stream = new Response(new Uint8Array(values.buffer)).body!.pipeThrough(
    new CompressionStream('gzip'),
  );
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const realGetContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext')!;
const filled: { style: string; x: number; y: number; w: number }[] = [];

beforeEach(async () => {
  // jsdom has no canvas drawing, so use a fake context that accepts the
  // pictures and records the shapes' spans.
  filled.length = 0;
  HTMLCanvasElement.prototype.getContext = vi.fn(function () {
    const ctx = {
      fillStyle: '',
      createImageData: (w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
        width: w,
        height: h,
      }),
      putImageData: vi.fn(),
      clearRect: vi.fn(),
      fillRect: (x: number, y: number, w: number) => filled.push({ style: ctx.fillStyle, x, y, w }),
    };
    return ctx;
  }) as unknown as HTMLCanvasElement['getContext'];
  const values = new Int16Array(24).map((_, i) => i * 10 - 100);
  const body = await gzipped(values);
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(body, { status: 200, headers: { 'content-length': String(body.length) } }),
    ),
  );
  localStorage.clear();
  useScanStore.getState().reset();
  // The sample's measurements, which the page loads and clears with the sample.
  useScanStore.getState().loadMeasures(null, [], '[]');
  useAnnotationStore.setState({ annotations: [] });
  useViewportStore.setState({ videoSize: { width: 720, height: 480 } });
  usePlaybackStore.setState({
    currentFrame: 1,
    totalFrames: 4,
    rangeStart: 0,
    rangeEnd: null,
    clips: null,
    videoElement: null,
    pictureShown: false,
    capturing: false,
    isPlaying: false,
  });
});

afterEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', realGetContext);
  vi.unstubAllGlobals();
});

vi.mock('../../api/agreement', () => ({
  getAnnotators: async () => [
    { id: 'ann', full_name: 'Ann' },
    { id: 'bob', full_name: 'Bob' },
  ],
}));

vi.mock('../../api/labels', () => ({
  fetchLabels: async () => [
    { id: 'liver', name: 'Liver', color: '#f00', label_type: 'shape' },
    { id: 'spleen', name: 'Spleen', color: '#0f0', label_type: 'shape' },
  ],
}));

function open(meta: ScanMeta = META) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ScanViewer datasetId="ds1" meta={meta} coordSize={{ width: 720, height: 480 }} />
      <ScanOverlay meta={meta} />
      <ScanSidePanel meta={meta} />
    </QueryClientProvider>,
  );
}

const loaded = () => waitFor(() => expect(usePlaybackStore.getState().videoElement).not.toBeNull());

describe('a CT scan in the editor', () => {
  it('loads the voxels, and the axial canvas stands in for the video element', async () => {
    open();
    expect(screen.getByText(/Loading scan/)).toBeTruthy();
    await loaded();

    const el = usePlaybackStore.getState().videoElement!;
    expect(el).toBe(screen.getByTestId('scan-axial'));
    expect([el.videoWidth, el.videoHeight, el.duration]).toEqual([3, 2, 4]);
    expect(usePlaybackStore.getState().pictureShown).toBe(true);
    expect(useViewportStore.getState().videoSize).toEqual({ width: 720, height: 480 });
    expect(el.currentTime).toBeCloseTo(1.5);
  });

  it('shows what a PACS shows in its corners, counting slices from 1', async () => {
    open();
    await loaded();
    // Frame 1 is the second slice; slice 0 is at 100 mm, each 2.5 mm lower.
    expect(screen.getByTestId('scan-slice-info').textContent).toBe(
      'Slice 2 / 4Position 97.5 mmSpacing 2.5 mm',
    );
    expect(screen.getByTestId('scan-window-info').textContent).toBe('W 400 · L 40');
    expect(screen.getByText('Axial · CT · Chest 2.5mm')).toBeTruthy();
    for (const letter of ['R', 'L', 'A', 'P']) {
      expect(screen.getAllByText(letter).length).toBeGreaterThan(0);
    }
  });

  // Only the spacing between slices is known, so it is shown with its full
  // precision and called spacing, not thickness.
  it('gives the spacing between slices as precisely as it is, and calls it spacing', async () => {
    const thin: ScanMeta = { ...META, spacing: [0.7, 0.7, 0.625] };
    render(
      <>
        <ScanViewer datasetId="ds1" meta={thin} coordSize={{ width: 720, height: 480 }} />
        <ScanOverlay meta={thin} />
      </>,
    );
    await loaded();
    expect(screen.getByTestId('scan-slice-info')).toHaveTextContent('Spacing 0.625 mm');
    act(() => useScanStore.getState().setSlab({ mm: 2, mode: 'mip' }));
    expect(screen.getByTestId('scan-slice-info')).toHaveTextContent('Thickness 1.875 mm MIP');
  });

  it('names frames slices, counted from 1, while a scan is open, and frames after', async () => {
    const view = open();
    await loaded();
    const { result } = renderHook(() => useFrameNaming());
    expect(result.current.Word).toBe('Slice');
    expect(result.current.show(0)).toBe(1);
    expect(result.current.read(1)).toBe(0);
    view.unmount();
    const after = renderHook(() => useFrameNaming());
    expect(after.result.current.Word).toBe('Frame');
    expect(after.result.current.show(0)).toBe(0);
  });

  it('follows the frame the editor moves to', async () => {
    open();
    await loaded();
    act(() => usePlaybackStore.getState().setCurrentFrame(3));
    expect(usePlaybackStore.getState().videoElement!.currentTime).toBeCloseTo(3.5);
  });

  it('changes the window from a preset, and remembers it for the next visit', async () => {
    const view = open();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Lung' }));
    expect(useScanStore.getState().window).toEqual({ center: -600, width: 1500 });
    // The window is sent with Track and Detect runs, which draw the slices on the server.
    expect(scanWindow()).toEqual({ scan_window: { center: -600, width: 1500 } });
    view.unmount();
    expect(scanWindow()).toEqual({});
    open();
    await loaded();
    expect(useScanStore.getState().window).toEqual({ center: -600, width: 1500 });
  });

  it('moves to the slice and column clicked on the coronal view (head at the top)', async () => {
    open();
    await loaded();
    const view = screen.getByTestId('scan-coronal');
    const canvas = view.querySelector('canvas')!;
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }) as DOMRect;
    // The top row of the coronal view is the first slice, the highest.
    fireEvent.pointerDown(view, { button: 0, clientX: 250, clientY: 10 });
    expect(usePlaybackStore.getState().currentFrame).toBe(0);
    expect(useScanStore.getState().cross.x).toBe(2);
    fireEvent.pointerDown(view, { button: 0, clientX: 10, clientY: 390 });
    expect(usePlaybackStore.getState().currentFrame).toBe(3);
  });

  // AI Segment works only on the axial view, so a click on a side view with it
  // moves the slice and tells the user.
  it('says AI Segment works on the axial view when a side view is clicked with it', async () => {
    useToastStore.setState({ toasts: [] });
    useEditorUIStore.setState({ activeTool: 'ai_tools' });
    try {
      open();
      await loaded();
      const view = screen.getByTestId('scan-sagittal');
      view.querySelector('canvas')!.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }) as DOMRect;
      fireEvent.pointerDown(view, { button: 0, clientX: 10, clientY: 390 });
      expect(usePlaybackStore.getState().currentFrame).toBe(3);
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
        'AI Segment works on the axial view. It now shows the slice you clicked.',
      ]);
    } finally {
      useEditorUIStore.setState({ activeTool: 'select' });
    }
  });

  it('shows the shapes where they cut the coronal view', async () => {
    useAnnotationStore.setState({
      annotations: [
        {
          id: 'a1',
          labelId: 'l1',
          labelName: 'Lung',
          labelColor: '#38bdf8',
          frameNumber: 2,
          type: 'polygon',
          // Annotation space 720 x 480 over 3 x 2 voxels: 240 units per voxel.
          geometry: [
            [0, 0],
            [480, 0],
            [480, 480],
            [0, 480],
          ],
          source: 'manual',
          visible: true,
        } as never,
      ],
    });
    open();
    await loaded();
    // The coronal plane through row 1 crosses the shape on slice 2, columns 0-1.
    await waitFor(() => expect(filled).toContainEqual({ style: '#38bdf8', x: 0, y: 2, w: 2 }));
  });

  it('folds away, and stays folded', async () => {
    open();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Hide the scan controls' }));
    expect(screen.queryByTestId('scan-coronal')).toBeNull();
    expect(localStorage.getItem('annotatehq.scanPanelFolded')).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'Show the scan controls' }));
    expect(screen.getByTestId('scan-coronal')).toBeTruthy();
  });

  // As in a PACS viewer, the view last clicked or scrolled has an outline, and
  // the arrow keys move through it (useEditorShortcuts).
  it('marks the side view last clicked or scrolled, and gives the keys back to the axial view when it goes', async () => {
    open();
    await loaded();
    expect(useScanStore.getState().activeView).toBe('axial');
    const coronal = screen.getByTestId('scan-coronal');
    coronal.querySelector('canvas')!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }) as DOMRect;
    fireEvent.pointerDown(coronal, { button: 0, clientX: 10, clientY: 10 });
    expect(useScanStore.getState().activeView).toBe('coronal');
    expect(screen.getByTestId('scan-coronal-active')).toBeTruthy();
    expect(screen.queryByTestId('scan-sagittal-active')).toBeNull();
    // A notch of the wheel over the sagittal view moves it one column and makes it the view in use.
    useScanStore.getState().setCross({ x: 0, y: 0 });
    fireEvent.wheel(screen.getByTestId('scan-sagittal'), { deltaY: 100 });
    expect(useScanStore.getState().activeView).toBe('sagittal');
    expect(useScanStore.getState().cross.x).toBe(1);
    expect(screen.getByTestId('scan-sagittal-active')).toBeTruthy();
    expect(screen.queryByTestId('scan-coronal-active')).toBeNull();
    // Folding the panel removes the side views: the keys go back to the axial view.
    fireEvent.click(screen.getByRole('button', { name: 'Hide the scan controls' }));
    expect(useScanStore.getState().activeView).toBe('axial');
  });

  it('grows wider when its left edge is dragged left, and remembers the width', async () => {
    // jsdom's window is 1024 wide: the panel may take 60% of it, 614 px.
    const view = open();
    await loaded();
    const edge = screen.getByRole('separator', { name: 'Width of the side views' });
    const panel = edge.parentElement!;
    // 460 px by default.
    expect(panel.style.width).toBe('460px');
    fireEvent.pointerDown(edge, { button: 0, clientX: 600 });
    fireEvent.pointerMove(window, { clientX: 500 });
    fireEvent.pointerUp(window);
    expect(panel.style.width).toBe('560px');
    expect(localStorage.getItem('annotatehq.scanPanelWidth')).toBe('560');
    // Never more than 60% of the window, and never below the minimum width.
    fireEvent.pointerDown(edge, { button: 0, clientX: 600 });
    fireEvent.pointerMove(window, { clientX: 0 });
    fireEvent.pointerUp(window);
    expect(panel.style.width).toBe('614px');
    fireEvent.keyDown(edge, { key: 'ArrowRight' });
    expect(panel.style.width).toBe('590px');
    view.unmount();
    open();
    await loaded();
    expect(
      screen.getByRole('separator', { name: 'Width of the side views' }).parentElement!.style.width,
    ).toBe('590px');
  });

  // The panel takes at most its share of the room it shares with the axial view,
  // not 60% of the whole window, so with a tool panel open on a 1280 px screen
  // the axial view still keeps the larger part.
  it('takes at most its share of the room it has with the axial view, and gives it back', () => {
    // The editor's row: the axial view's area, then the panel's slot.
    let areaLeft = 48 + 288; // toolbar and a tool panel open
    const slotRight = 1280 - 300; // the right sidebar
    const row = (
      <QueryClientProvider client={new QueryClient()}>
        <div>
          <div data-axial-area />
          <aside>
            <ScanSidePanel meta={META} />
          </aside>
        </div>
      </QueryClientProvider>
    );
    const rect = (left: number, right: number) => new DOMRect(left, 0, right - left, 600);
    const measured = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-axial-area')) return rect(areaLeft, areaLeft + 100);
        if (this.tagName === 'ASIDE') return rect(slotRight - 100, slotRight);
        return Element.prototype.getBoundingClientRect.call(this);
      });
    onTestFinished(() => measured.mockRestore());
    const panel = () =>
      screen.getByRole('separator', { name: 'Width of the side views' }).parentElement!;
    const view = render(row);
    // 644 px of room: half of it beside the axial view, not 460 px.
    expect(panel().style.width).toBe('322px');
    // "Three views": the controls take a third, and never less than the minimum width.
    act(() => useScanStore.getState().setLayout('row'));
    expect(panel().style.width).toBe('224px');
    view.unmount();
    // The tool panel closed: 932 px of room, the width chosen comes back.
    areaLeft = 48;
    act(() => useScanStore.getState().setLayout('side'));
    render(row);
    expect(panel().style.width).toBe('460px');
    act(() => useScanStore.getState().setLayout('row'));
    expect(panel().style.width).toBe('300px');
  });

  // The window boxes refuse letters such as E (which would make "1250e"), and
  // Enter and Escape give the keys back to the editor.
  it('gives the keys back from the window boxes, and takes no letter into them', async () => {
    open();
    await loaded();
    for (const name of ['Centre', 'Width']) {
      const box = screen.getByLabelText(name);
      box.focus();
      // The box refuses E and gives up focus, so the next key press goes to the editor.
      expect(fireEvent.keyDown(box, { key: 'e' })).toBe(false);
      expect(document.activeElement).not.toBe(box);
      box.focus();
      expect(fireEvent.keyDown(box, { key: '5' })).toBe(true);
      expect(fireEvent.keyDown(box, { key: '-' })).toBe(true);
      expect(document.activeElement).toBe(box);
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(document.activeElement).not.toBe(box);
      box.focus();
      fireEvent.keyDown(box, { key: 'Escape' });
      expect(document.activeElement).not.toBe(box);
    }
    expect(useScanStore.getState().window).toEqual({ center: 40, width: 400 });
  });

  // A scan whose values are not whole numbers (here 0 to 1) is stored scaled,
  // but its window and boxes show the real values.
  it('shows a scan stored scaled in its real values, and takes them typed', async () => {
    const scaled: ScanMeta = {
      ...META,
      hounsfield: false,
      modality: null,
      presets: [],
      window: { center: 16000, width: 32000 },
      range: [0, 32000],
      scale: { slope: 1 / 32000, intercept: 0 },
    };
    open(scaled);
    await loaded();
    useScanStore.getState().setWindow({ center: 16000, width: 32000 });
    await waitFor(() =>
      expect(screen.getByTestId('scan-window-info').textContent).toBe('W 1 · L 0.5'),
    );
    expect(screen.getByLabelText('Centre')).toHaveValue(0.5);
    expect(screen.getByLabelText('Width')).toHaveValue(1);
    fireEvent.change(screen.getByLabelText('Centre'), { target: { value: '0.25' } });
    expect(useScanStore.getState().window).toEqual({ center: 8000, width: 32000 });
  });

  // The window boxes accept a value typed in full: an emptied Width does not
  // turn into 1 at once, and "-500" can be typed in Centre.
  it('lets the window values be typed again, a negative centre too', async () => {
    open();
    await loaded();
    const width = screen.getByLabelText('Width');
    const centre = screen.getByLabelText('Centre');
    width.focus();
    fireEvent.change(width, { target: { value: '' } });
    expect(useScanStore.getState().window.width).toBe(400);
    expect(width).toHaveValue(null);
    fireEvent.change(width, { target: { value: '250' } });
    expect(useScanStore.getState().window.width).toBe(250);
    // A width under 1 is not accepted; when the box loses focus, it shows the
    // window's width again.
    fireEvent.change(width, { target: { value: '0' } });
    expect(useScanStore.getState().window.width).toBe(250);
    fireEvent.blur(width);
    expect(width).toHaveValue(250);
    centre.focus();
    // A number box reports a lone "-" as empty: the window stays as it is, and
    // the box keeps the text.
    fireEvent.change(centre, { target: { value: '' } });
    expect(useScanStore.getState().window.center).toBe(40);
    expect(centre).toHaveValue(null);
    fireEvent.change(centre, { target: { value: '-500' } });
    expect(useScanStore.getState().window).toEqual({ center: -500, width: 250 });
    fireEvent.blur(centre);
    expect(centre).toHaveValue(-500);
    // A preset still shows in the boxes.
    fireEvent.click(screen.getByRole('button', { name: 'Lung' }));
    expect(centre).toHaveValue(-600);
    expect(width).toHaveValue(1500);
  });

  it('offers only the thicknesses the scan can show, named by what they give', async () => {
    open();
    await loaded();
    // Slices of 2.5 mm: 3 mm is one slice, 5 mm three, 10 mm five, 20 mm nine.
    const list = screen.getByRole('combobox', { name: 'Thickness' });
    expect([...list.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'One slice',
      '7.5 mm',
      '12.5 mm',
      '22.5 mm',
    ]);
    expect(screen.queryByRole('button', { name: 'MIP' })).toBeNull();
    // The list is styled by the page (dark in every browser), because WebKit
    // would otherwise show white text on its own white box.
    expect(list).toHaveClass('select-dark');
    fireEvent.change(list, { target: { value: '5' } });
    expect(screen.getByTestId('scan-slice-info')).toHaveTextContent('Thickness 7.5 mm MIP');
    expect(screen.getByRole('button', { name: 'MIP' })).toBeInTheDocument();
  });

  it('offers the radiology windows, liver and mediastinum among them', async () => {
    open();
    await loaded();
    for (const name of ['Soft tissue', 'Liver', 'Mediastinum', 'Lung', 'Bone', 'Brain']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Liver' }));
    expect(useScanStore.getState().window).toEqual({ center: 60, width: 160 });
  });

  it('measures a length in mm with Shift+drag, and Escape leaves it', async () => {
    open();
    await loaded();
    const canvas = screen.getByTestId('scan-axial');
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200 }) as DOMRect;
    const at = (x: number, y: number, extra: object = {}) => ({
      clientX: x,
      clientY: y,
      bubbles: true,
      ...extra,
    });
    act(() => {
      canvas.dispatchEvent(
        new PointerEvent('pointerdown', at(0, 0, { button: 0, shiftKey: true })),
      );
      window.dispatchEvent(new PointerEvent('pointermove', at(300, 200)));
      window.dispatchEvent(new PointerEvent('pointerup', at(300, 200)));
    });
    // 3 x 2 voxels of 0.7 mm: hypot(2.1, 1.4) = 2.5 mm.
    expect(useScanStore.getState().measures).toEqual([
      expect.objectContaining({ kind: 'length', z: 1, a: [0, 0], b: [3, 2] }),
    ]);
    expect((await screen.findAllByText(/2\.5 mm/)).length).toBeGreaterThan(0);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(useScanStore.getState().measures).toHaveLength(1);
  });

  // A length's figure goes past the end of its line, so it never sits on a
  // vertical line.
  it("puts a length's figure past the end of its line", async () => {
    open();
    await loaded();
    const canvas = screen.getByTestId('scan-axial');
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200 }) as DOMRect;
    // 100 px per voxel; slice 2 (frame 1) is shown.
    const figure = (a: [number, number], b: [number, number]) => {
      act(() => useScanStore.setState({ measures: [{ id: 'm', kind: 'length', z: 1, a, b }] }));
      const text = screen.getByTestId('scan-measures').querySelector('text')!;
      const at = (name: string) => Math.round(Number(text.getAttribute(name)));
      return [at('x'), at('y'), text.getAttribute('text-anchor')];
    };
    // Down: under its lower end, centred; up: over its upper end.
    expect(figure([1.5, 0.2], [1.5, 1.8])).toEqual([150, 196, 'middle']);
    expect(figure([1.5, 1.8], [1.5, 0.2])).toEqual([150, 12, 'middle']);
    // Across: beside its end, on the far side.
    expect(figure([0.2, 1], [2.8, 1])).toEqual([288, 104, 'start']);
    expect(figure([2.8, 1], [0.2, 1])).toEqual([12, 104, 'end']);
  });

  it('measures an ellipse and an angle with the measuring tools', async () => {
    open();
    await loaded();
    const canvas = screen.getByTestId('scan-axial');
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200 }) as DOMRect;
    const at = (x: number, y: number, extra: object = {}) => ({
      clientX: x,
      clientY: y,
      bubbles: true,
      ...extra,
    });
    fireEvent.click(screen.getByRole('button', { name: /Ellipse/ }));
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', at(0, 0, { button: 0 })));
      window.dispatchEvent(new PointerEvent('pointermove', at(300, 200)));
      window.dispatchEvent(new PointerEvent('pointerup', at(300, 200)));
    });
    expect(useScanStore.getState().measures).toEqual([
      expect.objectContaining({ kind: 'ellipse', z: 1, a: [0, 0], b: [3, 2] }),
    ]);
    // Slice 1 has values -40 to 10 (x 0..2, y 0..1), and the ellipse covers all six voxels.
    expect((await screen.findAllByText(/Mean -15 HU/)).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: /Angle/ }));
    act(() => {
      for (const [x, y] of [
        [150, 0],
        [0, 0],
        [0, 100],
      ] as const)
        canvas.dispatchEvent(new PointerEvent('pointerdown', at(x, y, { button: 0 })));
    });
    expect(useScanStore.getState().measures[1]).toEqual(
      expect.objectContaining({ kind: 'angle', a: [1.5, 0], vertex: [0, 0], b: [0, 1] }),
    );
    expect((await screen.findAllByText(/90\.0°/)).length).toBeGreaterThan(0);
  });

  // On a scan stored scaled, the measurement list shows real values, as the
  // figure on the image does.
  it('lists an ellipse of a scan stored scaled in its real values', async () => {
    open({
      ...META,
      hounsfield: false,
      modality: null,
      presets: [],
      range: [-100, 130],
      scale: { slope: 2, intercept: 1000 },
    });
    await loaded();
    const canvas = screen.getByTestId('scan-axial');
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200 }) as DOMRect;
    fireEvent.click(screen.getByRole('button', { name: /Ellipse/ }));
    act(() => {
      canvas.dispatchEvent(
        new PointerEvent('pointerdown', { clientX: 0, clientY: 0, button: 0, bubbles: true }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 300, clientY: 200, bubbles: true }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 300, clientY: 200, bubbles: true }),
      );
    });
    // Slice 1 has stored values -40 to 10, which are 920 to 1020 real, a mean of 970.
    const list = await screen.findByRole('list', { name: 'Measurements' });
    await waitFor(() => expect(list).toHaveTextContent(/Slice 2 Mean 970 ± \d+, /));
    expect(list).not.toHaveTextContent('Mean -15');
  });

  // Escape leaves a measuring tool as it leaves the other tools: the tool is
  // turned off, the measurement in progress is dropped and the others stay.
  it('turns the measuring tool off with Escape and keeps the measurements', async () => {
    open();
    await loaded();
    const canvas = screen.getByTestId('scan-axial');
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200 }) as DOMRect;
    act(() =>
      useScanStore
        .getState()
        .addMeasure({ id: 'kept', kind: 'length', z: 1, a: [0, 0], b: [1, 1] }),
    );
    const ellipse = screen.getByRole('button', { name: /Ellipse/ });
    fireEvent.click(ellipse);
    expect(ellipse).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Drag a box: mean, spread and area')).toBeInTheDocument();
    // Escape in a text box over the editor belongs to the box: the tool stays on.
    fireEvent.keyDown(screen.getByLabelText('Width'), { key: 'Escape' });
    expect(useScanStore.getState().measureTool).toBe('ellipse');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(useScanStore.getState().measureTool).toBeNull();
    expect(ellipse).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText('Drag a box: mean, spread and area')).not.toBeInTheDocument();
    expect(useScanStore.getState().measures.map((x) => x.id)).toEqual(['kept']);

    // An angle half drawn is dropped with the tool.
    fireEvent.click(screen.getByRole('button', { name: /Angle/ }));
    fireEvent.pointerDown(canvas, { button: 0, clientX: 0, clientY: 0, bubbles: true });
    expect(useScanStore.getState().draft).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(useScanStore.getState().draft).toBeNull();
    expect(useScanStore.getState().measureTool).toBeNull();
    expect(useScanStore.getState().measures.map((x) => x.id)).toEqual(['kept']);
  });

  // Voxel (z, y, x) holds (z * 6 + y * 3 + x) * 10 - 100.
  it('shows the value under the mouse at the bottom left of the axial view', async () => {
    open();
    await loaded();
    const canvas = screen.getByTestId('scan-axial');
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200 }) as DOMRect;
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 250, clientY: 150 }));
    });
    expect(screen.getByTestId('scan-axial-value')).toHaveTextContent('x 3, y 2: 10 HU');
    expect(screen.getByTestId('scan-slice-info')).toContainElement(
      screen.getByTestId('scan-axial-value'),
    );
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 400, clientY: 150 }));
    });
    expect(screen.queryByTestId('scan-axial-value')).toBeNull();
  });

  it('shows the value under the mouse on each side view, with its slice', async () => {
    useScanStore.getState().setLayout('side');
    open();
    await loaded();
    act(() => useScanStore.getState().setCross({ x: 0, y: 1 }));
    const coronal = screen.getByTestId('scan-coronal');
    coronal.querySelector('canvas')!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }) as DOMRect;
    fireEvent.pointerMove(coronal, { clientX: 250, clientY: 350 });
    expect(screen.getByTestId('scan-coronal-value')).toHaveTextContent('x 3, slice 4: 130 HU');
    // Under the picture, not on it: the side views are small.
    expect(coronal).not.toContainElement(screen.getByTestId('scan-coronal-value'));

    const sagittal = screen.getByTestId('scan-sagittal');
    sagittal.querySelector('canvas')!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 200, height: 400, right: 200, bottom: 400 }) as DOMRect;
    fireEvent.pointerMove(sagittal, { clientX: 150, clientY: 50 });
    expect(screen.getByTestId('scan-sagittal-value')).toHaveTextContent('y 2, slice 1: -70 HU');
    // One value at a time: the view the mouse is on.
    expect(screen.queryByTestId('scan-coronal-value')).toBeNull();
    fireEvent.pointerLeave(sagittal);
    expect(screen.queryByTestId('scan-sagittal-value')).toBeNull();
  });

  it('leaves out the measurements of a layer hidden in the Objects list', async () => {
    onTestFinished(() => useEditorUIStore.setState({ hiddenAnnotatorIds: new Set() }));
    open();
    await loaded();
    // 6 x 8 voxels of 0.7 mm: 7.0 mm.
    act(() =>
      useScanStore
        .getState()
        .loadMeasures(
          's1',
          [{ id: 'theirs', kind: 'length', z: 1, a: [0, 0], b: [6, 8], createdById: 'ann' }],
          '[]',
        ),
    );
    expect((await screen.findAllByText(/7\.0 mm/)).length).toBeGreaterThan(0);
    act(() => useEditorUIStore.setState({ hiddenAnnotatorIds: new Set(['ann']) }));
    expect(screen.queryAllByText(/7\.0 mm/)).toHaveLength(0);
  });

  // The side views' names and rows ("Coronal", "Row 34 / 120") must not overlap
  // each other or the edge letters on a short scan, and must be readable over a
  // bright picture.
  it("puts the side views' names and rows clear of the letters, readable on any picture", async () => {
    useScanStore.getState().setLayout('side');
    open();
    await loaded();
    // In the panel: on a line above the picture, not on it.
    for (const plane of ['coronal', 'sagittal']) {
      const info = screen.getByTestId(`scan-${plane}-info`);
      expect(screen.getByTestId(`scan-${plane}`).contains(info)).toBe(false);
      expect(info.parentElement!.textContent).toMatch(
        /^(Coronal|Sagittal)(Row|Column) \d+ \/ \d+$/,
      );
    }
    // In the cells of the three views: in the corners, on a dark box.
    fireEvent.click(screen.getByRole('button', { name: 'Three views' }));
    try {
      render(<ScanViewsGrid meta={META} />);
      const cell = screen
        .getAllByTestId('scan-coronal-info')
        .find((el) => el.className.includes('absolute'))!;
      expect(cell).toHaveClass('bg-black/60');
    } finally {
      useScanStore.getState().setLayout('side');
    }
  });

  // In a 1920 x 1080 window the sagittal view of "Axial large" was half below
  // the window. The two side views now share what the panel has left under the
  // controls above them, and each picture fits its share.
  it('sizes the side views of "Axial large" so both show whole in the panel', async () => {
    // jsdom has no layout: its heights are always 0.
    const proto = HTMLElement.prototype;
    const realOffset = Object.getOwnPropertyDescriptor(proto, 'offsetHeight')!;
    const views = (el: Element) => el.getAttribute('data-testid') === 'scan-side-views';
    Object.defineProperty(proto, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return [...this.children].some(views) ? 854 : 0;
      },
    });
    Object.defineProperty(proto, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.nextElementSibling && views(this.nextElementSibling) ? 212 : 0;
      },
    });
    // Each view's share: 300 px wide and 300 px high under its caption.
    const rect = vi.spyOn(proto, 'getBoundingClientRect').mockImplementation(function () {
      return { left: 0, top: 0, width: 300, height: 300, right: 300, bottom: 300 } as DOMRect;
    });
    try {
      useScanStore.getState().setLayout('side');
      open();
      await loaded();
      expect(screen.getByTestId('scan-side-views').style.height).toBe('642px');
      for (const plane of ['coronal', 'sagittal']) {
        const picture = screen.getByTestId(`scan-${plane}`);
        const w = parseFloat(picture.style.width);
        const h = parseFloat(picture.style.height);
        expect(w).toBeGreaterThan(0);
        expect(Math.max(w, h)).toBeLessThanOrEqual(300);
      }
    } finally {
      // clientHeight is Element's; the one defined here only hid it.
      delete (proto as { clientHeight?: number }).clientHeight;
      Object.defineProperty(proto, 'offsetHeight', realOffset);
      rect.mockRestore();
    }
  });

  it('lays the views out as the three side by side, or two by two', async () => {
    open();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '2 × 2' }));
    expect(useScanStore.getState().layout).toBe('grid');
    expect(localStorage.getItem('annotatehq.scanLayout')).toBe('grid');
    fireEvent.click(screen.getByRole('button', { name: 'Axial large' }));
    expect(useScanStore.getState().layout).toBe('side');
  });

  // When "Three views" has no room for three useful views in a row, two of them
  // are stacked, or all three go in a column in a narrow window, and the axial
  // view's text stays above the P at its bottom.
  it('stacks two of the three views when there is no room for three in a row', async () => {
    let room = { width: 900, height: 500 };
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const { width: w, height: h } =
          this.dataset.testid === 'scan-views-room' ? room : { width: 300, height: 500 };
        return { left: 0, top: 0, width: w, height: h, right: w, bottom: h } as DOMRect;
      });
    const relayout = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Axial large' }));
      fireEvent.click(screen.getByRole('button', { name: 'Three views' }));
    };
    try {
      open();
      render(<ScanViewsGrid meta={META} />);
      await loaded();
      fireEvent.click(screen.getByRole('button', { name: 'Three views' }));
      // 900 px: three views of 300 px are too small; the axial view takes two
      // thirds, the other two are stacked in the last.
      expect(useScanStore.getState().rowArrangement).toBe('stacked');
      expect(screen.getByTestId('scan-coronal-cell').className).toMatch(
        /left-2\/3 w-1\/3 top-0 h-1\/2/,
      );
      expect(screen.getByTestId('scan-sagittal-cell').className).toMatch(
        /left-2\/3 w-1\/3 top-1\/2 h-1\/2/,
      );
      // 1500 px: room for three in a row.
      room = { width: 1500, height: 500 };
      relayout();
      expect(useScanStore.getState().rowArrangement).toBe('row');
      expect(screen.getByTestId('scan-coronal-cell').className).toMatch(
        /left-1\/3 w-1\/3 inset-y-0/,
      );
      // A 768 px window: about 200 px wide and 775 px high. Three in a column
      // are each larger than the axial view would be with the other two stacked.
      room = { width: 196, height: 775 };
      relayout();
      expect(useScanStore.getState().rowArrangement).toBe('column');
      expect(screen.getByTestId('scan-coronal-cell').className).toMatch(
        /inset-x-0 top-1\/3 h-1\/3/,
      );
      expect(screen.getByTestId('scan-sagittal-cell').className).toMatch(
        /inset-x-0 top-2\/3 h-1\/3/,
      );
    } finally {
      rect.mockRestore();
      useScanStore.getState().setLayout('side');
      useScanStore.getState().setRowArrangement('row');
    }
    // What the axial view shows sits above the P at its bottom.
    expect(screen.getByTestId('scan-slice-info').className).toMatch(/\bbottom-6\b/);
  });

  // Volumes are those of the layer the user works on: their own shapes, or the
  // final set once a reviewer has it. Other annotators' layers are not counted.
  it("lists the volumes of the user's working layer only", () => {
    const user = useAuthStore.getState().user;
    onTestFinished(() => useAuthStore.setState({ user }));
    useAuthStore.setState({ user: { id: 'rev' } as never });
    // 10 mm voxels (1 mL each), 240 annotation units across.
    const big: ScanMeta = { ...META, spacing: [10, 10, 10] };
    const liver = (id: string, frame: number, columns: number, over: object) => ({
      id,
      labelId: 'liver',
      labelName: 'Liver',
      labelColor: '#f00',
      frameNumber: frame,
      type: 'polygon' as const,
      geometry: [
        [0, 0],
        [240 * columns, 0],
        [240 * columns, 480],
        [0, 480],
      ] as [number, number][],
      groupId: 1,
      instanceId: 1,
      source: 'manual' as const,
      visible: true,
      ...over,
    });
    useAnnotationStore.setState({
      annotations: [
        liver('a1', 1, 3, { createdById: 'ann' }),
        liver('b1', 1, 1, { createdById: 'bob' }),
        liver('b2', 2, 1, { createdById: 'bob' }),
        liver('f1', 1, 2, { createdById: 'rev', isFinal: true }),
      ],
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/editor/s1']}>
          <Routes>
            <Route path="/editor/:sampleId" element={<ScanSidePanel meta={big} />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    // The reviewer before they have the final set: nothing of theirs to count.
    expect(screen.queryByRole('list', { name: /^Volumes/ })).toBeNull();
    // With the final set: its volumes only.
    act(() => useAnnotationStore.setState({ finalLayer: true }));
    onTestFinished(() => useAnnotationStore.setState({ finalLayer: false }));
    expect(screen.getAllByRole('list', { name: /^Volumes/ })).toHaveLength(1);
    expect(screen.getByRole('list', { name: 'Volumes' })).toHaveTextContent('Liver4.0 mL1 slice');
    // An annotator: their own shapes only.
    act(() => {
      useAnnotationStore.setState({ finalLayer: false });
      useAuthStore.setState({ user: { id: 'bob' } as never });
    });
    expect(screen.getByRole('list', { name: 'Volumes' })).toHaveTextContent('Liver4.0 mL2 slices');
  });

  // An object can be corrected on the other views; its axial outlines are then
  // traced again from the voxels.
  it('paints the selected object on the coronal view, redrawing its axial outlines', async () => {
    useAnnotationStore.setState({
      annotations: [
        {
          id: 'a1',
          labelId: 'liver',
          labelName: 'Liver',
          labelColor: '#f00',
          frameNumber: 1,
          type: 'polygon',
          // Voxel (0, 0) of slice 1: 240 annotation units per voxel.
          geometry: [
            [0, 0],
            [240, 0],
            [240, 240],
            [0, 240],
          ],
          groupId: 4,
          instanceId: 1,
          source: 'segmented',
          visible: true,
        },
      ],
      selectedAnnotationId: 'a1',
      readOnly: false,
      shapesLocked: null,
    });
    open();
    await loaded();
    // The toolbar's Paint with the selected object's label (2, then Liver),
    // and a 2 mm brush (BrushBar).
    act(() => {
      useEditorUIStore.setState({
        activeTool: 'paint',
        activeLabelId: 'liver',
        activeLabelName: 'Liver',
        activeLabelColor: '#f00',
      });
      useScanStore.getState().setBrushMm(2);
    });
    const view = screen.getByLabelText('Coronal view');
    view.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }) as DOMRect;
    // Column 2, slice 1 of the coronal view at row 1: a 2 mm brush covers
    // columns 1 and 2 there.
    fireEvent.pointerDown(screen.getByTestId('scan-coronal'), {
      button: 0,
      clientX: 250,
      clientY: 150,
    });
    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 250, clientY: 150 }));
    });
    const after = useAnnotationStore.getState().annotations;
    expect(after.some((a) => a.id === 'a1')).toBe(false);
    expect(after.map((a) => a.frameNumber)).toEqual([1, 1]);
    expect(after.every((a) => a.groupId === 4 && a.source === 'manual')).toBe(true);
    // Voxels (1, 1) and (2, 1) painted (the larger piece first), and voxel
    // (0, 0) as before: they touch only at a corner, two pieces.
    expect(after.map((a) => a.geometry)).toEqual([
      [
        [720, 240],
        [720, 480],
        [240, 480],
        [240, 240],
      ],
      [
        [240, 0],
        [240, 240],
        [0, 240],
        [0, 0],
      ],
    ]);
    expect(useAnnotationStore.getState().selectedAnnotationId).toBe(after[0]!.id);
  });

  // For Paint only the label is chosen, as for the other tools, so a selected
  // object of another label is not painted into.
  it('paints a new object of the label chosen, not the selected one of another', async () => {
    const liverShape = {
      id: 'a1',
      labelId: 'liver',
      labelName: 'Liver',
      labelColor: '#f00',
      frameNumber: 1,
      type: 'polygon' as const,
      geometry: [
        [0, 0],
        [240, 0],
        [240, 240],
        [0, 240],
      ] as [number, number][],
      groupId: 4,
      instanceId: 1,
      source: 'manual' as const,
      visible: true,
    };
    useAnnotationStore.setState({
      annotations: [liverShape],
      selectedAnnotationId: 'a1',
      readOnly: false,
      shapesLocked: null,
    });
    open();
    await loaded();
    act(() => {
      useEditorUIStore.setState({
        activeTool: 'paint',
        activeLabelId: 'kidney',
        activeLabelName: 'Kidney',
        activeLabelColor: '#0f0',
      });
      useScanStore.getState().setBrushMm(2);
    });
    const view = screen.getByLabelText('Coronal view');
    view.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }) as DOMRect;
    fireEvent.pointerDown(screen.getByTestId('scan-coronal'), {
      button: 0,
      clientX: 250,
      clientY: 150,
    });
    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 250, clientY: 150 }));
    });
    const after = useAnnotationStore.getState().annotations;
    // The liver is as it was; the stroke is a new kidney, now the selection.
    expect(after.find((a) => a.id === 'a1')?.geometry).toEqual(liverShape.geometry);
    const kidney = after.filter((a) => a.labelId === 'kidney');
    expect(kidney).toHaveLength(1);
    expect(kidney[0]!.groupId).not.toBe(4);
    expect(useAnnotationStore.getState().selectedAnnotationId).toBe(kidney[0]!.id);
  });

  // The Polygon tool works on the side views as it does on the axial view.
  it('draws a polygon on a side view as on the axial one: a new object each time', async () => {
    useAnnotationStore.setState({
      annotations: [],
      selectedAnnotationId: null,
      readOnly: false,
      shapesLocked: null,
    });
    useEditorUIStore.setState({ activeLabelId: null });
    open();
    await loaded();
    act(() => {
      useEditorUIStore.getState().setActiveLabel('spleen', 'Spleen', '#0f0');
      useEditorUIStore.setState({ activeTool: 'polygon' });
    });

    // Around columns 0..2 of slices 0..1 on the coronal view at row 1, then
    // a click on the first point.
    const view = screen.getByLabelText('Coronal view');
    view.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }) as DOMRect;
    const picture = screen.getByTestId('scan-coronal');
    for (const [x, y] of [
      [1, 1],
      [299, 1],
      [299, 199],
      [1, 199],
      [2, 2],
    ])
      fireEvent.pointerDown(picture, { button: 0, clientX: x, clientY: y });
    const drawn = useAnnotationStore.getState().annotations;
    expect(drawn.map((a) => [a.labelId, a.frameNumber])).toEqual([
      ['spleen', 0],
      ['spleen', 1],
    ]);
    // Row 1 of slices 0 and 1, all three columns: 240 annotation units per voxel.
    expect(drawn[0]!.geometry).toEqual([
      [720, 240],
      [720, 480],
      [0, 480],
      [0, 240],
    ]);
    expect(new Set(drawn.map((a) => a.groupId)).size).toBe(1);

    // A second one, finished with W after a right-click took a point back:
    // a new object, as a second polygon on the axial view is.
    for (const [x, y] of [
      [1, 201],
      [299, 201],
      [150, 300],
      [299, 399],
    ])
      fireEvent.pointerDown(picture, { button: 0, clientX: x, clientY: y });
    fireEvent.pointerDown(picture, { button: 2, clientX: 299, clientY: 399 });
    fireEvent.pointerDown(picture, { button: 0, clientX: 1, clientY: 399 });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', bubbles: true }));
    });
    const all = useAnnotationStore.getState().annotations;
    const second = all.filter((a) => !drawn.some((d) => d.id === a.id));
    expect(second.map((a) => a.frameNumber).sort()).toEqual([2, 3]);
    expect(new Set(second.map((a) => a.groupId)).size).toBe(1);
    expect(second[0]!.groupId).not.toBe(drawn[0]!.groupId);
  });

  // Another tool discards an outline in progress on a side view, so W after coming back to the
  // polygon tool does not finish it.
  it('drops an outline in progress on a side view when the tool changes', async () => {
    useAnnotationStore.setState({
      annotations: [],
      selectedAnnotationId: null,
      readOnly: false,
      shapesLocked: null,
    });
    open();
    await loaded();
    act(() => {
      useEditorUIStore.getState().setActiveLabel('spleen', 'Spleen', '#0f0');
      useEditorUIStore.setState({ activeTool: 'polygon' });
    });
    const view = screen.getByLabelText('Coronal view');
    view.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }) as DOMRect;
    const picture = screen.getByTestId('scan-coronal');
    for (const [x, y] of [
      [1, 1],
      [299, 1],
      [299, 199],
    ])
      fireEvent.pointerDown(picture, { button: 0, clientX: x, clientY: y });
    act(() => useEditorUIStore.setState({ activeTool: 'select' }));
    act(() => useEditorUIStore.setState({ activeTool: 'polygon' }));
    const pressW = () =>
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', bubbles: true }));
      });
    pressW();
    expect(useAnnotationStore.getState().annotations).toEqual([]);
    // The next click starts a new outline.
    fireEvent.pointerDown(picture, { button: 0, clientX: 1, clientY: 201 });
    pressW();
    expect(useAnnotationStore.getState().annotations).toEqual([]);
  });

  // The brush bar lies over the axial view, and a click on its lists belongs to
  // the lists, not to the brush.
  it('leaves a click on a control over the axial view to the control', async () => {
    useAnnotationStore.setState({ annotations: [], selectedAnnotationId: null, readOnly: false });
    open();
    await loaded();
    act(() => {
      useEditorUIStore.getState().setActiveLabel('liver', 'Liver', '#f00');
      useEditorUIStore.setState({ activeTool: 'paint' });
    });
    const canvas = screen.getByTestId('scan-axial');
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200 }) as DOMRect;
    const select = document.createElement('select');
    document.body.appendChild(select);
    const down = new PointerEvent('pointerdown', {
      clientX: 50,
      clientY: 50,
      button: 0,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      select.dispatchEvent(down);
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 50, clientY: 50 }));
    });
    expect(down.defaultPrevented).toBe(false);
    expect(useAnnotationStore.getState().annotations).toEqual([]);
    select.remove();
  });

  it('paints and erases on the axial view with the toolbar brush', async () => {
    useAnnotationStore.setState({
      annotations: [],
      selectedAnnotationId: null,
      readOnly: false,
      shapesLocked: null,
    });
    open();
    await loaded();
    act(() => {
      useEditorUIStore.getState().setActiveLabel('liver', 'Liver', '#f00');
      useEditorUIStore.setState({ activeTool: 'paint' });
      useScanStore.getState().setBrushMm(1);
    });
    const canvas = screen.getByTestId('scan-axial');
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200 }) as DOMRect;
    const at = (x: number, y: number, extra: object = {}) => ({
      clientX: x,
      clientY: y,
      bubbles: true,
      ...extra,
    });
    // A drag along row 0 of slice 1, from voxel 0 to voxel 2.
    act(() => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', at(50, 50, { button: 0 })));
      window.dispatchEvent(new PointerEvent('pointermove', at(250, 50)));
      window.dispatchEvent(new PointerEvent('pointerup', at(250, 50)));
    });
    let shapes = useAnnotationStore.getState().annotations;
    expect(shapes.map((a) => [a.labelId, a.frameNumber])).toEqual([['liver', 1]]);
    expect(shapes[0]!.geometry).toEqual([
      [720, 0],
      [720, 240],
      [0, 240],
      [0, 0],
    ]);

    // Erase the middle voxel: two pieces of the same object are left.
    act(() => {
      useEditorUIStore.setState({ activeTool: 'erase' });
      canvas.dispatchEvent(new PointerEvent('pointerdown', at(150, 50, { button: 0 })));
      window.dispatchEvent(new PointerEvent('pointerup', at(150, 50)));
    });
    shapes = useAnnotationStore.getState().annotations;
    expect(shapes).toHaveLength(2);
    expect(new Set(shapes.map((a) => a.groupId)).size).toBe(1);
  });

  // The measuring tools work on the side views as on the axial view, in that
  // view's own mm: across it, then between slices.
  it('measures a length, an angle and an ellipse on the side views', async () => {
    open();
    await loaded();
    const coronal = screen.getByTestId('scan-coronal');
    coronal.querySelector('canvas')!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }) as DOMRect;
    const sagittal = screen.getByTestId('scan-sagittal');
    sagittal.querySelector('canvas')!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }) as DOMRect;
    const at = (x: number, y: number) => ({ clientX: x, clientY: y, bubbles: true });
    // The crosshair starts in the middle: coronal row 1 (y), sagittal column 1 (x).
    expect(useScanStore.getState().cross).toEqual({ x: 1, y: 1 });

    fireEvent.click(screen.getByRole('button', { name: /Length/ }));
    fireEvent.pointerDown(coronal, { button: 0, clientX: 0, clientY: 0 });
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', at(300, 400)));
      window.dispatchEvent(new PointerEvent('pointerup', at(300, 400)));
    });
    expect(useScanStore.getState().measures).toEqual([
      expect.objectContaining({ kind: 'length', plane: 'coronal', z: 1, a: [0, 0], b: [3, 4] }),
    ]);
    // 3 columns of 0.7 mm across, 4 slices of 2.5 mm down.
    const list = screen.getByRole('list', { name: 'Measurements' });
    expect(list).toHaveTextContent('Coronal row 2 10.2 mm');
    expect(screen.getByTestId('scan-coronal-measures')).toHaveTextContent('10.2 mm');
    // Not drawn on the axial view, nor on the other side view.
    expect(screen.getByTestId('scan-measures')).not.toHaveTextContent('10.2 mm');
    expect(screen.queryByTestId('scan-sagittal-measures')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Angle/ }));
    for (const [x, y] of [
      [150, 0],
      [0, 0],
      [0, 100],
    ] as const)
      fireEvent.pointerDown(sagittal, { button: 0, clientX: x, clientY: y });
    expect(useScanStore.getState().measures[1]).toEqual(
      expect.objectContaining({
        kind: 'angle',
        plane: 'sagittal',
        z: 1,
        a: [1, 0],
        vertex: [0, 0],
        b: [0, 1],
      }),
    );
    expect(list).toHaveTextContent('Sagittal column 2 90.0°');

    fireEvent.click(screen.getByRole('button', { name: /Ellipse/ }));
    fireEvent.pointerDown(coronal, { button: 0, clientX: 0, clientY: 0 });
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', at(300, 400)));
      window.dispatchEvent(new PointerEvent('pointerup', at(300, 400)));
    });
    // Row 1 of each slice: the 8 voxels inside the ellipse average 30.
    expect(list).toHaveTextContent(/Coronal row 2 Mean 30 HU/);

    // A click on an entry moves its view to its plane.
    act(() => useScanStore.getState().setCross({ x: 0, y: 0 }));
    expect(screen.queryByTestId('scan-coronal-measures')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Coronal row 2 10\.2 mm/ }));
    expect(useScanStore.getState().cross).toEqual({ x: 0, y: 1 });

    // Escape turns the Ellipse off and keeps the three measurements.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(useScanStore.getState().measureTool).toBeNull();
    expect(useScanStore.getState().measures.map((m) => m.kind)).toEqual([
      'length',
      'angle',
      'ellipse',
    ]);
  });

  it('measures a length on a side view with Shift+drag and the Select tool', async () => {
    open();
    await loaded();
    const coronal = screen.getByTestId('scan-coronal');
    coronal.querySelector('canvas')!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400 }) as DOMRect;
    fireEvent.pointerDown(coronal, { button: 0, clientX: 0, clientY: 0, shiftKey: true });
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 300, clientY: 0 }));
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: 300, clientY: 0 }));
    });
    expect(useScanStore.getState().measures).toEqual([
      expect.objectContaining({ kind: 'length', plane: 'coronal', a: [0, 0], b: [3, 0] }),
    ]);
    // The click measured: it did not move the slice.
    expect(usePlaybackStore.getState().currentFrame).toBe(1);
  });

  // The side views show the cursor the axial view shows for the same tool.
  it('shows the same cursor on the side views as on the axial view', async () => {
    open();
    await loaded();
    const coronal = screen.getByTestId('scan-coronal');
    const cursor = () => coronal.style.cursor;
    expect(cursor()).toBe('default');
    for (const tool of ['polygon', 'paint', 'erase'] as const) {
      act(() => useEditorUIStore.setState({ activeTool: tool }));
      expect(cursor()).toBe('crosshair');
    }
    act(() => {
      useEditorUIStore.setState({ activeTool: 'select' });
      useScanStore.getState().setMeasureTool('length');
    });
    expect(cursor()).toBe('crosshair');
    act(() => useScanStore.getState().setMeasureTool(null));
  });

  // Paint and Erase show the brush around the mouse at its size, on every view.
  it('draws the brush around the mouse at its size, on the axial and side views', async () => {
    open();
    await loaded();
    const axial = screen.getByTestId('scan-axial');
    axial.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200 }) as DOMRect;
    screen.getByTestId('scan-coronal').querySelector('canvas')!.getBoundingClientRect = () =>
      ({ left: 400, top: 0, width: 300, height: 400, right: 700, bottom: 400 }) as DOMRect;
    const move = (x: number, y: number) =>
      act(() => {
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y }));
      });
    const brush = () => screen.queryByTestId('scan-brush-cursor');
    move(100, 100);
    expect(brush()).not.toBeInTheDocument();

    act(() => {
      useEditorUIStore.setState({ activeTool: 'paint' });
      useScanStore.getState().setBrushMm(2);
    });
    // Axial: 3 columns of 0.7 mm over 300 px, 2 rows of 0.7 mm over 200 px.
    move(100, 100);
    const px = 300 / (3 * 0.7);
    expect(parseFloat(brush()!.style.width)).toBeCloseTo(2 * px);
    expect(parseFloat(brush()!.style.left)).toBeCloseTo(100 - px);
    expect(brush()!.style.border).toContain('rgb(250, 204, 21)');
    // Coronal: 0.7 mm columns across 300 px, 2.5 mm slices over 400 px.
    move(500, 200);
    expect(parseFloat(brush()!.style.width)).toBeCloseTo(2 * px);
    expect(parseFloat(brush()!.style.height)).toBeCloseTo(2 * (400 / (4 * 2.5)));
    // Off the views, nothing; Erase draws it white.
    move(1000, 1000);
    expect(brush()).not.toBeInTheDocument();
    act(() => useEditorUIStore.setState({ activeTool: 'erase' }));
    move(100, 100);
    expect(brush()!.style.border).toContain('rgb(248, 250, 252)');
    act(() => useEditorUIStore.setState({ activeTool: 'select' }));
    expect(brush()).not.toBeInTheDocument();
  });

  // Scrolling on a side view moves through its plane and never scrolls the
  // panel it is in.
  it('takes the wheel over a side view for its plane and does not scroll the panel', async () => {
    open();
    await loaded();
    const before = useScanStore.getState().cross;
    const wheel = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
    act(() => {
      screen.getByTestId('scan-sagittal').dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(useScanStore.getState().cross).toEqual({ x: Math.min(2, before.x + 1), y: before.y });
  });

  it('says why when the scan cannot be loaded', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('no', { status: 404 })),
    );
    open();
    expect(await screen.findByText(/not ready yet/)).toBeTruthy();
  });

  // A failed load (a 502 or a cut connection) shows the reason at once, with a
  // Retry button.
  it('says at once that the scan could not be loaded, and Retry loads it', async () => {
    const good = (globalThis.fetch as ReturnType<typeof vi.fn>).getMockImplementation()!;
    const fetchMock = vi.fn(async () => new Response('Bad Gateway', { status: 502 }));
    vi.stubGlobal('fetch', fetchMock);
    open();
    render(<ScanLoadFailed />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The scan could not be loaded (502).');
    fetchMock.mockImplementation(good);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await loaded();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says a lost connection in plain words, and tries again when it is back', async () => {
    const good = (globalThis.fetch as ReturnType<typeof vi.fn>).getMockImplementation()!;
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    open();
    render(<ScanLoadFailed />);
    expect((await screen.findByRole('alert')).textContent).toContain(
      'The scan could not be loaded: the connection was lost.',
    );
    fetchMock.mockImplementation(good);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await loaded();
  });
});
