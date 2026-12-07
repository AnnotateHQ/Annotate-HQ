import { describe, it, expect } from 'vitest';
import {
  angleDeg,
  ellipseStats,
  labelVolumes,
  lengthMm,
  measureAngle,
  measureLength,
  measurePlace,
  viewSpacing,
  type Measure,
} from './scanMeasure';
import { drawPlane, slabSlices, windowLut, type ScanVolume } from './scanVolume';
import { fillPolygons } from './scanMask';

const spacing: [number, number, number] = [0.5, 0.5, 2];

describe('measuring on a slice', () => {
  it('gives lengths in mm from the voxel spacing', () => {
    expect(lengthMm([0, 0], [6, 8], spacing)).toBeCloseTo(5);
    expect(lengthMm([0, 0], [6, 8], [1, 2, 3])).toBeCloseTo(Math.hypot(6, 16));
  });

  it('gives angles in degrees, true to size on non-square voxels', () => {
    expect(angleDeg([1, 0], [0, 0], [0, 1], spacing)).toBeCloseTo(90);
    expect(angleDeg([1, 0], [0, 0], [1, 1], spacing)).toBeCloseTo(45);
    // On voxels twice as long down as across, (1, 1) is at 63.4° from the x axis.
    expect(angleDeg([1, 0], [0, 0], [1, 1], [1, 2, 1])).toBeCloseTo(63.435, 2);
    expect(angleDeg([0, 0], [0, 0], [1, 1], spacing)).toBe(0);
  });

  it('reads the values inside an ellipse: mean, spread, lowest, highest, area', () => {
    // One slice of 4 x 4, values 0..15 row by row.
    const volume: ScanVolume = {
      voxels: Int16Array.from({ length: 16 }, (_, i) => i),
      shape: [1, 4, 4],
    };
    const all = ellipseStats(volume, 0, [0, 0], [4, 4], spacing)!;
    // The circle of radius 2 takes the 12 voxels whose centres are inside
    // (not the four corners).
    expect(all.count).toBe(12);
    expect(all.min).toBe(1);
    expect(all.max).toBe(14);
    expect(all.mean).toBeCloseTo(7.5);
    expect(all.areaMm2).toBeCloseTo(Math.PI * 1 * 1);
    expect(ellipseStats(volume, 0, [1, 1], [1, 3], spacing)).toBeNull();
    expect(ellipseStats(volume, 3, [0, 0], [4, 4], spacing)).toBeNull();
  });

  it('measures on a side view with its own spacing: across, then between slices', () => {
    expect(viewSpacing(undefined, [1, 2, 3])).toEqual([1, 2, 3]);
    expect(viewSpacing('coronal', [1, 2, 3])).toEqual([1, 3, 2]);
    expect(viewSpacing('sagittal', [1, 2, 3])).toEqual([2, 3, 1]);
    // Down a side view, one row is one slice: 2 mm here.
    const down: Measure & { kind: 'length' } = {
      id: 'm',
      kind: 'length',
      plane: 'coronal',
      z: 0,
      a: [0, 0],
      b: [0, 5],
    };
    const axial: Measure & { kind: 'length' } = {
      id: 'n',
      kind: 'length',
      z: 4,
      a: [0, 0],
      b: [0, 5],
    };
    expect(measureLength(down, spacing)).toBeCloseTo(10);
    expect(measureLength(axial, spacing)).toBeCloseTo(2.5);
    // One column across and one slice down is not 45 degrees when slices are 4x as far apart.
    const angle: Measure & { kind: 'angle' } = {
      id: 'a',
      kind: 'angle',
      plane: 'sagittal',
      z: 0,
      a: [1, 0],
      vertex: [0, 0],
      b: [1, 1],
    };
    expect(measureAngle(angle, spacing)).toBeCloseTo((Math.atan(4) * 180) / Math.PI, 3);
    expect(measurePlace(down)).toBe('Coronal row 1');
    expect(measurePlace(angle)).toBe('Sagittal column 1');
    expect(measurePlace(axial)).toBe('Slice 5');
  });

  it('reads the values inside an ellipse on a coronal or sagittal plane', () => {
    // 4 slices of 2 rows x 3 columns, each voxel's value naming it: z*100 + y*10 + x.
    const [nz, ny, nx] = [4, 2, 3];
    const voxels = new Int16Array(nz * ny * nx);
    for (let z = 0; z < nz; z++)
      for (let y = 0; y < ny; y++)
        for (let x = 0; x < nx; x++) voxels[(z * ny + y) * nx + x] = z * 100 + y * 10 + x;
    const volume: ScanVolume = { voxels, shape: [nz, ny, nx] };
    // Coronal row 1: columns are x, rows are slices. A box over column 2,
    // slices 1 and 2 takes the voxels (z 1, y 1, x 2) and (z 2, y 1, x 2).
    const coronal = ellipseStats(volume, 1, [2, 1], [3, 3], spacing, 'coronal')!;
    expect(coronal.count).toBe(2);
    expect([coronal.min, coronal.max]).toEqual([112, 212]);
    // The area uses x's spacing across and the slice spacing down.
    expect(coronal.areaMm2).toBeCloseTo(Math.PI * 0.5 * 0.5 * 1 * 2);
    // Sagittal column 0: columns are y, rows are slices.
    const sagittal = ellipseStats(volume, 0, [1, 3], [2, 4], spacing, 'sagittal')!;
    expect([sagittal.count, sagittal.min]).toEqual([1, 310]);
    // Past the last row or column: nothing.
    expect(ellipseStats(volume, 2, [0, 0], [2, 2], spacing, 'coronal')).toBeNull();
    expect(ellipseStats(volume, 3, [0, 0], [2, 2], spacing, 'sagittal')).toBeNull();
  });

  it("adds each label's shapes up to a volume in mL", () => {
    const square = (x: number): [number, number][] => [
      [x, 0],
      [x + 10, 0],
      [x + 10, 10],
      [x, 10],
    ];
    const volumes = labelVolumes(
      [
        { labelId: 'liver', labelName: 'Liver', color: '#f00', frame: 3, points: square(0) },
        { labelId: 'liver', labelName: 'Liver', color: '#f00', frame: 4, points: square(0) },
        { labelId: 'liver', labelName: 'Liver', color: '#f00', frame: 4, points: square(20) },
        { labelId: 'spleen', labelName: 'Spleen', color: '#0f0', frame: 4, points: square(0) },
      ],
      // Annotation coordinates twice the voxels: a 10 x 10 square is 5 x 5 voxels.
      0.5,
      [1, 1, 2],
      20,
      10,
    );
    // 25 voxels of 2 mm³ a shape: 50 mm³ = 0.05 mL.
    expect(volumes).toEqual([
      { labelId: 'liver', labelName: 'Liver', color: '#f00', slices: 2, ml: expect.closeTo(0.15) },
      {
        labelId: 'spleen',
        labelName: 'Spleen',
        color: '#0f0',
        slices: 1,
        ml: expect.closeTo(0.05),
      },
    ]);
  });

  // Only the rows the shapes cover are counted: the same voxels as counting every row of the
  // slice, for shapes anywhere, partly or wholly off the slice included.
  it('counts the same voxels as a count over the whole slice', () => {
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 60 - 10;
    const shapes = Array.from({ length: 300 }, (_, i) => ({
      labelId: `l${i % 4}`,
      labelName: `L${i % 4}`,
      color: '#000',
      frame: i % 7,
      points: Array.from({ length: 3 + (i % 5) }, (): [number, number] => [random(), random()]),
    }));
    const [nx, ny] = [40, 30];
    const voxels = new Map<string, number>();
    for (const label of ['l0', 'l1', 'l2', 'l3']) {
      let n = 0;
      for (let frame = 0; frame < 7; frame++) {
        const polys = shapes
          .filter((s) => s.labelId === label && s.frame === frame)
          .map((s) => s.points);
        n += fillPolygons(polys, nx, ny).reduce((a, b) => a + b, 0);
      }
      voxels.set(label, n);
    }
    const volumes = labelVolumes(shapes, 1, [1, 1, 1], nx, ny);
    expect(volumes).toHaveLength(4);
    for (const v of volumes) expect(v.ml * 1000).toBeCloseTo(voxels.get(v.labelId)!);
    expect([...voxels.values()].every((n) => n > 0)).toBe(true);
  });
});

describe('showing a thicker slice', () => {
  // 3 slices of 1 x 2: slice k contains k*100 and -k*100.
  const volume: ScanVolume = {
    voxels: Int16Array.from([0, 0, 100, -100, 200, -200]),
    shape: [3, 1, 2],
  };
  const lut = windowLut({ center: 0, width: 510 });
  const grey = (view: Parameters<typeof drawPlane>[5]) => {
    const out = new Uint8ClampedArray(2 * 4);
    drawPlane(volume, 'axial', 1, lut, out, view);
    return [out[0], out[4]];
  };

  it('takes an odd number of slices, centred on the one shown', () => {
    expect(slabSlices(0, 'axial', spacing)).toBe(1);
    expect(slabSlices(10, 'axial', spacing)).toBe(5);
    expect(slabSlices(4, 'axial', spacing)).toBe(3);
    expect(slabSlices(4, 'coronal', spacing)).toBe(9);
  });

  it('combines them as the brightest, the darkest or the average', () => {
    expect(grey({})).toEqual([lut[100 + 32768], lut[-100 + 32768]]);
    expect(grey({ slab: 3, mode: 'mip' })).toEqual([lut[200 + 32768], lut[0 + 32768]]);
    expect(grey({ slab: 3, mode: 'minip' })).toEqual([lut[0 + 32768], lut[-200 + 32768]]);
    expect(grey({ slab: 3, mode: 'avg' })).toEqual([lut[100 + 32768], lut[-100 + 32768]]);
  });

  it('turns the grey over when inverted', () => {
    expect(grey({ invert: true })).toEqual([255 - lut[100 + 32768]!, 255 - lut[-100 + 32768]!]);
  });
});
