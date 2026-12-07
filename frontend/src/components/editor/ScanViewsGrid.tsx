import { useLayoutEffect, useRef } from 'react';
import { useScanStore, type RowArrangement } from '../../stores/editor/scanStore';
import type { ScanMeta } from '../../types';
import ScanControls from './ScanControls';
import ScanPlaneView from './ScanPlaneView';

/** The narrowest a view of "Three views" may be, in px, before the views are
 *  arranged otherwise than in a row. */
const ROW_VIEW_MIN = 360;

/**
 * How "Three views" places its views in a room of this size. Three in a row
 * when each gets at least ROW_VIEW_MIN. Otherwise the axial view takes two
 * thirds of the width and the other two are stacked in the last third, unless
 * the room is so much taller than wide (a narrow window) that three views in
 * a column are each larger than the axial view would be.
 */
function arrangeRow(width: number, height: number): RowArrangement {
  if (width <= 0 || width / 3 >= ROW_VIEW_MIN) return 'row';
  const stackedAxial = Math.min((2 * width) / 3, height);
  const inColumn = Math.min(width, height / 3);
  return inColumn > stackedAxial ? 'column' : 'stacked';
}

/**
 * Lays out the coronal and sagittal views with the axial view in the "Three
 * views" and "2 × 2" layouts. In "Three views" they sit in a row beside the
 * axial view (or as arrangeRow decides). In "2 × 2" the axial view takes the
 * first square, the other two views take the square to its right and the one
 * below it, and the controls take the fourth.
 */
export default function ScanViewsGrid({ meta }: { meta: ScanMeta }) {
  const volume = useScanStore((s) => s.volume);
  const layout = useScanStore((s) => s.layout);
  const arrangement = useScanStore((s) => s.rowArrangement);
  // The room the views share, measured while in a row.
  const roomRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = roomRef.current;
    if (layout !== 'row' || !el) return;
    const fit = () => {
      const r = el.getBoundingClientRect();
      useScanStore.getState().setRowArrangement(arrangeRow(r.width, r.height));
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    // On the next frame: a new arrangement set inside the observer's own call
    // resizes the room it watches, which browsers report as a resize loop.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [layout]);
  if (layout === 'side') return null;
  // The axial view's background, so the three look alike.
  const cell = 'absolute border-l border-t border-[#334155] bg-black';
  const place = (inRow: string, inStack: string, inColumn: string, inGrid: string) =>
    layout === 'row' ? { row: inRow, stacked: inStack, column: inColumn }[arrangement] : inGrid;
  const views = volume ? (
    <>
      <div
        className={`${cell} ${place('left-1/3 w-1/3 inset-y-0', 'left-2/3 w-1/3 top-0 h-1/2', 'inset-x-0 top-1/3 h-1/3', 'left-1/2 top-0 w-1/2 h-1/2')}`}
        data-testid="scan-coronal-cell"
      >
        <ScanPlaneView plane="coronal" meta={meta} volume={volume} fill />
      </div>
      <div
        className={`${cell} ${place('left-2/3 w-1/3 inset-y-0', 'left-2/3 w-1/3 top-1/2 h-1/2', 'inset-x-0 top-2/3 h-1/3', 'left-0 top-1/2 w-1/2 h-1/2')}`}
        data-testid="scan-sagittal-cell"
      >
        <ScanPlaneView plane="sagittal" meta={meta} volume={volume} fill />
      </div>
    </>
  ) : null;
  return (
    <>
      {layout === 'row' && (
        <div
          ref={roomRef}
          className="absolute inset-0 pointer-events-none"
          aria-hidden
          data-testid="scan-views-room"
        />
      )}
      {views}
      {layout === 'grid' && (
        <div
          className={`${cell} left-1/2 top-1/2 w-1/2 h-1/2 p-2 flex flex-col gap-2 text-xs text-gray-300 overflow-y-auto`}
        >
          <ScanControls meta={meta} />
        </div>
      )}
    </>
  );
}
