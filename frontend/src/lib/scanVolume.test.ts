import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearRefreshCooldown } from '../api/refreshAuth';
import { useAuthStore } from '../stores/authStore';
import {
  dragWindow,
  drawPlane,
  fetchScanVolume,
  planeAspect,
  planeSize,
  slabChoices,
  voxelAt,
  windowLut,
  type ScanVolume,
} from './scanVolume';

/** 3 slices of 2 rows of 4 columns, each voxel valued z*100 + y*10 + x. */
function tiny(): ScanVolume {
  const shape: [number, number, number] = [3, 2, 4];
  const voxels = new Int16Array(24);
  for (let z = 0; z < 3; z++)
    for (let y = 0; y < 2; y++)
      for (let x = 0; x < 4; x++) voxels[(z * 2 + y) * 4 + x] = z * 100 + y * 10 + x;
  return { voxels, shape };
}

/** A grey for each value 0..255 equal to the value, to read the drawing back. */
const identity = (() => {
  const lut = new Uint8Array(65536);
  for (let v = 0; v < 256; v++) lut[v + 32768] = v;
  return lut;
})();

function greys(plane: 'axial' | 'coronal' | 'sagittal', index: number): number[][] {
  const vol = tiny();
  const [w, h] = planeSize(plane, vol.shape);
  const out = new Uint8ClampedArray(w * h * 4);
  drawPlane(vol, plane, index, identity, out);
  const rows: number[][] = [];
  for (let r = 0; r < h; r++) rows.push(Array.from({ length: w }, (_, c) => out[(r * w + c) * 4]!));
  return rows;
}

describe('a window', () => {
  it('maps values as a viewer shows them: below black, above white', () => {
    const lut = windowLut({ center: 40, width: 400 });
    expect(lut[-1000 + 32768]).toBe(0);
    expect(lut[-160 + 32768]).toBe(0);
    // Rounded down, as the server draws it.
    expect(lut[40 + 32768]).toBe(127);
    expect(lut[240 + 32768]).toBe(255);
    expect(lut[3000 + 32768]).toBe(255);
  });

  it('draws every value exactly as the server does (scan_service.window_to_8bit)', () => {
    // The sums of the greys of -2000..3000 under each window, from the
    // server's own function (backend tests/test_ct_scans.py pins the same).
    const server: [number, number, number][] = [
      [40, 400, 754730],
      [-600, 1500, 917385],
      [400, 1800, 662235],
      [40, 80, 754890],
      [37, 333, 755526],
    ];
    for (const [center, width, sum] of server) {
      const lut = windowLut({ center, width });
      let total = 0;
      for (let v = -2000; v <= 3000; v++) total += lut[v + 32768]!;
      expect(total, `window ${center}/${width}`).toBe(sum);
    }
  });

  it('follows a drag: right widens it, down raises its centre', () => {
    expect(dragWindow({ center: 40, width: 400 }, 100, 50, 2048)).toEqual({
      center: 240,
      width: 800,
    });
    expect(dragWindow({ center: 40, width: 400 }, -1000, 0, 2048).width).toBe(1);
  });
});

describe('the three planes', () => {
  it('draws an axial slice as stored: patient right on the left, front at the top', () => {
    expect(greys('axial', 1)).toEqual([
      [100, 101, 102, 103],
      [110, 111, 112, 113],
    ]);
  });

  // Slice 0 is the highest (stored head first), so the slices in order run
  // down a coronal or sagittal plane, the head at the top.
  it('draws a coronal plane with the head at the top', () => {
    expect(greys('coronal', 1)).toEqual([
      [10, 11, 12, 13],
      [110, 111, 112, 113],
      [210, 211, 212, 213],
    ]);
  });

  it('draws a sagittal plane with the head at the top and the front on the left', () => {
    expect(greys('sagittal', 2)).toEqual([
      [2, 12],
      [102, 112],
      [202, 212],
    ]);
  });

  it('clamps a plane out of range to the nearest one', () => {
    expect(greys('axial', 99)).toEqual(greys('axial', 2));
    expect(greys('coronal', -5)).toEqual(greys('coronal', 0));
  });

  it('is stretched true to size', () => {
    const shape: [number, number, number] = [40, 64, 80];
    const spacing: [number, number, number] = [0.7, 0.7, 2.5];
    expect(planeAspect('axial', shape, spacing)).toBeCloseTo(0.8);
    expect(planeAspect('coronal', shape, spacing)).toBeCloseTo((40 * 2.5) / (80 * 0.7));
    expect(planeAspect('sagittal', shape, spacing)).toBeCloseTo((40 * 2.5) / (64 * 0.7));
  });

  it('reads the value at a voxel, and nothing outside', () => {
    expect(voxelAt(tiny(), 2, 1, 3)).toBe(213);
    expect(voxelAt(tiny(), 3, 0, 0)).toBeNull();
    expect(voxelAt(tiny(), 0, 0, -1)).toBeNull();
  });
});

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(bytes).body!.pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// On a 3 mm scan, "3 mm" gives one slice, and "5 mm" and "10 mm" give the
// same 9 mm slab.
describe('the thicknesses a scan can show', () => {
  const asked = [0, 3, 5, 10, 20];
  it('leaves out those that give one slice or the same slab, and names what each gives', () => {
    expect(slabChoices(asked, [3, 3, 3])).toEqual([
      { mm: 0, slices: 1, name: 'One slice' },
      { mm: 5, slices: 3, name: '9 mm' },
      { mm: 20, slices: 7, name: '21 mm' },
    ]);
    // Thin slices: each gives a slab of its own.
    expect(slabChoices(asked, [0.7, 0.7, 0.7]).map((c) => c.name)).toEqual([
      'One slice',
      '3.5 mm',
      '4.9 mm',
      '10.5 mm',
      '20.3 mm',
    ]);
    // Named as precisely as the spacing is: 3 slices 0.625 mm apart.
    expect(slabChoices([0, 2], [0.7, 0.7, 0.625])[1]!.name).toBe('1.875 mm');
  });
});

describe('downloading a scan', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('unpacks the values sent and reports progress', async () => {
    const vol = tiny();
    const sent = await gzip(new Uint8Array(vol.voxels.buffer));
    const fetchMock = vi.fn(
      async () =>
        new Response(sent, {
          status: 200,
          headers: { 'content-type': 'application/gzip', 'content-length': String(sent.length) },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const progress: number[] = [];

    const got = await fetchScanVolume('ds1', { shape: [3, 2, 4] }, (p) => progress.push(p));

    expect(Array.from(got.voxels)).toEqual(Array.from(vol.voxels));
    expect(got.shape).toEqual([3, 2, 4]);
    expect(progress.at(-1)).toBe(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/media/ds1/scan/volume', expect.anything());
  });

  it('refuses a scan that arrives short', async () => {
    const sent = await gzip(new Uint8Array(10));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(sent, { status: 200 })),
    );
    await expect(fetchScanVolume('ds1', { shape: [3, 2, 4] })).rejects.toThrow(/incomplete/);
  });

  it('renews an expired token and asks again, as every other request does', async () => {
    clearRefreshCooldown();
    useAuthStore.setState({ status: 'authenticated', accessToken: 'stale', user: null });
    const vol = tiny();
    const sent = await gzip(new Uint8Array(vol.voxels.buffer));
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/refresh')) {
        return new Response(JSON.stringify({ access_token: 'fresh' }), { status: 200 });
      }
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      return auth === 'Bearer fresh'
        ? new Response(sent, { status: 200 })
        : new Response('{"detail":"Invalid or expired token"}', { status: 401 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const got = await fetchScanVolume('ds1', { shape: [3, 2, 4] });

    expect(Array.from(got.voxels)).toEqual(Array.from(vol.voxels));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('says plainly when the scan is not ready', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('no', { status: 404 })),
    );
    await expect(fetchScanVolume('ds1', { shape: [3, 2, 4] })).rejects.toThrow(/not ready/);
  });
});
