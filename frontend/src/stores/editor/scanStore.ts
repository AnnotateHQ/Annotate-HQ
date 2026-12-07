import { create } from 'zustand';
import type { ScanVolume, SlabMode } from '../../lib/scanVolume';
import type { Measure } from '../../lib/scanMeasure';
import type { ScanWindow } from '../../types';
import { localStore } from '../../lib/safeStorage';

/** How the three views are laid out: the axial view large with the others
 *  beside it, the three side by side, or two by two (the fourth square has
 *  the controls). Saved in this browser. */
export type ScanLayout = 'side' | 'row' | 'grid';
/** How "Three views" places its views (see rowArrangement). */
export type RowArrangement = 'row' | 'stacked' | 'column';
const LAYOUT_NAME = 'scanLayout';

function readLayout(): ScanLayout {
  const v = localStore.get(LAYOUT_NAME);
  return v === 'row' || v === 'grid' ? v : 'side';
}

/** A measuring tool chosen in the side panel, or none (Shift+drag still
 *  measures a length with the select tool). */
export type MeasureTool = 'length' | 'angle' | 'ellipse';
/** One of the three views of a scan. */
type ScanView = 'axial' | 'coronal' | 'sagittal';

/** The voxel under the mouse, on the view it is over, and its stored value. */
interface ScanHover {
  view: ScanView;
  x: number;
  y: number;
  z: number;
  value: number;
}

/**
 * A CT scan open in the editor: its voxels once downloaded, the window it is
 * shown through, and the point the three views cross at. The axial slice is
 * the playback store's current frame; the crosshair's x (sagittal plane) and
 * y (coronal plane) are kept here, in voxels.
 */
interface ScanState {
  /** Whether the dataset open in the editor is a CT scan (from its kind),
   *  whether or not its voxels have loaded. The editor's wording and tools
   *  depend on it. */
  isScan: boolean;
  /** The dataset whose voxels are in memory (they are dropped when another
   *  is opened). */
  datasetId: string | null;
  volume: ScanVolume | null;
  /** 0..1 while downloading; null once loaded (or before it starts). */
  progress: number | null;
  error: string | null;
  /** Counts the tries to load the voxels: Retry after an error adds one, and
   *  the viewer downloads them again. */
  loadAttempt: number;
  window: ScanWindow;
  /** The coronal plane's row (y) and the sagittal plane's column (x). */
  cross: { x: number; y: number };
  /** The sample's measurements (lengths, angles, ellipses), each on its
   *  slice or plane: the user's own, and other people's where the user sees
   *  every annotator's work. They are not annotations. The user's own are
   *  saved with their work (useScanMeasures). */
  measures: Measure[];
  /** The sample whose measurements are loaded; null while they load, or when
   *  they could not be. Nothing is saved until they are loaded. */
  measuresSample: string | null;
  /** The user's own measurements as last loaded or saved (ownMeasuresKey). */
  savedMeasures: string;
  /** The voxel under the mouse, shown at the bottom left of its view. */
  hover: ScanHover | null;
  /** The measurement being drawn, shown while it is drawn and added to
   *  `measures` once finished. */
  draft: Measure | null;
  measureTool: MeasureTool | null;
  layout: ScanLayout;
  /** How the "Three views" layout places its views in the room it has
   *  (ScanViewsGrid measures this): three in a row; the axial view in two
   *  thirds of the width with the other two stacked in the last third; or,
   *  in a room much taller than wide, the three in a column. */
  rowArrangement: RowArrangement;
  /** Inverted greyscale: bone shows dark on a light background instead of
   *  white on black. */
  invert: boolean;
  /** A thick slice (slab): `mm` millimetres through the plane, combined by
   *  taking the brightest voxel (MIP), the darkest (MinIP) or the average.
   *  0 turns it off. */
  slab: { mm: number; mode: SlabMode };
  /** The Paint and Erase tools' brush, this many mm across (on any view). */
  brushMm: number;
  /** The view last clicked or scrolled, as in a PACS viewer: it has a
   *  coloured outline, and the arrow and Page keys move through it. */
  activeView: ScanView;

  setIsScan: (v: boolean) => void;
  begin: (datasetId: string, window: ScanWindow, cross: { x: number; y: number }) => void;
  setDraft: (m: Measure | null) => void;
  addMeasure: (m: Measure) => void;
  removeMeasure: (id: string) => void;
  /** Removes all of the user's own measurements; other people's stay. */
  clearMeasures: () => void;
  /** The measurements of ``sampleId`` (null: none loaded), and ``saved``, the
   *  user's own as stored. */
  loadMeasures: (sampleId: string | null, measures: Measure[], saved: string) => void;
  /** The user's own measurements, ``saved``, are now stored for ``sampleId``. */
  markMeasuresSaved: (sampleId: string, saved: string) => void;
  setHover: (h: ScanHover | null) => void;
  setMeasureTool: (t: MeasureTool | null) => void;
  setLayout: (l: ScanLayout) => void;
  setRowArrangement: (v: RowArrangement) => void;
  setInvert: (v: boolean) => void;
  setSlab: (s: ScanState['slab']) => void;
  setBrushMm: (mm: number) => void;
  setActiveView: (v: ScanView) => void;
  /** Moves the coronal view by `step` rows or the sagittal view by `step`
   *  columns, within the scan. */
  stepPlane: (plane: 'coronal' | 'sagittal', step: number) => void;
  setProgress: (p: number | null) => void;
  setVolume: (datasetId: string, volume: ScanVolume) => void;
  setError: (datasetId: string, message: string) => void;
  retryLoad: () => void;
  setWindow: (w: ScanWindow) => void;
  setCross: (c: { x: number; y: number }) => void;
  reset: () => void;
}

const initial = {
  datasetId: null,
  volume: null,
  progress: null,
  error: null,
  window: { center: 40, width: 400 },
  cross: { x: 0, y: 0 },
  hover: null,
  draft: null,
  measureTool: null,
  invert: false,
  slab: { mm: 0, mode: 'mip' as SlabMode },
  brushMm: 5,
  activeView: 'axial' as ScanView,
};

export const useScanStore = create<ScanState>((set, get) => ({
  ...initial,
  // Not in `initial`: they belong to the sample, not to the scan, and are
  // loaded and cleared with it (useScanMeasures).
  measures: [],
  measuresSample: null,
  savedMeasures: '[]',
  layout: readLayout(),
  // Measured from the space the views have, which does not change with
  // another scan, so it is not in `initial`.
  rowArrangement: 'row',
  setRowArrangement: (rowArrangement) => set({ rowArrangement }),
  // Not in `initial`, so the viewer's begin and reset leave it as the page
  // set it.
  isScan: false,
  setIsScan: (isScan) => set({ isScan }),
  // Not in `initial` either: the viewer downloads the voxels again whenever
  // it changes.
  loadAttempt: 0,
  retryLoad: () => set({ loadAttempt: get().loadAttempt + 1, error: null, progress: 0 }),
  begin: (datasetId, window, cross) => set({ ...initial, datasetId, window, cross, progress: 0 }),
  setDraft: (draft) => set({ draft }),
  addMeasure: (m) => set({ measures: [...get().measures, m], draft: null }),
  removeMeasure: (id) => set({ measures: get().measures.filter((m) => m.id !== id) }),
  clearMeasures: () => set({ measures: get().measures.filter((m) => m.createdById), draft: null }),
  loadMeasures: (measuresSample, measures, savedMeasures) =>
    set({ measuresSample, measures, savedMeasures, draft: null }),
  markMeasuresSaved: (sampleId, savedMeasures) => {
    if (get().measuresSample === sampleId) set({ savedMeasures });
  },
  setHover: (hover) => set({ hover }),
  setMeasureTool: (measureTool) => set({ measureTool, draft: null }),
  setLayout: (layout) => {
    set({ layout });
    // Where the browser refuses storage, the choice is not saved and only
    // applies to this page.
    localStore.set(LAYOUT_NAME, layout);
  },
  setInvert: (invert) => set({ invert }),
  setSlab: (slab) => set({ slab }),
  setBrushMm: (brushMm) => set({ brushMm }),
  setActiveView: (activeView) => set({ activeView }),
  stepPlane: (plane, step) => {
    const { volume, cross } = get();
    if (!volume) return;
    const [, ny, nx] = volume.shape;
    set({
      cross:
        plane === 'coronal'
          ? { x: cross.x, y: Math.min(ny - 1, Math.max(0, cross.y + step)) }
          : { x: Math.min(nx - 1, Math.max(0, cross.x + step)), y: cross.y },
    });
  },
  setProgress: (progress) => set({ progress }),
  // A download that ends after another scan was opened is dropped.
  setVolume: (datasetId, volume) => {
    if (get().datasetId === datasetId) set({ volume, progress: null, error: null });
  },
  setError: (datasetId, error) => {
    if (get().datasetId === datasetId) set({ error, progress: null });
  },
  setWindow: (window) => set({ window }),
  setCross: (cross) => set({ cross }),
  reset: () => set({ ...initial, layout: get().layout }),
}));

/** For requests where the server renders the slices (Track, Detect): the
 *  display window on screen when a scan is open, nothing for a video. */
export function scanWindow(): { scan_window?: ScanWindow } {
  const { datasetId, window } = useScanStore.getState();
  return datasetId !== null ? { scan_window: window } : {};
}

/** Whether the dataset open in the editor is a CT scan, for the editor's
 *  wording and tools. */
export function useIsScan(): boolean {
  return useScanStore((s) => s.isScan || s.datasetId !== null);
}

/** The same, outside React. */
export function isScanOpen(): boolean {
  const s = useScanStore.getState();
  return s.isScan || s.datasetId !== null;
}
