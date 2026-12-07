import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import { useScanStore } from '../../stores/editor/scanStore';
import type { ScanMeta } from '../../types';
import { localStore } from '../../lib/safeStorage';
import ScanControls from './ScanControls';
import ScanPlaneView from './ScanPlaneView';

/** Storage key for whether the panel is folded away, remembered in this browser. */
const FOLDED_NAME = 'scanPanelFolded';

function readFolded(): boolean {
  return localStore.get(FOLDED_NAME) === '1';
}

/** Storage key for the panel's width, set by dragging its left edge and
 *  remembered in this browser. */
const WIDTH_NAME = 'scanPanelWidth';
const PANEL_WIDTH = { min: 224, max: 760, start: 460 };

function readWidth(): number {
  const v = Number(localStore.get(WIDTH_NAME));
  return v >= PANEL_WIDTH.min && v <= PANEL_WIDTH.max ? v : PANEL_WIDTH.start;
}

/**
 * Clamps a panel width to the panel's bounds and to its share of the room it
 * shares with the axial view, so that the axial view always keeps the larger
 * part. The panel takes at most half of the room when it contains the side
 * views ("Axial large"), and at most a third when it has only the controls
 * ("Three views", whose views share the rest). The room excludes the toolbar,
 * an open tool panel (Track, TotalSegmentator) and the right sidebar, because a
 * fixed share of the whole window would leave the views too little space when
 * a tool panel is open on a small screen. Where the room cannot be measured,
 * the limit is 60% of the window.
 */
function fitWidth(w: number, room: number | null, share: number): number {
  const allowed = room === null ? window.innerWidth * 0.6 : room * share;
  const most = Math.max(PANEL_WIDTH.min, Math.min(PANEL_WIDTH.max, allowed));
  return Math.round(Math.min(most, Math.max(PANEL_WIDTH.min, w)));
}

/**
 * Measures the room the panel shares with the axial view: from the left edge of
 * the axial view's area (the element with data-axial-area, in the same editor
 * row as the panel's slot) to the panel's right edge. It is measured again
 * whenever either element changes size (the window is resized, a tool panel
 * opens). Returns null where there is no such area.
 */
function useSharedRoom(panel: React.RefObject<HTMLDivElement | null>, on: boolean) {
  const [room, setRoom] = useState<number | null>(null);
  useLayoutEffect(() => {
    const slot = panel.current?.parentElement;
    const area = slot?.parentElement?.querySelector<HTMLElement>(':scope > [data-axial-area]');
    if (!on || !slot || !area) return;
    const measure = () => {
      const w = slot.getBoundingClientRect().right - area.getBoundingClientRect().left;
      setRoom(w > 0 ? w : null);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [panel, on]);
  return room;
}

/**
 * The panel beside a CT scan's axial view. It has the scan controls
 * (ScanControls) and, in the "Axial large" layout, the coronal and sagittal
 * views through the crosshair, showing the shapes where the planes cut them. A
 * click on the coronal or sagittal view moves the crosshair there and the axial
 * view to that slice (as the reference lines of a PACS viewer do). The mouse
 * wheel moves through each view's own plane, and a right-button drag changes
 * the window. Dragging the panel's left edge makes it wider or narrower, and
 * the panel can be folded away to give the axial view more room. In the other
 * layouts the views are laid out with the axial view instead (ScanViewsGrid).
 */
export default function ScanSidePanel({ meta }: { meta: ScanMeta }) {
  const [folded, setFolded] = useState(readFolded);
  const [width, setWidth] = useState(readWidth);
  const volume = useScanStore((s) => s.volume);
  const layout = useScanStore((s) => s.layout);
  const rootRef = useRef<HTMLDivElement>(null);
  const room = useSharedRoom(rootRef, !folded);
  const share = layout === 'side' ? 1 / 2 : 1 / 3;
  // The chosen width, reduced to what the room allows. The chosen width itself
  // is kept, so the panel returns to it when there is room again (for example
  // when a tool panel closes).
  const fitted = fitWidth(width, room, share);
  // Where storage is refused the width is not remembered, but it stays as
  // dragged on this page.
  const keepWidth = (w: number) => localStore.set(WIDTH_NAME, String(w));
  const onEdgeDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = fitted;
    let last = w0;
    const onMove = (ev: PointerEvent) => {
      // Dragging to the left makes the panel wider.
      last = fitWidth(w0 + (x0 - ev.clientX), room, share);
      setWidth(last);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      keepWidth(last);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };
  const onEdgeKey = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowLeft' ? 24 : e.key === 'ArrowRight' ? -24 : 0;
    if (!step) return;
    e.preventDefault();
    const next = fitWidth(fitted + step, room, share);
    setWidth(next);
    keepWidth(next);
  };
  const fold = (value: boolean) => {
    setFolded(value);
    localStore.set(FOLDED_NAME, value ? '1' : '0');
  };

  if (folded) {
    return (
      <div className="h-full w-8 flex flex-col items-center bg-black border-l border-[#334155]">
        <button
          type="button"
          onClick={() => fold(false)}
          aria-label="Show the scan controls"
          title="Show the scan controls"
          className="mt-2 p-1 rounded text-gray-300 hover:bg-[#1f2937]"
        >
          <ChevronLeft size={16} />
        </button>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className="relative h-full flex flex-col gap-2 p-2 bg-black border-l border-[#334155] text-xs text-gray-300 overflow-y-auto"
      style={{ width: layout === 'side' ? fitted : Math.min(fitted, 300) }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Width of the side views"
        aria-valuemin={PANEL_WIDTH.min}
        aria-valuemax={PANEL_WIDTH.max}
        aria-valuenow={fitted}
        tabIndex={0}
        title="Drag to make the side views wider or narrower"
        onPointerDown={onEdgeDown}
        onKeyDown={onEdgeKey}
        className="absolute left-0 inset-y-0 w-1.5 cursor-col-resize hover:bg-blue-500/40 focus-visible:bg-blue-500/40 focus-visible:outline-none z-10"
      />
      <ScanControls
        meta={meta}
        onFold={() => fold(true)}
        planes={
          layout === 'side' ? (
            volume ? (
              <>
                <ScanPlaneView plane="coronal" meta={meta} volume={volume} />
                <ScanPlaneView plane="sagittal" meta={meta} volume={volume} />
              </>
            ) : (
              <div className="text-gray-500">The other views appear once the scan is loaded.</div>
            )
          ) : null
        }
      />
    </div>
  );
}
