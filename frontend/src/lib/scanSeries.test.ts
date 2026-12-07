import { describe, it, expect } from 'vitest';
import {
  readScanMeta,
  realValue,
  realWindow,
  seriesChoice,
  seriesFacts,
  seriesName,
  showValue,
  storedWindow,
} from './scanSeries';
import type { ScanMeta, ScanSeries } from '../types';

const series = (over: Partial<ScanSeries> = {}): ScanSeries => ({
  uid: '1.2.3',
  number: 3,
  description: 'Abdomen 2.5mm',
  modality: 'CT',
  images: 240,
  plane: 'axial',
  thickness: 2.5,
  rows: 512,
  columns: 512,
  ...over,
});

const ready = { shape: [40, 64, 80], spacing: [0.7, 0.7, 2.5] } as unknown as ScanMeta;
const waiting = { choose_series: [series(), series({ uid: '9' })], suggested: '1.2.3' };

describe('scan_meta, by what it contains', () => {
  it('is a scan description only once the scan has been read', () => {
    expect(readScanMeta({ media_kind: 'ct', scan_meta: ready })).toBe(ready);
    expect(readScanMeta({ media_kind: 'ct', scan_meta: waiting })).toBeNull();
    expect(readScanMeta({ media_kind: 'ct', scan_meta: { series_uid: '9' } })).toBeNull();
    expect(readScanMeta({ media_kind: 'video', scan_meta: ready })).toBeNull();
    expect(readScanMeta({ media_kind: 'ct', scan_meta: null })).toBeNull();
  });

  it('offers a choice of series only while the dataset waits for one', () => {
    const ds = { media_kind: 'ct' as const, scan_meta: waiting };
    expect(seriesChoice({ ...ds, video_status: 'pending' })).toBe(waiting);
    expect(seriesChoice({ ...ds, video_status: 'uploading' })).toBeNull();
    expect(seriesChoice({ ...ds, scan_meta: ready, video_status: 'pending' })).toBeNull();
  });
});

describe('a series as listed', () => {
  it('lists its plane, images, thickness, size and modality', () => {
    expect(seriesFacts(series())).toBe('Axial · 240 images · 2.5 mm · 512×512 · CT');
    expect(seriesFacts(series({ plane: 'single', images: 1, thickness: null, rows: null }))).toBe(
      'One image · CT',
    );
    expect(seriesFacts(series({ plane: 'unknown', thickness: 0.625, modality: null }))).toBe(
      '240 images · 0.625 mm · 512×512',
    );
  });

  it('is named by its description, else its number', () => {
    expect(seriesName(series())).toBe('Abdomen 2.5mm');
    expect(seriesName(series({ description: null }))).toBe('Series 3');
    expect(seriesName(series({ description: null, number: null }))).toBe('Unnamed series');
  });
});

// A scan whose values do not fit whole numbers is stored scaled (a 0 to 1 scan
// as about 0 to 32000, a scan up to 60000 as values up to 32767), so the
// readout, window and measurements must convert the stored numbers back.
describe('the real values of a scan stored scaled', () => {
  const unscaled = {} as Pick<ScanMeta, 'scale'>;
  const decimals = { scale: { slope: 1 / 32000, intercept: 0 } };
  const unsigned = { scale: { slope: 1, intercept: 32768 } };

  it('leaves an unscaled scan as it is', () => {
    expect(realValue(unscaled, 40)).toBe(40);
    expect(realWindow(unscaled, { center: 40, width: 400 })).toEqual({ center: 40, width: 400 });
    expect(showValue(unscaled, -850)).toBe('-850');
  });

  it('reads stored values as the real ones', () => {
    expect(realValue(decimals, 9600)).toBeCloseTo(0.3);
    expect(showValue(decimals, 9600)).toBe('0.3');
    expect(realValue(unsigned, 12232)).toBe(45000);
    expect(showValue(unsigned, 27232)).toBe('60000');
  });

  // A 0 to 1 scan stored on all 65,536 steps shows 0.3 as 0.3, not 0.30001,
  // and a typed centre of 0.5 comes back as 0.5, not 0.50001.
  it('hides the extra decimals that come from the half-step error of stored values', () => {
    const fine = { scale: { slope: 1 / 65535, intercept: 32768 / 65535 } };
    expect(showValue(fine, -13107)).toBe('0.3');
    expect(showValue(fine, 32767)).toBe('1');
    expect(showValue(fine, -32768)).toBe('0');
    expect(realWindow(fine, { center: -22938, width: 19661 })).toEqual({
      center: 0.15,
      width: 0.3,
    });
    const typed = storedWindow(fine, { center: 0.5, width: 1 });
    expect(realWindow(fine, typed)).toEqual({ center: 0.5, width: 1 });
  });

  it('shows a window in real values, and takes a typed one back', () => {
    const shown = realWindow(decimals, { center: 16000, width: 32000 });
    expect(shown).toEqual({ center: 0.5, width: 1 });
    expect(storedWindow(decimals, shown)).toEqual({ center: 16000, width: 32000 });
    expect(realWindow(unsigned, { center: 0, width: 1000 })).toEqual({
      center: 32768,
      width: 1000,
    });
  });
});
