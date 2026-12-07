import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useEditorUIStore, usePlaybackStore, useViewportStore } from '../../stores/editor';
import { effectiveEnd } from '../../stores/editor/playbackStore';
import { useScanStore } from '../../stores/editor/scanStore';
import {
  dragWindow,
  drawPlane,
  fetchScanVolume,
  rememberedWindow,
  rememberWindow,
  slabSlices,
  voxelAt,
  windowLut,
  type PlaneView,
} from '../../lib/scanVolume';
import type { XY } from '../../lib/scanMeasure';
import MeasureMark from './ScanMeasureMark';
import { useShownMeasures } from '../../hooks/editor/useShownMeasures';
import ScanBrushCursor from './ScanBrushCursor';
import { makeScanPicture, type ScanPicture } from '../../lib/scanPicture';
import { stampLine, type Stroke } from '../../lib/scanCorrect';
import { applyStroke } from '../../hooks/editor/scanCorrectAction';
import { realWindow, roundMm, showReal, showValue } from '../../lib/scanSeries';
import { useToastStore } from '../../stores/toastStore';
import type { ScanMeta } from '../../types';

/** Slices per second when the scan is played as a cine loop, at speed 1. */
const CINE_SLICES_PER_SECOND = 10;

interface ScanViewerProps {
  datasetId: string;
  meta: ScanMeta;
  /** The annotation coordinate space (720 high), as for a video. */
  coordSize: { width: number; height: number } | null;
}

/**
 * A CT scan's axial view, used in place of the video player. The current frame
 * is the axial slice shown, displayed through the scan's window, with the
 * information a PACS viewer shows in its corners (slice, position, thickness,
 * window) and the orientation letters. The canvas stands in for the video
 * element (see lib/scanPicture), so drawing, SAM2 and YOLO work on the slice as
 * they do on a video frame. The coronal and sagittal views are beside it
 * (ScanSidePanel). The mouse wheel moves through the slices (handled by the
 * editor page), and with the Select tool a right-button drag changes the window.
 */
export default function ScanViewer({ datasetId, meta, coordSize }: ScanViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pictureRef = useRef<ScanPicture | null>(null);
  // Which click of an angle comes next (1: the corner, 2: the second end).
  const angleStage = useRef(0);
  // Preview canvas for Paint and Erase on this slice: the voxels covered so far.
  const brushRef = useRef<HTMLCanvasElement>(null);
  const volume = useScanStore((s) => s.volume);
  const progress = useScanStore((s) => s.progress);
  const error = useScanStore((s) => s.error);
  const loadAttempt = useScanStore((s) => s.loadAttempt);
  const win = useScanStore((s) => s.window);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const isPlaying = usePlaybackStore((s) => s.isPlaying);
  const playbackSpeed = usePlaybackStore((s) => s.playbackSpeed);

  const lut = useMemo(() => windowLut(win), [win]);
  const lutRef = useRef(lut);
  // Inversion and slab thickness change what is drawn, both for the user and
  // for the AI tools, which see the slice as shown.
  const invert = useScanStore((s) => s.invert);
  const slab = useScanStore((s) => s.slab);
  const view = useMemo<PlaneView>(
    () => ({ invert, slab: slabSlices(slab.mm, 'axial', meta.spacing), mode: slab.mode }),
    [invert, slab, meta.spacing],
  );
  const viewRef = useRef(view);
  // Read by the picture's draw function, which is made once per scan. Updated
  // before the effects below draw.
  useLayoutEffect(() => {
    lutRef.current = lut;
    viewRef.current = view;
  });

  // Download the voxels once each time a scan is opened. The store is cleared on
  // unmount, so the editor goes back to video wording (frames, not slices) for a
  // video opened afterwards.
  useEffect(() => {
    const [, ny, nx] = meta.shape;
    useScanStore.getState().begin(datasetId, rememberedWindow(datasetId, meta.window), {
      x: Math.floor(nx / 2),
      y: Math.floor(ny / 2),
    });
    const controller = new AbortController();
    fetchScanVolume(
      datasetId,
      meta,
      (p) => useScanStore.getState().setProgress(p),
      controller.signal,
    )
      .then((v) => useScanStore.getState().setVolume(datasetId, v))
      .catch((e: unknown) => {
        if (!controller.signal.aborted) {
          // A lost connection gives a TypeError with the browser's own wording
          // ("Failed to fetch", "network error"), which means little to the
          // user, so a plain message replaces it.
          useScanStore
            .getState()
            .setError(
              datasetId,
              e instanceof TypeError
                ? 'The scan could not be loaded: the connection was lost.'
                : e instanceof Error
                  ? e.message
                  : String(e),
            );
        }
      });
    return () => {
      controller.abort();
      useScanStore.getState().reset();
    };
  }, [datasetId, meta, loadAttempt]);

  // The window chosen is kept for the next visit to this scan.
  useEffect(() => {
    if (volume) rememberWindow(datasetId, win);
  }, [datasetId, win, volume]);

  // The annotation coordinate space, as the video player sets it.
  useEffect(() => {
    if (coordSize) useViewportStore.getState().setVideoSize(coordSize);
  }, [coordSize]);

  // The canvas becomes "the video element" once the voxels have loaded.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !volume) return;
    const [nz, ny, nx] = volume.shape;
    canvas.width = nx;
    canvas.height = ny;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const image = ctx.createImageData(nx, ny);
    const picture = makeScanPicture(canvas, {
      frames: nz,
      fps: 1,
      draw: (frame) => {
        drawPlane(volume, 'axial', frame, lutRef.current, image.data, viewRef.current);
        ctx.putImageData(image, 0, 0);
      },
    });
    pictureRef.current = picture;
    const pb = usePlaybackStore.getState();
    pb.setVideoElement(picture.element);
    picture.showFrame(pb.currentFrame);
    settle();
    return () => {
      pictureRef.current = null;
      if (usePlaybackStore.getState().videoElement === picture.element) {
        usePlaybackStore.getState().setVideoElement(null);
      }
    };
  }, [volume]);

  // The slice and the window follow the editor's state, except during a capture
  // (Propagate, YOLO), which controls the picture itself while it runs and gives
  // it back afterwards.
  const capturing = usePlaybackStore((s) => s.capturing);
  useEffect(() => {
    const picture = pictureRef.current;
    if (!picture || capturing) return;
    picture.showFrame(currentFrame);
    settle();
  }, [currentFrame, lut, view, capturing]);

  // Cine playback: one slice after another, within the sample's frames.
  useEffect(() => {
    if (!isPlaying || !volume) return;
    const id = setInterval(
      () => {
        const pb = usePlaybackStore.getState();
        const next = pb.currentFrame + 1;
        if (next > effectiveEnd(pb) || next >= volume.shape[0]) {
          pb.setIsPlaying(false);
          return;
        }
        pb.setCurrentFrame(next);
      },
      1000 / (CINE_SLICES_PER_SECOND * Math.max(0.1, playbackSpeed)),
    );
    return () => clearInterval(id);
  }, [isPlaying, playbackSpeed, volume]);

  // Pointer events are listened for on the window, because the drawing layer
  // lies over the canvas and receives them. These listeners show the value under
  // the mouse, handle the measuring tools and Paint/Erase, and (with the Select
  // tool) change the window on a right-button drag.
  useEffect(() => {
    const inside = (e: { clientX: number; clientY: number }) => {
      const r = canvasRef.current?.getBoundingClientRect();
      return (
        !!r &&
        r.width > 0 &&
        e.clientX >= r.left &&
        e.clientX < r.right &&
        e.clientY >= r.top &&
        e.clientY < r.bottom
      );
    };
    // The voxel under the mouse on the axial view, shown at its bottom left.
    const onMove = (e: PointerEvent) => {
      const canvas = canvasRef.current;
      const { volume: vol, hover, setHover } = useScanStore.getState();
      if (!canvas || !vol) return;
      if (!inside(e)) {
        if (hover?.view === 'axial') setHover(null);
        return;
      }
      const r = canvas.getBoundingClientRect();
      const x = Math.floor(((e.clientX - r.left) / r.width) * vol.shape[2]);
      const y = Math.floor(((e.clientY - r.top) / r.height) * vol.shape[1]);
      const z = pictureRef.current?.shown() ?? usePlaybackStore.getState().currentFrame;
      const value = voxelAt(vol, z, y, x);
      setHover(value === null ? null : { view: 'axial', x, y, z, value });
    };
    // Where on the slice a pointer is, in voxels (not rounded).
    const at = (e: { clientX: number; clientY: number }): [number, number] => {
      const r = canvasRef.current!.getBoundingClientRect();
      const [, ny, nx] = useScanStore.getState().volume!.shape;
      return [((e.clientX - r.left) / r.width) * nx, ((e.clientY - r.top) / r.height) * ny];
    };
    const shownSlice = () =>
      pictureRef.current?.shown() ?? usePlaybackStore.getState().currentFrame;
    const newId = () => `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    // A length or an ellipse: press at one end and drag to the other.
    const dragMeasure = (kind: 'length' | 'ellipse', e: PointerEvent) => {
      const z = shownSlice();
      const a = at(e);
      const id = newId();
      const store = useScanStore.getState();
      store.setDraft({ id, kind, z, a, b: a });
      const drag = (ev: PointerEvent) =>
        useScanStore.getState().setDraft({ id, kind, z, a, b: at(ev) });
      const up = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', drag);
        window.removeEventListener('pointerup', up);
        const b = at(ev);
        // A click without a drag measures nothing.
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.5) useScanStore.getState().setDraft(null);
        else useScanStore.getState().addMeasure({ id, kind, z, a, b });
      };
      window.addEventListener('pointermove', drag);
      window.addEventListener('pointerup', up);
    };
    // An angle takes three clicks: the end of the first arm, the corner, and the
    // end of the second arm. The lines follow the mouse between clicks.
    const angleClick = (e: PointerEvent) => {
      const store = useScanStore.getState();
      const p = at(e);
      const d = store.draft;
      if (!d || d.kind !== 'angle' || d.plane || d.z !== shownSlice()) {
        store.setDraft({ id: newId(), kind: 'angle', z: shownSlice(), a: p, vertex: p, b: p });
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
    // Paint or Erase: a drag covers the voxels under the brush on this slice. On
    // release, the object's outlines on this slice are traced again from them.
    const brush = (mode: 'paint' | 'erase', e: PointerEvent) => {
      const vol = useScanStore.getState().volume!;
      const [, ny, nx] = vol.shape;
      const z = shownSlice();
      const half = useScanStore.getState().brushMm / 2;
      const radius: [number, number] = [half / meta.spacing[0], half / meta.spacing[1]];
      const covered = new Set<number>();
      const preview = brushRef.current;
      if (preview) {
        preview.width = nx;
        preview.height = ny;
      }
      const ctx = preview?.getContext('2d') ?? null;
      const stamp = (a: [number, number], b: [number, number]) => {
        // The rows of this slice are used as the "slices" of a Stroke, so the
        // same brush code applies.
        const rows: Stroke = new Map();
        stampLine(rows, a, b, radius, nx, ny);
        for (const [y, xs] of rows) {
          for (const x of xs) {
            if (covered.has(y * nx + x)) continue;
            covered.add(y * nx + x);
            if (ctx) {
              ctx.fillStyle = mode === 'paint' ? '#facc15' : '#f8fafc';
              ctx.fillRect(x, y, 1, 1);
            }
          }
        }
      };
      let last = at(e);
      stamp(last, last);
      const drag = (ev: PointerEvent) => {
        const next = at(ev);
        stamp(last, next);
        last = next;
      };
      const up = () => {
        window.removeEventListener('pointermove', drag);
        window.removeEventListener('pointerup', up);
        ctx?.clearRect(0, 0, nx, ny);
        const vs = useViewportStore.getState().videoSize;
        const why = applyStroke(new Map([[z, covered]]), mode, {
          plane: 'axial',
          index: z,
          nx,
          ny,
          scale: [vs.width > 0 ? vs.width / nx : 1, vs.height > 0 ? vs.height / ny : 1],
        });
        if (why) useToastStore.getState().add('warning', why);
      };
      window.addEventListener('pointermove', drag);
      window.addEventListener('pointerup', up);
    };
    const onDown = (e: PointerEvent) => {
      if (!inside(e) || !useScanStore.getState().volume) return;
      // A click on a control lying over the slice (the brush bar's lists, a
      // button) belongs to that control, not to the brush. Otherwise the brush
      // size could not be chosen.
      const target = e.target as Element | null;
      if (
        target?.closest?.(
          'button, select, input, textarea, a, label, [role="dialog"], [data-testid="brush-bar"]',
        )
      ) {
        return;
      }
      const active = useEditorUIStore.getState().activeTool;
      if ((active === 'paint' || active === 'erase') && e.button === 0) {
        // This listener runs in the capture phase, before the drawing layer, and
        // preventing the default also stops the mouse events that layer reads.
        e.preventDefault();
        e.stopPropagation();
        brush(active, e);
        return;
      }
      const tool = useScanStore.getState().measureTool;
      // A measuring tool takes the left button from the drawing tools.
      if (tool && e.button === 0) {
        e.preventDefault();
        e.stopPropagation();
        if (tool === 'angle') angleClick(e);
        else dragMeasure(tool, e);
        return;
      }
      if (useEditorUIStore.getState().activeTool !== 'select') return;
      // Shift + drag: a length, in mm.
      if (e.button === 0 && e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        dragMeasure('length', e);
        return;
      }
      if (e.button !== 2) return;
      e.preventDefault();
      e.stopPropagation();
      const start = useScanStore.getState().window;
      const range = Math.max(1, meta.range[1] - meta.range[0]);
      const x0 = e.clientX;
      const y0 = e.clientY;
      const drag = (ev: PointerEvent) =>
        useScanStore
          .getState()
          .setWindow(dragWindow(start, ev.clientX - x0, ev.clientY - y0, range));
      const up = () => {
        window.removeEventListener('pointermove', drag);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', drag);
      window.addEventListener('pointerup', up);
    };
    // The angle's free end follows the mouse.
    const onAngleMove = (e: PointerEvent) => {
      const d = useScanStore.getState().draft;
      // An angle on a side view follows the mouse there.
      if (!d || d.kind !== 'angle' || d.plane) return;
      if (!canvasRef.current || !useScanStore.getState().volume) return;
      const p = at(e);
      useScanStore
        .getState()
        .setDraft(angleStage.current === 1 ? { ...d, vertex: p, b: p } : { ...d, b: p });
    };
    // No context menu over the scan after a right-button window drag.
    const onMenu = (e: MouseEvent) => {
      if (inside(e) && useEditorUIStore.getState().activeTool === 'select') e.preventDefault();
    };
    // Escape turns the measuring tool off and discards the measurement in
    // progress, as it leaves the other tools. The measurements made stay. It is
    // ignored in a text box or a list, where Escape gives the keyboard back to
    // the editor.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (
        e.target instanceof HTMLElement &&
        (e.target.closest('input, textarea, select') || e.target.isContentEditable)
      ) {
        return;
      }
      const store = useScanStore.getState();
      if (!store.draft && !store.measureTool) return;
      angleStage.current = 0;
      store.setMeasureTool(null);
    };
    window.addEventListener('pointermove', onAngleMove);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('contextmenu', onMenu, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointermove', onAngleMove);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('contextmenu', onMenu, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [meta.range, meta.spacing]);

  return (
    <div className="relative w-full h-full bg-black">
      <canvas
        ref={canvasRef}
        className="block w-full h-full"
        aria-label="Axial slice"
        data-testid="scan-axial"
      />
      <canvas
        ref={brushRef}
        className="absolute inset-0 w-full h-full opacity-50 pointer-events-none"
        aria-hidden
      />
      <ScanBrushCursor
        target={canvasRef}
        pxPerMm={(r) => [
          r.width / (meta.shape[2] * meta.spacing[0]),
          r.height / (meta.shape[1] * meta.spacing[1]),
        ]}
      />
      {!volume && (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-gray-300">
          {error ? (
            <span className="text-red-300 px-4 text-center">{error}</span>
          ) : (
            <span>Loading scan{progress ? ` ${Math.round(progress * 100)}%` : '…'}</span>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Shown over the views when the scan's voxels could not be loaded: the reason,
 * shown at once, with a Retry button. Loading is also tried again when the
 * browser comes back online.
 */
export function ScanLoadFailed() {
  const error = useScanStore((s) => s.error);
  useEffect(() => {
    if (!error) return;
    const retry = () => useScanStore.getState().retryLoad();
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [error]);
  if (!error) return null;
  return (
    <div
      role="alert"
      className="absolute inset-0 z-[45] flex items-center justify-center bg-slate-900/90"
    >
      <div className="flex flex-col items-center gap-3 rounded-lg bg-slate-800 px-4 py-3 text-center text-sm text-white shadow-lg">
        <span>{error}</span>
        <button
          className="rounded border border-slate-500 px-3 py-1.5 text-xs hover:bg-slate-700"
          onClick={() => useScanStore.getState().retryLoad()}
        >
          Retry
        </button>
      </div>
    </div>
  );
}

/**
 * The information a PACS viewer shows over the image, fixed to the view's
 * corners at any zoom: the orientation letters at the edges, the scan's
 * description at the top left, the window at the top right (out of the way of
 * the slice line when the view is narrow), and the slice, its position, its
 * thickness and the value under the mouse at the bottom left. It lies over the drawing layer and lets every
 * click through.
 */
export function ScanOverlay({ meta }: { meta: ScanMeta }) {
  const volume = useScanStore((s) => s.volume);
  const win = useScanStore((s) => s.window);
  const slab = useScanStore((s) => s.slab);
  // For a slab of several slices, show its thickness and how the slices are
  // combined. For a single slice, show the spacing between slices, which is what
  // the scan provides. It is labelled "Spacing" rather than "Thickness" because
  // slices may be thicker than the distance between them.
  const slices = slabSlices(slab.mm, 'axial', meta.spacing);
  const thickness =
    slices > 1
      ? `Thickness ${roundMm(slices * meta.spacing[2])} mm ${SLAB_NAMES[slab.mode]}`
      : `Spacing ${roundMm(meta.spacing[2])} mm`;
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const hover = useScanStore((s) => (s.hover?.view === 'axial' ? s.hover : null));
  if (!volume) return null;
  const [nz] = meta.shape;
  const z = Math.min(nz - 1, Math.max(0, currentFrame));
  // The slice's height in the patient (mm, positive towards the head): slice
  // 0 is the highest, and each one is a slice's spacing lower.
  const position = meta.origin[2] - z * meta.spacing[2];
  return (
    <div className="absolute inset-0 pointer-events-none z-20" data-testid="scan-overlay">
      <MeasureLayer meta={meta} />
      <Corner pos="left-1 top-1/2 -translate-y-1/2">R</Corner>
      <Corner pos="right-1 top-1/2 -translate-y-1/2">L</Corner>
      <Corner pos="top-1 left-1/2 -translate-x-1/2">A</Corner>
      <Corner pos="bottom-1 left-1/2 -translate-x-1/2">P</Corner>
      <Info pos="top-1 left-2 text-left">
        {['Axial', meta.modality, meta.description].filter(Boolean).join(' · ')}
      </Info>
      {/* One fact per line, placed above the P at the bottom so that the text
          does not run into it in a narrow view. */}
      <Info pos="bottom-6 left-2 text-left" testId="scan-slice-info">
        {`Slice ${z + 1} / ${nz}`}
        <br />
        {`Position ${position.toFixed(1)} mm`}
        <br />
        {thickness}
        {hover && (
          <>
            <br />
            <span data-testid="scan-axial-value">
              {`x ${hover.x + 1}, y ${hover.y + 1}: ${showValue(meta, hover.value)}${meta.hounsfield ? ' HU' : ''}`}
            </span>
          </>
        )}
      </Info>
      <Info pos="top-1 right-2 text-right" testId="scan-window-info">
        {`W ${showReal(meta, realWindow(meta, win).width)} · L ${showReal(meta, realWindow(meta, win).center)}`}
      </Info>
    </div>
  );
}

const SLAB_NAMES = { mip: 'MIP', minip: 'MinIP', avg: 'average' } as const;

/** Marks the slice as shown. A canvas draws at once, so unlike a video there is
 *  no frame confirmation to wait for. */
function settle() {
  const pb = usePlaybackStore.getState();
  pb.setPictureShown(true);
  pb.setFrameUnconfirmed(false);
  pb.setFrameStuck(false);
  pb.setIsSeeking(false);
}

function Corner({ pos, children }: { pos: string; children: string }) {
  return (
    <span
      className={`absolute ${pos} text-sm font-semibold text-amber-300/90 select-none pointer-events-none`}
    >
      {children}
    </span>
  );
}

function Info({
  pos,
  children,
  testId,
}: {
  pos: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      className={`absolute ${pos} text-[13px] leading-snug text-gray-100 tabular-nums select-none pointer-events-none [text-shadow:0_0_3px_#000]`}
    >
      {children}
    </div>
  );
}

/**
 * The measurements on the slice shown (lengths in mm, angles in degrees,
 * ellipses with the values inside them), and the one being made, drawn over
 * the slice wherever the view is zoomed or moved.
 */
function MeasureLayer({ meta }: { meta: ScanMeta }) {
  const measures = useShownMeasures();
  const draft = useScanStore((s) => s.draft);
  const volume = useScanStore((s) => s.volume);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const zoom = useViewportStore((s) => s.zoom);
  const pan = useViewportStore((s) => s.stagePosition);
  const ref = useRef<SVGSVGElement>(null);
  // Where the slice lies in the view, measured once it has been laid out.
  const [place, setPlace] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  // Measured again when the view changes size (another layout, the panel
  // dragged wider), not only when the slice moves in it.
  const [resized, setResized] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setResized((n) => n + 1));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const canvas = document.querySelector('[data-testid="scan-axial"]');
    const box = ref.current?.getBoundingClientRect();
    const r = canvas?.getBoundingClientRect();
    setPlace(
      box && r ? { x: r.left - box.left, y: r.top - box.top, w: r.width, h: r.height } : null,
    );
  }, [measures, draft, zoom, pan, currentFrame, resized]);
  const [, ny, nx] = meta.shape;
  const to = (p: XY): XY =>
    place ? [place.x + (p[0] / nx) * place.w, place.y + (p[1] / ny) * place.h] : [0, 0];
  const shown = [...measures, ...(draft ? [draft] : [])].filter(
    (m) => !m.plane && m.z === currentFrame,
  );
  return (
    <svg ref={ref} className="absolute inset-0 w-full h-full" data-testid="scan-measures">
      {place &&
        shown.map((m) => <MeasureMark key={m.id} m={m} to={to} meta={meta} volume={volume} />)}
    </svg>
  );
}
