import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  useViewportStore,
} from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';
import { useShownMeasures } from '../../hooks/editor/useShownMeasures';
import {
  dragWindow,
  drawPlane,
  planeAspect,
  planeSize,
  slabSlices,
  voxelAt,
  windowLut,
  type ScanVolume,
} from '../../lib/scanVolume';
import { planeSpans, sideViewShapes, type ShapeOnSlice } from '../../lib/scanShapes';
import { stampLine, type Stroke } from '../../lib/scanCorrect';
import { fillPolygons } from '../../lib/scanMask';
import { showValue } from '../../lib/scanSeries';
import { applyNewObject, applyStroke, onSampleSlice } from '../../hooks/editor/scanCorrectAction';
import { useToastStore } from '../../stores/toastStore';
import type { ScanMeta } from '../../types';
import { wheelStep } from '../../lib/wheelStep';
import type { Measure, XY } from '../../lib/scanMeasure';
import type { ToolId } from '../../stores/editor/types';
import MeasureMark from './ScanMeasureMark';
import ScanBrushCursor from './ScanBrushCursor';

/** Maps the editor's active tool to what it does on a side view: paint or erase
 *  with the brush, outline an area with the Polygon tool, or (for any other
 *  tool, returned as null) move the crosshair. */
function sideTool(tool: string): 'paint' | 'erase' | 'outline' | null {
  if (tool === 'paint' || tool === 'erase') return tool;
  if (tool === 'polygon') return 'outline';
  return null;
}

/** The mouse cursor over a side view: the one the axial view shows for the same
 *  tool, so the views look the same to work on. */
function viewCursor(tool: ToolId, measuring: boolean): string {
  if (measuring) return 'crosshair';
  if (tool === 'select') return 'default';
  if (tool === 'tag' || tool === 'group' || tool === 'mark_start' || tool === 'mark_end') {
    return 'pointer';
  }
  return 'crosshair';
}

const newMeasureId = () => `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const LETTERS = {
  coronal: { left: 'R', right: 'L', top: 'S', bottom: 'I' },
  sagittal: { left: 'A', right: 'P', top: 'S', bottom: 'I' },
} as const;

/** The shapes on the slices, as the views need them (see sideViewShapes). */
function useShapes(): ShapeOnSlice[] {
  const annotations = useAnnotationStore((s) => s.annotations);
  const mode = useEditorUIStore((s) => s.workspaceMode);
  return useMemo(() => sideViewShapes(annotations, mode), [annotations, mode]);
}

/** Computes the largest box with the given aspect (height over width) that fits the container. */
function useContain(container: RefObject<HTMLDivElement | null>, aspect: number) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = container.current;
    if (!el) return;
    const fit = () => {
      const r = el.getBoundingClientRect();
      const room = { w: r.width, h: r.height };
      const w = Math.min(room.w, room.h / aspect);
      setSize({ w, h: w * aspect });
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [container, aspect]);
  return size;
}

export default function ScanPlaneView({
  plane,
  meta,
  volume,
  fill = false,
}: {
  plane: 'coronal' | 'sagittal';
  meta: ScanMeta;
  volume: ScanVolume;
  /** Fill a cell of the layout, with the view's name and position in its
   *  corners. Otherwise (in the side panel) the view takes its share of the
   *  panel's height, with its name and position on a line above it. */
  fill?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const shapesRef = useRef<HTMLCanvasElement>(null);
  const cross = useScanStore((s) => s.cross);
  const win = useScanStore((s) => s.window);
  const invert = useScanStore((s) => s.invert);
  const slab = useScanStore((s) => s.slab);
  const lut = useMemo(() => windowLut(win), [win]);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const videoSize = useViewportStore((s) => s.videoSize);
  // The Appearance settings, as on the axial view: brightness and contrast of
  // the picture and the shapes on it, and the opacity of the shapes.
  const brightness = useViewportStore((s) => s.brightness);
  const contrast = useViewportStore((s) => s.contrast);
  const labelOpacity = useViewportStore((s) => s.labelOpacity);
  const filter = `brightness(${brightness}%) contrast(${contrast}%)`;
  const shapes = useShapes();
  const [nz, ny, nx] = volume.shape;
  const [w, h] = planeSize(plane, volume.shape);
  const aspect = planeAspect(plane, volume.shape, meta.spacing);
  const containerRef = useRef<HTMLDivElement>(null);
  const containSize = useContain(containerRef, aspect);
  const index = plane === 'coronal' ? cross.y : cross.x;
  // The other crosshair line: the sagittal plane's x on the coronal view, the
  // coronal plane's y on the sagittal view.
  const across = plane === 'coronal' ? cross.x : cross.y;
  // Slice 0 (the highest) is the top row.
  const z = Math.min(nz - 1, Math.max(0, currentFrame));
  const slices = slabSlices(slab.mm, plane, meta.spacing);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const image = ctx.createImageData(w, h);
    drawPlane(volume, plane, index, lut, image.data, { invert, slab: slices, mode: slab.mode });
    ctx.putImageData(image, 0, 0);
  }, [volume, plane, index, lut, w, h, invert, slices, slab.mode]);

  // The shapes where they cut this plane, in their label's colour.
  useEffect(() => {
    const canvas = shapesRef.current;
    if (!canvas) return;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    const scale = videoSize.width > 0 ? nx / videoSize.width : 1;
    for (const span of planeSpans(shapes, plane, index, scale, w)) {
      ctx.fillStyle = span.color;
      ctx.fillRect(span.from, span.row, span.to - span.from, 1);
    }
  }, [shapes, plane, index, w, h, nx, videoSize.width]);

  const toVoxel = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    const col = Math.floor(((e.clientX - r.left) / r.width) * w);
    const row = Math.floor(((e.clientY - r.top) / r.height) * h);
    return {
      col: Math.min(w - 1, Math.max(0, col)),
      slice: Math.min(nz - 1, Math.max(0, row)),
    };
  };

  // For corrections, a drag paints or erases the voxels under the brush. The
  // stroke is previewed while dragging and applied on release.
  const strokeRef = useRef<HTMLCanvasElement>(null);
  // The editor's active tool also decides what a drag or a click does on this view.
  const activeTool = useEditorUIStore((s) => s.activeTool);
  const correctMode = sideTool(activeTool);
  const measureTool = useScanStore((s) => s.measureTool);
  const measures = useShownMeasures();
  const draft = useScanStore((s) => s.draft);
  const toast = useToastStore((s) => s.add);
  // The Polygon tool works on this view as on the axial view: a click adds a
  // point, Shift draws continuously, a click on the first point, a double-click
  // or W finishes, a right-click removes the last point, and Escape discards the
  // outline. The outlined area becomes a new object of the chosen label, filled
  // into each axial slice it crosses (the voxels whose centre is inside).
  const activeLabelColor = useEditorUIStore((s) => s.activeLabelColor);
  const [outline, setOutline] = useState<[number, number][] | null>(null);
  const [outlineTip, setOutlineTip] = useState<[number, number] | null>(null);
  // The points so far, also for handlers that run before the next render (setPoints keeps it
  // equal to the state).
  const outlineRef = useRef(outline);
  const shiftDrawing = useRef(false);
  const lastScreen = useRef<{ x: number; y: number } | null>(null);
  const viewAt = (ev: { clientX: number; clientY: number }): [number, number] => {
    const r = canvasRef.current!.getBoundingClientRect();
    return [((ev.clientX - r.left) / r.width) * w, ((ev.clientY - r.top) / r.height) * h];
  };
  // The voxel under the mouse, shown at the bottom left of this view, or
  // under it in the side panel: a column of the view is x (coronal) or y
  // (sagittal), a row is a slice.
  const hover = useScanStore((s) => (s.hover?.view === plane ? s.hover : null));
  const hoverAt = (e: React.PointerEvent) => {
    const [u, v] = viewAt(e);
    const column = Math.floor(u);
    const slice = Math.floor(v);
    const [x, y] = plane === 'coronal' ? [column, index] : [index, column];
    const value = voxelAt(volume, slice, y, x);
    useScanStore
      .getState()
      .setHover(value === null ? null : { view: plane, x, y, z: slice, value });
  };
  const hoverText = hover
    ? `${plane === 'coronal' ? `x ${hover.x + 1}` : `y ${hover.y + 1}`}, slice ${hover.z + 1}: ${showValue(meta, hover.value)}${meta.hounsfield ? ' HU' : ''}`
    : null;
  const geometry = () => {
    const vs = useViewportStore.getState().videoSize;
    const scale: [number, number] = [
      vs.width > 0 ? vs.width / nx : 1,
      vs.height > 0 ? vs.height / ny : 1,
    ];
    return { plane, index, nx, ny, scale };
  };
  const setPoints = (pts: [number, number][] | null) => {
    outlineRef.current = pts;
    setOutline(pts);
    if (!pts) {
      setOutlineTip(null);
      shiftDrawing.current = false;
      lastScreen.current = null;
    }
  };
  /** Fills the outlined area into a new object: the voxels whose centre is inside. */
  const finishOutline = (points: [number, number][]) => {
    setPoints(null);
    if (points.length < 3) return;
    const across = plane === 'coronal' ? nx : ny;
    const mask = fillPolygons([points], across, nz);
    const stroke: Stroke = new Map();
    for (let zz = 0; zz < nz; zz++) {
      for (let u = 0; u < across; u++) {
        if (!mask[zz * across + u]) continue;
        let row = stroke.get(zz);
        if (!row) stroke.set(zz, (row = new Set()));
        row.add(u);
      }
    }
    if (stroke.size === 0) return;
    const why = applyNewObject(stroke, geometry());
    if (why) toast('warning', why);
  };
  const finishRef = useRef(finishOutline);
  useLayoutEffect(() => {
    finishRef.current = finishOutline;
  });
  // While an area is being outlined here, W (or Enter) finishes it, Escape
  // discards it and Backspace removes the last point. These keys are handled in
  // the capture phase, before the editor's own shortcuts.
  const outlining = outline !== null;
  useEffect(() => {
    if (!outlining) return;
    const onKey = (e: KeyboardEvent) => {
      const pts = outlineRef.current ?? [];
      if (e.key === 'w' || e.key === 'W' || e.key === 'Enter') {
        if (pts.length < 3) return;
        finishRef.current(pts);
      } else if (e.key === 'Escape') setPoints(null);
      else if (e.key === 'Backspace') setPoints(pts.length > 1 ? pts.slice(0, -1) : null);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [outlining]);
  // Switching to another tool discards the outline in progress: its points
  // during render, the refs that follow the drawing after it.
  const [modeSeen, setModeSeen] = useState(correctMode);
  if (modeSeen !== correctMode) {
    setModeSeen(correctMode);
    if (correctMode !== 'outline') {
      setOutline(null);
      setOutlineTip(null);
    }
  }
  useEffect(() => {
    if (correctMode === 'outline') return;
    outlineRef.current = null;
    shiftDrawing.current = false;
    lastScreen.current = null;
  }, [correctMode]);
  const outlineDown = (e: React.PointerEvent) => {
    e.preventDefault();
    const pts = outlineRef.current ?? [];
    // A right-click removes the last point.
    if (e.button === 2) {
      setPoints(pts.length > 1 ? pts.slice(0, -1) : null);
      return;
    }
    const p = viewAt(e);
    if (pts.length >= 3) {
      // A click within 10 px of the first point closes the outline, as on the axial view.
      const r = canvasRef.current!.getBoundingClientRect();
      const [fx, fy] = pts[0]!;
      const dx = ((p[0] - fx) / w) * r.width;
      const dy = ((p[1] - fy) / h) * r.height;
      if (Math.hypot(dx, dy) < 10) {
        finishOutline(pts);
        return;
      }
    }
    if (e.shiftKey && pts.length > 0) shiftDrawing.current = true;
    lastScreen.current = { x: e.clientX, y: e.clientY };
    setPoints([...pts, p]);
  };
  const outlineMove = (e: React.PointerEvent) => {
    const pts = outlineRef.current;
    if (!pts) return;
    const p = viewAt(e);
    setOutlineTip(p);
    // With Shift pressed, a point is added every 8 px, as on the axial view.
    if (!(e.shiftKey || shiftDrawing.current)) {
      shiftDrawing.current = false;
      return;
    }
    shiftDrawing.current = true;
    const last = lastScreen.current;
    if (!last) {
      lastScreen.current = { x: e.clientX, y: e.clientY };
      return;
    }
    if (Math.hypot(e.clientX - last.x, e.clientY - last.y) > 8) {
      lastScreen.current = { x: e.clientX, y: e.clientY };
      setPoints([...pts, p]);
    }
  };

  // Measuring on this view, as on the axial view: a length or an ellipse is a
  // drag, an angle three clicks (one end, the corner, the other end). Points
  // are in this view's voxels: column, then slice.
  const angleStage = useRef(0);
  const dragMeasure = (kind: 'length' | 'ellipse', e: React.PointerEvent) => {
    e.preventDefault();
    const a = viewAt(e);
    const id = newMeasureId();
    const store = useScanStore.getState();
    store.setDraft({ id, kind, plane, z: index, a, b: a });
    const drag = (ev: PointerEvent) =>
      useScanStore.getState().setDraft({ id, kind, plane, z: index, a, b: viewAt(ev) });
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', drag);
      window.removeEventListener('pointerup', up);
      const b = viewAt(ev);
      // A click without a drag measures nothing.
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.5) useScanStore.getState().setDraft(null);
      else useScanStore.getState().addMeasure({ id, kind, plane, z: index, a, b });
    };
    window.addEventListener('pointermove', drag);
    window.addEventListener('pointerup', up);
  };
  const angleClick = (e: React.PointerEvent) => {
    e.preventDefault();
    const store = useScanStore.getState();
    const p = viewAt(e);
    const d = store.draft;
    if (!d || d.kind !== 'angle' || d.plane !== plane || d.z !== index) {
      store.setDraft({ id: newMeasureId(), kind: 'angle', plane, z: index, a: p, vertex: p, b: p });
      angleStage.current = 1;
      return;
    }
    if (angleStage.current === 1) {
      store.setDraft({ ...d, vertex: p, b: p });
      angleStage.current = 2;
      return;
    }
    store.addMeasure({ ...d, b: p });
    angleStage.current = 0;
  };
  // The angle's free end follows the mouse.
  const angleMove = (e: React.PointerEvent) => {
    const d = useScanStore.getState().draft;
    if (!d || d.kind !== 'angle' || d.plane !== plane || d.z !== index) return;
    const p = viewAt(e);
    useScanStore
      .getState()
      .setDraft(angleStage.current === 1 ? { ...d, vertex: p, b: p } : { ...d, b: p });
  };

  const paintStroke = (e: React.PointerEvent) => {
    const mode = sideTool(useEditorUIStore.getState().activeTool);
    if (mode !== 'paint' && mode !== 'erase') return;
    e.preventDefault();
    const [sx, sy, sz] = meta.spacing;
    const across = plane === 'coronal' ? nx : ny;
    const half = useScanStore.getState().brushMm / 2;
    const radius: [number, number] = [half / (plane === 'coronal' ? sx : sy), half / sz];
    const at = (ev: { clientX: number; clientY: number }): [number, number] => {
      const r = canvasRef.current!.getBoundingClientRect();
      return [((ev.clientX - r.left) / r.width) * w, ((ev.clientY - r.top) / r.height) * h];
    };
    const stroke: Stroke = new Map();
    const preview = strokeRef.current;
    if (preview) {
      preview.width = w;
      preview.height = h;
    }
    const ctx = preview?.getContext('2d') ?? null;
    // The preview is shown only where the stroke will be applied: on the
    // sample's own slices.
    const inside = onSampleSlice();
    const show = () => {
      if (!ctx) return;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = mode === 'paint' ? '#facc15' : '#f8fafc';
      for (const [z, row] of stroke) {
        if (inside(z)) for (const u of row) ctx.fillRect(u, z, 1, 1);
      }
    };
    let last = at(e);
    stampLine(stroke, last, last, radius, across, nz);
    show();
    const onMove = (ev: PointerEvent) => {
      const next = at(ev);
      stampLine(stroke, last, next, radius, across, nz);
      last = next;
      show();
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      ctx?.clearRect(0, 0, w, h);
      const why = applyStroke(stroke, mode, geometry());
      if (why) toast('warning', why);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    useScanStore.getState().setActiveView(plane);
    const active = useEditorUIStore.getState().activeTool;
    const tool = sideTool(active);
    // In the axial view's order: the brush, then a measuring tool, then the
    // drawing tool.
    if (e.button === 0 && (tool === 'paint' || tool === 'erase')) {
      paintStroke(e);
      return;
    }
    const measuring = useScanStore.getState().measureTool;
    if (e.button === 0 && measuring) {
      if (measuring === 'angle') angleClick(e);
      else dragMeasure(measuring, e);
      return;
    }
    if (tool === 'outline' && (e.button === 0 || (e.button === 2 && outlineRef.current))) {
      outlineDown(e);
      return;
    }
    // Shift + drag with the Select tool: a length, in mm.
    if (e.button === 0 && e.shiftKey && active === 'select') {
      dragMeasure('length', e);
      return;
    }
    if (e.button === 2) {
      // A right-button drag changes the window.
      e.preventDefault();
      const start = useScanStore.getState().window;
      const range = Math.max(1, meta.range[1] - meta.range[0]);
      const x0 = e.clientX;
      const y0 = e.clientY;
      const onMove = (ev: PointerEvent) =>
        useScanStore
          .getState()
          .setWindow(dragWindow(start, ev.clientX - x0, ev.clientY - y0, range));
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      return;
    }
    if (e.button !== 0) return;
    const { col, slice } = toVoxel(e);
    const c = useScanStore.getState().cross;
    useScanStore.getState().setCross(plane === 'coronal' ? { x: col, y: c.y } : { x: c.x, y: col });
    usePlaybackStore.getState().setCurrentFrame(slice);
    // AI Segment works on the axial view only. A click here moves to the slice
    // and sends nothing to the model, so the user is told.
    if (useEditorUIStore.getState().activeTool === 'ai_tools') {
      toast('info', 'AI Segment works on the axial view. It now shows the slice you clicked.');
    }
  };

  const pictureRef = useRef<HTMLDivElement>(null);
  const wheelRest = useRef(0);
  useEffect(() => {
    const el = pictureRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      useScanStore.getState().setActiveView(plane);
      // One slice per notch; a trackpad's small moves add up to one, as on the axial view.
      const step = wheelStep(wheelRest, e.deltaY);
      if (step) useScanStore.getState().stepPlane(plane, step);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [plane]);

  // The view last clicked or scrolled has a coloured outline. When this view
  // goes (another layout, the side panel folded), the keys go back to the
  // axial view.
  const active = useScanStore((s) => s.activeView === plane);
  useEffect(
    () => () => {
      if (useScanStore.getState().activeView === plane)
        useScanStore.getState().setActiveView('axial');
    },
    [plane],
  );
  const activeOutline = active && (
    <div
      aria-hidden
      data-testid={`scan-${plane}-active`}
      className="absolute inset-0 border-2 border-emerald-400 pointer-events-none"
    />
  );

  // The measurements made on this view where it is now, and the one being made.
  const shownMeasures: Measure[] = [...measures, ...(draft ? [draft] : [])].filter(
    (m) => m.plane === plane && m.z === index,
  );

  const letters = LETTERS[plane];
  const name = plane === 'coronal' ? 'Coronal' : 'Sagittal';
  const where = plane === 'coronal' ? `Row ${index + 1} / ${ny}` : `Column ${index + 1} / ${nx}`;
  const pos = (cls: string) =>
    `absolute ${cls} text-sm text-amber-300/90 font-semibold pointer-events-none select-none`;
  // Text on a dark box, because white text with a shadow is hard to read over a
  // bright picture.
  const info = (cls: string) =>
    `absolute ${cls} rounded bg-black/60 px-1 text-[13px] leading-snug text-gray-100 tabular-nums select-none pointer-events-none`;
  // The letters on the view's edges, as on the axial view.
  const letterMarks = (
    <>
      <span className={pos('left-1 top-1/2 -translate-y-1/2')}>{letters.left}</span>
      <span className={pos('right-1 top-1/2 -translate-y-1/2')}>{letters.right}</span>
      <span className={pos('top-0.5 left-1/2 -translate-x-1/2')}>{letters.top}</span>
      <span className={pos('bottom-0.5 left-1/2 -translate-x-1/2')}>{letters.bottom}</span>
    </>
  );
  // The view's name and position. In a cell of the "Three views" or "2 × 2"
  // layouts they go in the corners of the cell. In the side panel, where the
  // picture fills the area, they go on a line above the picture, so that on a
  // short scan "Coronal" and "Row 34 / 120" do not overlap each other or the
  // edge letters.
  const labels = (
    <>
      {letterMarks}
      <div className={info('top-1 left-2')}>{name}</div>
      {/* Above the letter at the bottom, clear of it however narrow the view. */}
      <div className={info('bottom-6 left-2')} data-testid={`scan-${plane}-info`}>
        {where}
        {hoverText && (
          <>
            <br />
            <span data-testid={`scan-${plane}-value`}>{hoverText}</span>
          </>
        )}
      </div>
    </>
  );
  const caption = (
    <div className="flex items-baseline justify-between gap-2 mb-0.5 text-xs text-gray-300 tabular-nums">
      <span>{name}</span>
      <span data-testid={`scan-${plane}-info`}>{where}</span>
    </div>
  );
  const picture = (
    <div
      ref={pictureRef}
      className="relative bg-black"
      style={{
        width: containSize?.w ?? 0,
        height: containSize?.h ?? 0,
        cursor: viewCursor(activeTool, measureTool !== null),
      }}
      onPointerDown={onPointerDown}
      onPointerMove={(e) => {
        outlineMove(e);
        angleMove(e);
        hoverAt(e);
      }}
      onPointerLeave={() => {
        if (useScanStore.getState().hover?.view === plane) useScanStore.getState().setHover(null);
      }}
      onDoubleClick={() => {
        if ((outlineRef.current?.length ?? 0) >= 3) finishOutline(outlineRef.current!);
      }}
      onContextMenu={(e) => e.preventDefault()}
      data-testid={`scan-${plane}`}
    >
      <canvas
        ref={canvasRef}
        className="absolute inset-0 w-full h-full"
        style={{ filter }}
        aria-label={`${name} view`}
      />
      <canvas
        ref={shapesRef}
        className="absolute inset-0 w-full h-full pointer-events-none"
        style={{ filter, opacity: labelOpacity / 100 }}
        data-testid={`scan-${plane}-shapes`}
        aria-hidden
      />
      <canvas
        ref={strokeRef}
        className="absolute inset-0 w-full h-full opacity-50 pointer-events-none"
        aria-hidden
      />
      <svg
        className="absolute inset-0 w-full h-full pointer-events-none"
        viewBox={`0 0 ${w} ${h}`}
        preserveAspectRatio="none"
      >
        <line
          x1={0}
          x2={w}
          y1={z + 0.5}
          y2={z + 0.5}
          stroke="#facc15"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
        <line
          x1={across + 0.5}
          x2={across + 0.5}
          y1={0}
          y2={h}
          stroke="#38bdf8"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
          opacity={0.7}
        />
      </svg>
      {outline && (
        <svg className="absolute inset-0 w-full h-full pointer-events-none" aria-hidden>
          {[...outline, ...(outlineTip ? [outlineTip] : [])].slice(1).map(([x, y], i, rest) => {
            const [px, py] = i === 0 ? outline[0]! : rest[i - 1]!;
            return (
              <line
                key={i}
                x1={`${(px / w) * 100}%`}
                y1={`${(py / h) * 100}%`}
                x2={`${(x / w) * 100}%`}
                y2={`${(y / h) * 100}%`}
                stroke={activeLabelColor}
                strokeWidth={2}
                strokeDasharray="6 4"
              />
            );
          })}
          {outline.map(([x, y], i) =>
            i === 0 ? (
              <svg key={i} x={`${(x / w) * 100}%`} y={`${(y / h) * 100}%`} overflow="visible">
                <rect
                  x={-6}
                  y={-6}
                  width={12}
                  height={12}
                  rx={2}
                  fill={activeLabelColor}
                  stroke="#ffffff"
                  strokeWidth={1.5}
                />
              </svg>
            ) : (
              <circle
                key={i}
                cx={`${(x / w) * 100}%`}
                cy={`${(y / h) * 100}%`}
                r={4}
                fill={activeLabelColor}
              />
            ),
          )}
        </svg>
      )}
      {containSize && shownMeasures.length > 0 && (
        <svg
          className="absolute inset-0 w-full h-full pointer-events-none overflow-visible"
          data-testid={`scan-${plane}-measures`}
        >
          {shownMeasures.map((m) => (
            <MeasureMark
              key={m.id}
              m={m}
              to={(p: XY): XY => [(p[0] / w) * containSize.w, (p[1] / h) * containSize.h]}
              meta={meta}
              volume={volume}
            />
          ))}
        </svg>
      )}
      <ScanBrushCursor
        target={canvasRef}
        pxPerMm={(r) => [
          r.width / (w * (plane === 'coronal' ? meta.spacing[0] : meta.spacing[1])),
          r.height / (h * meta.spacing[2]),
        ]}
      />
      {!fill && letterMarks}
      {!fill && activeOutline}
    </div>
  );
  if (!fill)
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        {caption}
        <div ref={containerRef} className="flex-1 min-h-0 flex justify-center">
          {picture}
        </div>
        {/* The value under the mouse goes on a line under the picture, which
            is small in the side panel: on the picture it would cover the
            place it describes. The line keeps its height when empty, so the
            picture does not move as the mouse comes and goes. */}
        <div className="h-4 mt-0.5 text-xs text-gray-300 tabular-nums truncate">
          {hoverText && <span data-testid={`scan-${plane}-value`}>{hoverText}</span>}
        </div>
      </div>
    );
  return (
    <div
      ref={containerRef}
      className="absolute inset-0 flex flex-col items-center justify-center p-1"
    >
      {picture}
      <div className="absolute inset-0 pointer-events-none">{labels}</div>
      {activeOutline}
    </div>
  );
}
