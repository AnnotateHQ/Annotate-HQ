/**
 * A CT scan's voxels in the browser: downloaded once, then drawn plane by
 * plane through a window, as a radiology viewer does.
 *
 * The voxels are int16 (Hounsfield units for a CT), z then y then x, reoriented
 * to LPI by the server (backend scan_service): x runs to the patient's left,
 * y to the back, z to the feet, so slice 0 is the highest, as a PACS orders a
 * CT. So:
 *  - axial slice z, drawn as stored, has the patient's right on the left of
 *    the screen and the front at the top (the radiological convention);
 *  - a coronal plane (fixed y) and a sagittal plane (fixed x) have the head
 *    at the top: their rows are the slices in order;
 *  - sagittal columns run from the front (left of the screen) to the back.
 */
import { bearer, sendWithSession } from '../api/sessionFetch';
import { API_BASE_URL } from '../api/base';
import type { ScanMeta, ScanWindow } from '../types';
import { roundMm } from './scanSeries';
import { localStore } from '@/lib/safeStorage';

export interface ScanVolume {
  /** The voxels, z then y then x. */
  voxels: Int16Array;
  /** [slices, rows, columns] */
  shape: [number, number, number];
}

/** A lookup table from each value (-32768 to 32767) to a grey: black below
 *  the window, white above it. It takes 64 KB and is rebuilt when the window
 *  changes. Greys are rounded down, as when the server draws slices
 *  (scan_service.window_to_8bit), so SAM2 and YOLO get the same picture
 *  whether the browser or the server drew it. */
export function windowLut({ center, width }: ScanWindow): Uint8Array {
  const lut = new Uint8Array(65536);
  const low = center - width / 2;
  const w = Math.max(width, 1e-6);
  for (let i = 0; i < 65536; i++) {
    // Multiplied before dividing, as the server does: exact where the grey
    // is a whole number, so both sides agree at the window's edges.
    const g = ((i - 32768 - low) * 255) / w;
    lut[i] = g <= 0 ? 0 : g >= 255 ? 255 : Math.floor(g);
  }
  return lut;
}

/** The size of a plane's picture, in voxels: [width, height]. */
export function planeSize(
  plane: 'axial' | 'coronal' | 'sagittal',
  shape: [number, number, number],
): [number, number] {
  const [z, y, x] = shape;
  if (plane === 'axial') return [x, y];
  if (plane === 'coronal') return [x, z];
  return [y, z];
}

/** The aspect ratio (height for a width of 1) that shows a plane's picture
 *  true to size. Voxels are often longer between slices than across them. */
export function planeAspect(
  plane: 'axial' | 'coronal' | 'sagittal',
  shape: [number, number, number],
  spacing: [number, number, number],
): number {
  const [w, h] = planeSize(plane, shape);
  const [sx, sy, sz] = spacing;
  const across = plane === 'sagittal' ? sy : sx;
  const down = plane === 'axial' ? sy : sz;
  return (h * down) / (w * across);
}

/** How the voxels of a thicker slice are combined: the brightest (MIP, for
 *  vessels and nodules), the darkest (MinIP, for airways) or their average. */
export type SlabMode = 'mip' | 'minip' | 'avg';

/** How a plane is shown, beyond its window. */
export interface PlaneView {
  /** Inverts the greys. */
  invert?: boolean;
  /** How many slices to combine, centred on the one shown (1 or less: that one only). */
  slab?: number;
  mode?: SlabMode;
}

/** How many planes a thicker slice of ``mm`` covers. The number is odd, so the
 *  slab is centred on the slice shown, and 1 when thick slices are off. */
export function slabSlices(
  mm: number,
  plane: 'axial' | 'coronal' | 'sagittal',
  spacing: [number, number, number],
): number {
  if (!(mm > 0)) return 1;
  const [sx, sy, sz] = spacing;
  const step = plane === 'axial' ? sz : plane === 'coronal' ? sy : sx;
  const n = Math.max(1, Math.round(mm / Math.max(step, 1e-6)));
  return n % 2 === 1 ? n : n + 1;
}

/** A thickness offered in the Thickness list: the mm asked for, the number of
 *  slices the scan actually shows for it, and the name of that thickness in mm. */
export interface SlabChoice {
  mm: number;
  slices: number;
  name: string;
}

/**
 * The thicknesses a scan can show on the axial view, from those asked for
 * (``mms``, 0 for one slice), each named by the thickness it actually gives.
 * A choice that gives no more than one slice is left out, and of two choices
 * that give the same slab, only the first is kept. On a 3 mm scan, for
 * example, "3 mm" would show one slice, and "5 mm" and "10 mm" the same 9 mm
 * slab.
 */
export function slabChoices(mms: number[], spacing: [number, number, number]): SlabChoice[] {
  const out: SlabChoice[] = [{ mm: 0, slices: 1, name: 'One slice' }];
  for (const mm of mms) {
    const slices = slabSlices(mm, 'axial', spacing);
    if (out.some((c) => c.slices === slices)) continue;
    out.push({ mm, slices, name: `${roundMm(slices * spacing[2])} mm` });
  }
  return out;
}

/**
 * Draws one plane of the volume into ``out`` (RGBA, sized by planeSize).
 * ``index`` is the slice for axial, the row (y) for coronal, the column (x)
 * for sagittal; out of range, it is clamped. A thicker slice combines the
 * planes on either side of it (as far as the volume goes).
 */
export function drawPlane(
  volume: ScanVolume,
  plane: 'axial' | 'coronal' | 'sagittal',
  index: number,
  lut: Uint8Array,
  out: Uint8ClampedArray,
  view: PlaneView = {},
): void {
  const [nz, ny, nx] = volume.shape;
  const v = volume.voxels;
  const invert = !!view.invert;
  const half = Math.max(0, Math.floor(((view.slab ?? 1) - 1) / 2));
  const mode = view.mode ?? 'mip';
  let p = 0;
  const put = (value: number) => {
    const g0 = lut[value + 32768]!;
    const g = invert ? 255 - g0 : g0;
    out[p] = g;
    out[p + 1] = g;
    out[p + 2] = g;
    out[p + 3] = 255;
    p += 4;
  };
  // Combines one pixel's values over the planes lo to hi, where at(k) is the
  // index of the pixel's voxel in plane k.
  const combine = (lo: number, hi: number, at: (k: number) => number): number => {
    if (lo === hi) return v[at(lo)]!;
    let r = mode === 'minip' ? 32767 : mode === 'mip' ? -32768 : 0;
    for (let k = lo; k <= hi; k++) {
      const x = v[at(k)]!;
      if (mode === 'mip') r = x > r ? x : r;
      else if (mode === 'minip') r = x < r ? x : r;
      else r += x;
    }
    return mode === 'avg' ? Math.round(r / (hi - lo + 1)) : r;
  };
  // One plane: as stored, without combining anything.
  if (half === 0) {
    if (plane === 'axial') {
      const base = clamp(index, nz) * ny * nx;
      for (let i = 0; i < ny * nx; i++) put(v[base + i]!);
    } else if (plane === 'coronal') {
      const y = clamp(index, ny);
      for (let z = 0; z < nz; z++) {
        const row = (z * ny + y) * nx;
        for (let x = 0; x < nx; x++) put(v[row + x]!);
      }
    } else {
      const x = clamp(index, nx);
      for (let z = 0; z < nz; z++) {
        const slab = z * ny * nx;
        for (let y = 0; y < ny; y++) put(v[slab + y * nx + x]!);
      }
    }
    return;
  }
  if (plane === 'axial') {
    const z = clamp(index, nz);
    const lo = Math.max(0, z - half);
    const hi = Math.min(nz - 1, z + half);
    const area = ny * nx;
    for (let i = 0; i < area; i++) put(combine(lo, hi, (k) => k * area + i));
  } else if (plane === 'coronal') {
    const y = clamp(index, ny);
    const lo = Math.max(0, y - half);
    const hi = Math.min(ny - 1, y + half);
    for (let z = 0; z < nz; z++) {
      for (let x = 0; x < nx; x++) put(combine(lo, hi, (k) => (z * ny + k) * nx + x));
    }
  } else {
    const x = clamp(index, nx);
    const lo = Math.max(0, x - half);
    const hi = Math.min(nx - 1, x + half);
    for (let z = 0; z < nz; z++) {
      const slab = z * ny * nx;
      for (let y = 0; y < ny; y++) put(combine(lo, hi, (k) => slab + y * nx + k));
    }
  }
}

/** The value at a voxel, or null outside the volume. */
export function voxelAt(volume: ScanVolume, z: number, y: number, x: number): number | null {
  const [nz, ny, nx] = volume.shape;
  if (z < 0 || y < 0 || x < 0 || z >= nz || y >= ny || x >= nx) return null;
  return volume.voxels[(z * ny + y) * nx + x]!;
}

function clamp(i: number, n: number): number {
  return Math.min(n - 1, Math.max(0, Math.floor(i)));
}

/** Standard CT windows (level and width, in Hounsfield units). Liver and
 *  mediastinum are narrow windows: soft tissues that look alike in the wide
 *  soft-tissue window stand apart in them, both for the eye and for SAM2,
 *  which gets the slice as it is shown. */
export const CT_PRESETS: (ScanWindow & { name: string })[] = [
  { name: 'Soft tissue', center: 40, width: 400 },
  { name: 'Liver', center: 60, width: 160 },
  { name: 'Mediastinum', center: 50, width: 350 },
  { name: 'Lung', center: -600, width: 1500 },
  { name: 'Bone', center: 400, width: 1800 },
  { name: 'Brain', center: 40, width: 80 },
];

/** The storage key for the window last used on a scan, kept in this browser.
 *  The viewer opens the scan with that window again, and training captures of
 *  the scan's slices use it. */
const windowName = (datasetId: string) => `scanWindow.${datasetId}`;

export function rememberedWindow(datasetId: string, fallback: ScanWindow): ScanWindow {
  try {
    const raw = localStore.get(windowName(datasetId));
    if (!raw) return fallback;
    const w = JSON.parse(raw) as ScanWindow;
    return Number.isFinite(w.center) && Number.isFinite(w.width) && w.width >= 1 ? w : fallback;
  } catch {
    return fallback;
  }
}

export function rememberWindow(datasetId: string, window: ScanWindow): void {
  localStore.set(windowName(datasetId), JSON.stringify(window));
}

/** A window from a mouse drag, as in radiology viewers: dragging right
 *  widens it, dragging down raises its centre (the picture darkens). */
export function dragWindow(start: ScanWindow, dx: number, dy: number, range: number): ScanWindow {
  const step = Math.max(1, range / 512);
  return {
    center: Math.round(start.center + dy * step),
    width: Math.max(1, Math.round(start.width + dx * step)),
  };
}

/**
 * Downloads a scan's voxels, reporting progress (0 to 1) as the bytes
 * arrive. The server sends them gzipped and the browser unpacks them here,
 * so the count is of the bytes actually sent.
 */
export async function fetchScanVolume(
  datasetId: string,
  meta: Pick<ScanMeta, 'shape'>,
  onProgress?: (done: number) => void,
  signal?: AbortSignal,
): Promise<ScanVolume> {
  const res = await sendWithSession((token) =>
    fetch(`${API_BASE_URL}/media/${datasetId}/scan/volume`, {
      headers: bearer(token),
      credentials: 'same-origin',
      signal,
    }),
  );
  if (!res.ok || !res.body) {
    throw new Error(
      res.status === 404
        ? 'The scan is not ready yet.'
        : `The scan could not be loaded (${res.status}).`,
    );
  }
  const total = Number(res.headers.get('content-length')) || 0;
  let loaded = 0;
  const counted = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        loaded += chunk.byteLength;
        if (total > 0) onProgress?.(Math.min(1, loaded / total));
        controller.enqueue(chunk);
      },
    }),
  );
  const unpacked = counted.pipeThrough<Uint8Array>(new DecompressionStream('gzip'));
  const [z, y, x] = meta.shape;
  const bytes = new Uint8Array(z * y * x * 2);
  let at = 0;
  const reader = unpacked.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.byteLength > bytes.length) {
      throw new Error('The scan has more values than its description says.');
    }
    bytes.set(value, at);
    at += value.byteLength;
  }
  if (at !== bytes.length) throw new Error('The scan arrived incomplete. Open it again.');
  onProgress?.(1);
  return { voxels: new Int16Array(bytes.buffer), shape: [z, y, x] };
}
