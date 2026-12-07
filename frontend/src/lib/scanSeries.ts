import type { Dataset, ScanMeta, ScanSeries, ScanSeriesChoice, ScanWindow } from '../types';
import { formatNumber } from './formatNumber';

/** A dataset's scan description, once the scan has been read. */
export function readScanMeta(ds: Pick<Dataset, 'media_kind' | 'scan_meta'>): ScanMeta | null {
  const meta = ds.media_kind === 'ct' ? ds.scan_meta : null;
  return meta && 'shape' in meta ? meta : null;
}

/** The series to choose from, when a zip of several waits for a choice. */
export function seriesChoice(
  ds: Pick<Dataset, 'media_kind' | 'scan_meta' | 'video_status'>,
): ScanSeriesChoice | null {
  const meta = ds.media_kind === 'ct' && ds.video_status === 'pending' ? ds.scan_meta : null;
  return meta && 'choose_series' in meta && meta.choose_series.length > 0 ? meta : null;
}

const PLANES: Record<ScanSeries['plane'], string> = {
  axial: 'Axial',
  coronal: 'Coronal',
  sagittal: 'Sagittal',
  single: 'One image',
  unknown: '',
};

/** A length of a scan's grid in mm, as precise as scans give it (up to three
 *  decimals, no trailing zeros): 0.35, 0.625, 2.5, 3. Rounding to 0.1 mm
 *  would show 0.35 as 0.3 and 0.625 as 0.6. */
export function roundMm(mm: number): number {
  return Number(mm.toFixed(3));
}

type Scaled = Pick<ScanMeta, 'scale'>;

/** Rounds a real value to one decimal fewer than one stored unit has, which
 *  also removes float noise: a 0 to 1 scan keeps its decimals (0.3, not
 *  0.30000000000000004), and a scan up to 60000 stays in whole numbers (32768,
 *  not 32770). Keeping all of the unit's decimals would show the half-unit
 *  error of a stored value: 0.3 would read 0.30001, and a typed 0.5 would come
 *  back as 0.50001. */
function tidy(meta: Scaled, value: number): number {
  const step = Math.abs(meta.scale?.slope ?? 1);
  const decimals = Math.min(6, Math.max(0, Math.ceil(-Math.log10(step)) - 1));
  return Number(value.toFixed(decimals));
}

/** The real value of a stored one. A scan whose values do not fit the stored
 *  whole numbers (0 to 1, or above 32767) is stored scaled, so its readout,
 *  window and measurements convert the stored numbers back with this. */
export function realValue(meta: Scaled, stored: number): number {
  return meta.scale ? stored * meta.scale.slope + meta.scale.intercept : stored;
}

/** A real value formatted for display: a whole number for a scan stored
 *  unscaled (HU), or the precision one stored unit allows for a scan stored
 *  scaled. */
export function showReal(meta: Scaled, real: number): string {
  return String(meta.scale ? tidy(meta, real) : Math.round(real));
}

/** A stored value formatted for display, in the scan's real unit and only as precise as needed. */
export function showValue(meta: Scaled, stored: number): string {
  return meta.scale ? showReal(meta, realValue(meta, stored)) : String(stored);
}

/** A window in real values, as shown and typed, from one in stored units. */
export function realWindow(meta: Scaled, win: ScanWindow): ScanWindow {
  const s = meta.scale;
  if (!s) return win;
  return {
    center: tidy(meta, realValue(meta, win.center)),
    width: tidy(meta, win.width * Math.abs(s.slope)),
  };
}

/** A window typed in real values, back in stored units. */
export function storedWindow(meta: Scaled, win: ScanWindow): ScanWindow {
  const s = meta.scale;
  if (!s) return win;
  return {
    center: Math.round((win.center - s.intercept) / s.slope),
    width: Math.round(win.width / Math.abs(s.slope)),
  };
}

/** A series as a list shows it: its plane, images, thickness and size. */
export function seriesFacts(s: ScanSeries): string {
  return [
    PLANES[s.plane],
    // The plane label "One image" already gives the count.
    s.plane === 'single' ? '' : `${formatNumber(s.images)} ${s.images === 1 ? 'image' : 'images'}`,
    s.thickness != null ? `${roundMm(s.thickness)} mm` : '',
    s.columns && s.rows ? `${s.columns}×${s.rows}` : '',
    s.modality ?? '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** A series' name: its description, else its number. */
export function seriesName(s: ScanSeries): string {
  if (s.description) return s.description;
  return s.number != null ? `Series ${s.number}` : 'Unnamed series';
}
