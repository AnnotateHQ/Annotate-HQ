// Workflow 20: reading a CT gives the right numbers. A DICOM series of a made-up body whose every
// voxel is known (2.5 mm pixels, 5 mm slices; soft tissue 40 HU, a ball of 150 HU on the
// patient's left, air -1000 HU) is uploaded. An annotator checks the value under the mouse on the
// three views, the window presets, lengths, an angle and ellipses on the axial and side views,
// and draws a square on two slices whose volume is known. The measurements come back after a
// reload; the reviewer sees them with her name, builds the final set and downloads the 3D mask,
// whose voxels, volume, place in space and measurements match.
import { test, expect, type Page } from '@playwright/test';
import { gunzipSync } from 'node:zlib';
import {
  Steps,
  addLabel,
  answerStatusPrompt,
  assign,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  downloadFrom,
  openEditor,
  sampleAction,
  save,
  team,
  unzipBytes,
  unzipList,
  unzipRead,
  untilReady,
  uploadOne,
} from './helpers';
import { dicomSeries, phantomHU, zip } from './media';

const N = 96;
const SLICES = 24;
/** The file of shown slice n (from 1): slice 1 is the highest, the last file. */
const fileOf = (n: number) => SLICES - n;
/** The value at column x, row y (from 0) of shown slice n. */
const hu = (x: number, y: number, n: number) => phantomHU(x, y, fileOf(n));

type View = 'axial' | 'coronal' | 'sagittal';
/** A point on a view, in its voxels (not rounded), on screen. */
async function at(page: Page, view: View, u: number, v: number) {
  const r = (await page.getByTestId(`scan-${view}`).boundingBox())!;
  const [w, h] = view === 'axial' ? [N, N] : [N, SLICES];
  return { x: r.x + (u / w) * r.width, y: r.y + (v / h) * r.height };
}
async function dragOn(page: Page, view: View, from: [number, number], to: [number, number]) {
  const a = await at(page, view, ...from);
  const b = await at(page, view, ...to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 10 });
  await page.mouse.up();
}
/** The value text under the mouse at a voxel's middle. */
async function valueAt(page: Page, view: View, u: number, v: number): Promise<string> {
  const p = await at(page, view, u + 0.5, v + 0.5);
  await page.mouse.move(p.x, p.y);
  const t = page.getByTestId(`scan-${view}-value`);
  await expect(t).toBeVisible();
  return (await t.innerText()).trim();
}
const sliceNow = async (page: Page) =>
  Number((await page.getByTitle('Click to edit slice').innerText()).trim());
async function toSlice(page: Page, n: number) {
  await page.keyboard.press('Home');
  for (let i = 1; i < n; i++) await page.keyboard.press('e');
  await expect.poll(() => sliceNow(page)).toBe(n);
}
/** The grey of the axial picture at a voxel (its canvas has one pixel per voxel). */
const greyAt = (page: Page, x: number, y: number) =>
  page.evaluate(
    ([x, y]) => {
      const c = document.querySelector<HTMLCanvasElement>('[data-testid="scan-axial"]')!;
      return c.getContext('2d')!.getImageData(x!, y!, 1, 1).data[0]!;
    },
    [x, y],
  );
/** The grey a window gives a value: the window's range spread over 0 to 255. */
const grey = (v: number, center: number, width: number) =>
  Math.max(0, Math.min(255, ((v - (center - width / 2)) / width) * 255));
const listItems = async (page: Page) =>
  (await page.getByRole('list', { name: 'Measurements' }).getByRole('listitem').allInnerTexts())
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter((t) => t !== 'Clear all');
const num = (t: string, re: RegExp) => Number(re.exec(t)?.[1] ?? NaN);

/** The middle of the voxels marked in a NIfTI mask, in space (RAS, mm), and their count. */
function maskCentre(nii: Buffer) {
  const dims = [1, 2, 3].map((i) => nii.readInt16LE(40 + 2 * i)) as [number, number, number];
  const datatype = nii.readInt16LE(70);
  const bytes = datatype === 2 ? 1 : datatype === 4 || datatype === 512 ? 2 : 4;
  const off = nii.readFloatLE(108);
  let n = 0;
  const sum: [number, number, number] = [0, 0, 0];
  const ks = new Set<number>();
  for (let k = 0; k < dims[2]; k++)
    for (let j = 0; j < dims[1]; j++)
      for (let i = 0; i < dims[0]; i++) {
        const at = off + ((k * dims[1] + j) * dims[0] + i) * bytes;
        if (nii[at] === 0 && (bytes === 1 || nii[at + 1] === 0)) continue;
        n += 1;
        sum[0] += i;
        sum[1] += j;
        sum[2] += k;
        ks.add(k);
      }
  const ijk = sum.map((v) => v / n);
  const pixdim = [1, 2, 3].map((i) => nii.readFloatLE(76 + 4 * i));
  const sform = nii.readInt16LE(254);
  let world: number[];
  if (sform > 0) {
    world = [280, 296, 312].map((o) => {
      const row = [0, 1, 2, 3].map((c) => nii.readFloatLE(o + 4 * c));
      return row[0]! * ijk[0]! + row[1]! * ijk[1]! + row[2]! * ijk[2]! + row[3]!;
    });
  } else {
    const [b, c, d] = [256, 260, 264].map((o) => nii.readFloatLE(o)) as [number, number, number];
    const a = Math.sqrt(Math.max(0, 1 - b * b - c * c - d * d));
    const R = [
      [a * a + b * b - c * c - d * d, 2 * (b * c - a * d), 2 * (b * d + a * c)],
      [2 * (b * c + a * d), a * a + c * c - b * b - d * d, 2 * (c * d - a * b)],
      [2 * (b * d - a * c), 2 * (c * d + a * b), a * a + d * d - b * b - c * c],
    ];
    const qfac = nii.readFloatLE(76) < 0 ? -1 : 1;
    const s = [ijk[0]! * pixdim[0]!, ijk[1]! * pixdim[1]!, ijk[2]! * pixdim[2]! * qfac];
    world = [0, 1, 2].map(
      (r) =>
        R[r]![0]! * s[0]! + R[r]![1]! * s[1]! + R[r]![2]! * s[2]! + nii.readFloatLE(268 + 4 * r),
    );
  }
  return { dims, pixdim, sform, n, slices: ks.size, world };
}

interface MeasureRow {
  kind: string;
  view: string;
  slice?: number;
  row?: number;
  column?: number;
  by: string;
  length_mm?: number;
  angle_deg?: number;
  area_mm2?: number;
  mean?: number;
  sd?: number;
  unit?: string;
}

test('reading a CT: values, windows, measurements, volumes and the 3D mask are right @editor', async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  const s = new Steps('20-ct-reading', 10);
  const series = zip(
    'phantom-series.zip',
    dicomSeries('phantom-series', { slices: SLICES, rows: N, cols: N, seed: 20 }).map((p, i) => ({
      path: p,
      name: `phantom/IM${String(i + 1).padStart(4, '0')}.dcm`,
    })),
  );
  const t = await team(browser, 'Reading Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
    'Rita Reviewer': 'Annotator',
  });
  const { mia, anna, rita } = t.people;
  const ws = await createWorkspace(mia, t.org.slug, 'Phantoms', 'ct');
  await addLabel(mia, t.org.slug, ws, 'Tumour', 'shape');
  const ds = await createDataset(mia, t.org.slug, ws, 'Phantom 1');
  await uploadOne(mia, t.org.slug, ws, ds, series, {}, true);
  const d = await untilReady(mia, ds);
  expect([d.media_kind, d.width, d.height, d.frame_count]).toEqual(['ct', N, N, SLICES]);
  const sm = await createSample(mia, t.org.slug, ws, ds, { name: 'Whole' });
  await assign(mia, t.org.slug, ws, ds, 'Whole', anna, 'annotator');
  await assign(mia, t.org.slug, ws, ds, 'Whole', rita, 'reviewer');
  s.step(
    `a DICOM series of a known body (${N} x ${N} pixels of 2.5 mm, ${SLICES} slices 5 mm apart) uploaded: stored ${d.width} x ${d.height} x ${d.frame_count}; Anna annotates, Rita reviews`,
  );

  // The value under the mouse, and the place of each slice.
  const A = anna.page;
  await openEditor(A, sm, true);
  await answerStatusPrompt(A, 'Start Working');
  const info = A.getByTestId('scan-slice-info');
  const positions: string[] = [];
  for (const n of [1, 12, SLICES]) {
    await toSlice(A, n);
    const pos = num(await info.innerText(), /Position (-?[\d.]+) mm/);
    positions.push(`slice ${n} at ${pos} mm`);
    expect(pos).toBeCloseTo(5 * fileOf(n), 1);
  }
  await toSlice(A, 12);
  const read: string[] = [];
  for (const [x, y] of [
    [57, 44],
    [20, 44],
    [3, 3],
    [70, 48],
    [45, 48],
  ] as const) {
    const t = await valueAt(A, 'axial', x, y);
    read.push(t);
    expect(t).toBe(`x ${x + 1}, y ${y + 1}: ${hu(x, y, 12)} HU`);
  }
  // The ball is on the patient's left: the right of the view, by the L.
  const ballOnScreen = await at(A, 'axial', 57.6, 48);
  const view = (await A.getByTestId('scan-axial').boundingBox())!;
  expect(ballOnScreen.x).toBeGreaterThan(view.x + view.width / 2);
  s.note(`${positions.join(', ')}; ${read.join('; ')}`);
  s.step(
    'slice 1 is the highest (115 mm) and each next one 5 mm lower; the value under the mouse is the known one in the ball (150), the body (40) and the air (-1000), and the ball shows on the right, by the L',
  );

  // Window presets: the window text, and the grey of the ball, the body and the air.
  const win = A.getByTestId('scan-window-info');
  const greys: string[] = [];
  for (const [name, center, width] of [
    ['', 40, 400],
    ['Lung', -600, 1500],
    ['Bone', 400, 1800],
    ['Brain', 40, 80],
    ['Soft tissue', 40, 400],
  ] as const) {
    if (name) await A.getByRole('button', { name, exact: true }).click();
    await expect(win).toHaveText(`W ${width} · L ${center}`);
    const got = [await greyAt(A, 57, 44), await greyAt(A, 20, 44), await greyAt(A, 3, 3)];
    const want = [150, 40, -1000].map((v) => grey(v, center, width));
    greys.push(`${name || 'opened with'} W ${width} L ${center}: ${got.join('/')}`);
    got.forEach((g, i) => expect(Math.abs(g - want[i]!)).toBeLessThanOrEqual(3));
  }
  s.note(`ball/body/air greys: ${greys.join('; ')}`);
  s.step(
    'the scan opened with its own window (W 400 · L 40); Lung, Bone, Brain and Soft tissue each show their window, and the ball, body and air take the grey that window gives them',
  );

  // Measurements on the axial view of slice 12.
  await A.getByRole('button', { name: 'Length', exact: true }).click();
  await dragOn(A, 'axial', [20.5, 20.5], [76.5, 20.5]);
  await A.getByRole('button', { name: 'Angle', exact: true }).click();
  for (const [u, v] of [
    [30.5, 30.5],
    [30.5, 60.5],
    [70.5, 60.5],
  ] as const) {
    const p = await at(A, 'axial', u, v);
    await A.mouse.click(p.x, p.y);
  }
  await A.getByRole('button', { name: 'Ellipse', exact: true }).click();
  await dragOn(A, 'axial', [51, 42], [63, 54]);
  await dragOn(A, 'axial', [2, 2], [10, 10]);
  await A.keyboard.press('Escape');
  await expect.poll(async () => (await listItems(A)).length).toBe(4);
  const axial = await listItems(A);
  s.note(`list: ${axial.join(' | ')}`);
  const length = num(axial[0]!, /([\d.]+) mm/);
  const angle = num(axial[1]!, /([\d.]+)°/);
  expect(axial.every((t) => t.startsWith('Slice 12 '))).toBe(true);
  expect(Math.abs(length - 140)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(angle - 90)).toBeLessThanOrEqual(0.5);
  expect(axial[2]).toMatch(/Mean 150 HU ± 0, 7\.0[6-8] cm²/);
  expect(axial[3]).toMatch(/Mean -1000 HU ± 0, 3\.1[3-5] cm²/);
  s.step(
    `on slice 12: a length of 56 pixels reads ${length} mm (140), a right angle ${angle}° (90), an ellipse in the ball "${axial[2]!.replace('Slice 12 ', '')}" (150 HU, 7.07 cm²), one in the air -1000 HU`,
  );

  // The side views, in the Three views layout: to scale, values, and lengths across slices.
  await A.getByRole('button', { name: 'Three views', exact: true }).click();
  await expect(A.getByTestId('scan-coronal')).toBeVisible();
  const ratios: string[] = [];
  for (const v of ['coronal', 'sagittal'] as const) {
    const b = (await A.getByTestId(`scan-${v}`).boundingBox())!;
    ratios.push(`${v} ${Math.round(b.width)} x ${Math.round(b.height)}`);
    expect(b.width / b.height).toBeGreaterThan(1.95);
    expect(b.width / b.height).toBeLessThan(2.05);
  }
  const side: string[] = [];
  for (const [v, u, n] of [
    ['coronal', 57, 1],
    ['coronal', 57, 12],
    ['sagittal', 48, 12],
    ['sagittal', 48, 6],
  ] as const) {
    const t = await valueAt(A, v, u, n - 1);
    side.push(t);
    // The coronal plane is row 49 (from 1) and the sagittal plane column 49: the middle.
    const want = v === 'coronal' ? hu(u, 48, n) : hu(48, u, n);
    expect(t).toBe(`${v === 'coronal' ? 'x' : 'y'} ${u + 1}, slice ${n}: ${want} HU`);
  }
  await A.getByRole('button', { name: 'Length', exact: true }).click();
  await dragOn(A, 'coronal', [10.5, 1.5], [10.5, 21.5]);
  await dragOn(A, 'sagittal', [20.5, 3.5], [60.5, 3.5]);
  await A.keyboard.press('Escape');
  await expect.poll(async () => (await listItems(A)).length).toBe(6);
  const all = await listItems(A);
  const cor = all.find((x) => x.startsWith('Coronal row 49'))!;
  const sag = all.find((x) => x.startsWith('Sagittal column 49'))!;
  const corMm = num(cor, /([\d.]+) mm/);
  const sagMm = num(sag, /([\d.]+) mm/);
  s.note(`${ratios.join(', ')}; ${side.join('; ')}; ${cor}; ${sag}`);
  expect(Math.abs(corMm - 100)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(sagMm - 100)).toBeLessThanOrEqual(1);
  s.step(
    `Three views: the side views are drawn to scale (twice as wide as high); their values are the known ones; a length across 20 slices reads ${corMm} mm and one across 40 pixels ${sagMm} mm (both 100)`,
  );
  await A.getByRole('button', { name: 'Axial large', exact: true }).click();

  await save(A);
  await A.reload();
  await openEditor(A, sm, true);
  await answerStatusPrompt(A);
  await expect.poll(async () => (await listItems(A)).length).toBe(6);
  expect(await listItems(A)).toEqual(all);
  s.step('saved and reloaded: the 6 measurements come back with the same figures');

  // A square of 20 x 20 pixels on slices 5 and 6: 2 x 400 voxels of 31.25 mm³ = 25 mL.
  const square: [number, number][] = [
    [30.25, 30.25],
    [50.25, 30.25],
    [50.25, 50.25],
    [30.25, 50.25],
  ];
  await toSlice(A, 5);
  await A.keyboard.press('1');
  await A.keyboard.press('1');
  await expect(A.getByText('Drawing: Tumour')).toBeVisible();
  for (const n of [5, 6]) {
    if (n === 6) {
      await A.keyboard.press('e');
      await expect.poll(() => sliceNow(A)).toBe(6);
      await A.keyboard.press('w');
    }
    for (const [u, v] of square) {
      const p = await at(A, 'axial', u, v);
      await A.mouse.click(p.x, p.y);
    }
    await A.keyboard.press('w');
  }
  const volumes = A.getByRole('list', { name: 'Volumes' });
  await expect(volumes).toContainText('Tumour');
  const vol = (await volumes.innerText()).replace(/\s+/g, ' ').trim();
  expect(vol).toMatch(/Tumour 25 mL 2 slices/);
  await save(A);
  await sampleAction(A, 'Mark Complete');
  s.step(
    `a 20 x 20 pixel square drawn on slices 5 and 6: Volumes says "${vol}" (25 mL, 2 slices); saved and marked complete`,
  );

  // The reviewer: Anna's measurements with her name; the final set; the 3D mask.
  const R = rita.page;
  await openEditor(R, sm, true);
  await answerStatusPrompt(R, 'Start Review');
  await expect.poll(async () => (await listItems(R)).length).toBe(6);
  const seen = await listItems(R);
  expect(seen.every((x) => x.endsWith('· Anna Annotator'))).toBe(true);
  expect(seen.map((x) => x.replace(/ · Anna Annotator$/, ''))).toEqual(all);
  await R.getByRole('button', { name: 'Final', exact: true }).click();
  await R.getByRole('button', { name: 'Build the final set' }).click();
  await expect(R.getByText(/^In the final set:/).first()).toBeVisible({ timeout: 5 * 60_000 });
  s.step(
    "Rita sees Anna's 6 measurements, with the same figures and Anna's name, and builds the final set",
  );

  const mask = await downloadFrom(
    R,
    async () => {
      await R.getByRole('button', { name: 'Download or upload annotations (COCO)' }).click();
      await R.getByRole('button', { name: 'Download the final set as a 3D mask (NIfTI)' }).click();
    },
    '20-ct-reading',
  );
  const files = unzipList(mask);
  const name = files.find((f) => /\.nii(\.gz)?$/.test(f))!;
  const raw = unzipBytes(mask, name);
  const m = maskCentre(name.endsWith('.gz') ? gunzipSync(raw) : raw);
  s.note(
    `${files.join(', ')}; dims ${m.dims.join(' x ')}, spacing ${m.pixdim.map((v) => v.toFixed(2)).join(' x ')}, sform ${m.sform}, ${m.n} voxels on ${m.slices} slices, centre ${m.world.map((v) => v.toFixed(2)).join(', ')} mm`,
  );
  expect(m.dims).toEqual([N, N, SLICES]);
  expect(m.pixdim.map((v) => Math.round(v * 100) / 100)).toEqual([2.5, 2.5, 5]);
  expect([m.n, m.slices]).toEqual([800, 2]);
  // Voxels 30 to 49 across and down on files 18 and 19, from the series' first voxel at
  // (-120, -120) mm: in RAS, (21.25, 21.25, 92.5).
  const want = [21.25, 21.25, 92.5];
  m.world.forEach((v, i) => expect(Math.abs(v - want[i]!)).toBeLessThanOrEqual(1));
  s.step(
    `the 3D mask: ${m.dims.join(' x ')} voxels of 2.5 x 2.5 x 5 mm, 800 voxels marked on 2 slices, centred where the square is in the patient (${m.world.map((v) => v.toFixed(2)).join(', ')} mm, RAS)`,
  );

  const labelsFile = JSON.parse(
    unzipRead(
      mask,
      files.find((f) => f.endsWith('labels.json'))!,
    ),
  ) as {
    values: { label: string; volume_ml: number; slices: number }[];
  };
  const tumour = labelsFile.values.find((v) => v.label === 'Tumour')!;
  expect(tumour.volume_ml).toBeCloseTo(25, 2);
  expect(tumour.slices).toBe(2);
  const measures = (
    JSON.parse(
      unzipRead(
        mask,
        files.find((f) => f.endsWith('measurements.json'))!,
      ),
    ) as {
      measurements: MeasureRow[];
    }
  ).measurements;
  s.note(
    measures
      .map(
        (x) =>
          `${x.kind} ${x.view} ${x.slice ?? x.row ?? x.column}: ${x.length_mm ?? x.angle_deg ?? `${x.mean} ${x.unit} ± ${x.sd}, ${x.area_mm2} mm²`}`,
      )
      .join('; '),
  );
  expect(measures).toHaveLength(6);
  expect(measures.every((x) => x.by === 'Anna Annotator')).toBe(true);
  const byKind = (kind: string, view: string) =>
    measures.filter((x) => x.kind === kind && x.view === view);
  expect(byKind('length', 'axial')[0]!.length_mm!).toBeCloseTo(length, 1);
  expect(byKind('angle', 'axial')[0]!.angle_deg!).toBeCloseTo(angle, 1);
  const [ball, air] = byKind('ellipse', 'axial').sort((a, b) => b.mean! - a.mean!);
  expect([ball!.mean, ball!.sd, ball!.unit, air!.mean, air!.sd]).toEqual([150, 0, 'HU', -1000, 0]);
  expect(Math.abs(ball!.area_mm2! - 706.86)).toBeLessThanOrEqual(10);
  expect(byKind('length', 'coronal')[0]!).toMatchObject({ row: 49 });
  expect(byKind('length', 'coronal')[0]!.length_mm!).toBeCloseTo(corMm, 1);
  expect(byKind('length', 'sagittal')[0]!).toMatchObject({ column: 49 });
  expect(byKind('length', 'sagittal')[0]!.length_mm!).toBeCloseTo(sagMm, 1);
  s.step(
    `labels.json: Tumour ${tumour.volume_ml} mL on ${tumour.slices} slices; measurements.json: Anna's 6 measurements, on their views, with the figures shown in the editor`,
  );
  s.step('done');
  await closeAll(t);
});
