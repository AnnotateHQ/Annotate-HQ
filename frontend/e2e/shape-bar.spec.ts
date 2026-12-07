import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  applyAuth,
  auth,
  cleanup,
  jsonOk,
  pickTool,
  postWithRetry,
  putWithRetry,
  seedProject,
  type Created,
  type SeededProject,
  type SeededUser,
} from './helpers';
import { freshUser } from './shared-user';
import {
  expectKeysWork,
  expectScanWords,
  goToSlice,
  newSample,
  openScan,
  seedCtProject,
  type CtProject,
} from './ct-helpers';

/**
 * The shape bar, shown while an outline is selected: fewer points with the
 * slider (one outline, or every outline of its label on this slice or on every
 * slice), Redraw part, Cut in two and Delete, with real clicks, on a CT scan in
 * each layout and on a video.
 */

type Point = [number, number];
interface Saved {
  frame_number: number;
  label_id: string;
  source: string;
  geometry: { points: Point[] };
}

let user: SeededUser;
let api: APIRequestContext;
let ct: CtProject;
let video: SeededProject;

test.beforeAll(async ({ playwright }) => {
  api = await playwright.request.newContext({
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
  });
  user = await freshUser(api);
  ct = await seedCtProject(api, user);
  video = await seedProject(api, user, { labels: ['Car'] });
});

test.afterAll(async () => {
  if (ct) await cleanup(api, user, ct.org.slug);
  if (video) await cleanup(api, user, video.org.slug);
  await api.dispose();
});

/** The test scan is 64 x 64 voxels, stored in a 720 x 720 annotation space. */
const VOXEL = 720 / 64;

/** The outline of a disc along the voxel grid, one point at each corner, as
 *  TotalSegmentator draws it. */
function stairOutline(cx: number, cy: number, r: number): Point[] {
  const out: Point[] = [];
  for (let i = 0; i < 720; i++) {
    const a = (i / 720) * 2 * Math.PI;
    const p: Point = [
      Math.round((cx + r * Math.cos(a)) / VOXEL) * VOXEL,
      Math.round((cy + r * Math.sin(a)) / VOXEL) * VOXEL,
    ];
    const last = out[out.length - 1];
    if (last && last[0] === p[0] && last[1] === p[1]) continue;
    if (last && last[0] !== p[0] && last[1] !== p[1]) out.push([p[0], last[1]]);
    out.push(p);
  }
  const first = out[0]!;
  const last = out[out.length - 1]!;
  if (last[0] === first[0] && last[1] === first[1]) out.pop();
  return out;
}

const label = (name: string) => ct.labels.find((l) => l.name === name)!;

async function shapes(sampleId: string): Promise<Saved[]> {
  const r = await api.get(`/api/annotations?sample_id=${sampleId}`, { headers: auth(user) });
  expect(r.ok(), `annotations -> ${r.status()}`).toBeTruthy();
  return (await r.json()) as Saved[];
}

/** The number of points of each saved outline of a label on a frame. */
async function pointsOn(sampleId: string, labelId: string, frame: number): Promise<number[]> {
  return (await shapes(sampleId))
    .filter((s) => s.label_id === labelId && s.frame_number === frame)
    .map((s) => s.geometry.points.length)
    .sort((a, b) => a - b);
}

/** Where a point of the annotation space is on screen, over the axial view. */
async function onAxial(page: Page, p: Point) {
  const box = (await page.getByTestId('scan-axial').boundingBox())!;
  return { x: box.x + (p[0] / 720) * box.width, y: box.y + (p[1] / 720) * box.height };
}

async function clickAxial(page: Page, p: Point) {
  const at = await onAxial(page, p);
  await page.mouse.click(at.x, at.y);
}

/** Moves the points slider with the mouse, as a user does, `step` steps to
 *  the left of its right end, where every point is kept. */
async function slideTo(page: Page, step: number) {
  const slider = page.getByRole('slider', { name: 'Points' });
  const box = (await slider.boundingBox())!;
  const max = Number(await slider.getAttribute('max'));
  await expect(slider).toHaveValue(String(max));
  const value = max - step;
  let x = box.x + 8 + ((box.width - 16) * value) / max;
  for (let tries = 0; tries < 6; tries++) {
    await page.mouse.click(x, box.y + box.height / 2);
    const now = Number(await slider.inputValue());
    if (now === value) return;
    x += now < value ? 2 : -2;
  }
  await expect(slider).toHaveValue(String(value));
}

/** The number of points the bar says the outlines will keep. */
async function keptPoints(page: Page): Promise<number> {
  const text = await page.getByTestId('shape-bar-points').innerText();
  const m = /^([\d,]+) of /.exec(text);
  expect(m, `points read "${text}"`).not.toBeNull();
  return Number(m![1]!.replace(/,/g, ''));
}

test('the shape bar changes outlines on a CT scan, in every layout', async ({ page }) => {
  const sample = await newSample(api, user, ct.dataset.id, { name: 'Shape bar' });
  const liver = stairOutline(360, 360, 150);
  const spleen = stairOutline(560, 220, 70);
  const seeded = (labelId: string, frame: number, points: Point[]) => ({
    sample_id: sample.id,
    label_id: labelId,
    frame_number: frame,
    annotation_type: 'polygon',
    geometry: { points },
    source: 'segmented',
  });
  await jsonOk(
    await putWithRetry(
      api,
      `/api/annotations/save/${sample.id}`,
      {
        annotations: [
          seeded(label('Liver').id, 9, liver),
          seeded(label('Liver').id, 10, liver),
          seeded(label('Spleen').id, 9, spleen),
        ],
      },
      auth(user),
    ),
    'save the outlines',
  );

  await applyAuth(page, user);
  await openScan(page, sample.id);
  await goToSlice(page, 10);
  const bar = page.getByTestId('shape-bar');
  const points = page.getByTestId('shape-bar-points');
  await expect(bar).toHaveCount(0);

  // A click on the liver selects it, and the bar shows its points.
  await clickAxial(page, [360, 360]);
  await expect(bar).toBeVisible();
  await expect(points).toHaveText(`${liver.length} points`);
  await expectScanWords(page, 'the shape bar');

  // Points slider to the left: the preview says how many are kept, Apply keeps them.
  await slideTo(page, 4);
  await expect(points).toContainText(`of ${liver.length} points · up to 1 px from the outline`);
  const kept = await keptPoints(page);
  expect(kept).toBeLessThan(liver.length);
  await bar.getByRole('button', { name: 'Apply' }).click();
  await expect(points).toHaveText(`${kept} points`);
  await expectKeysWork(page, 'the points slider');
  await page.keyboard.press('Control+s');
  await expect.poll(() => pointsOn(sample.id, label('Liver').id, 9)).toEqual([kept]);
  expect(await pointsOn(sample.id, label('Liver').id, 10)).toEqual([liver.length]);
  // Changed by hand: a later TotalSegmentator run leaves it.
  expect(
    (await shapes(sample.id)).find((s) => s.frame_number === 9 && s.label_id === label('Liver').id)!
      .source,
  ).toBe('manual');

  // Every liver on every slice, in one step that Ctrl+Z takes back. Keys
  // reach the editor after the list (moving away from the slice closes the
  // bar, and it opens again on "This shape").
  const scope = bar.getByRole('combobox', { name: 'Outlines changed' });
  await clickAxial(page, [360, 360]);
  await scope.selectOption({ label: 'Liver on every slice' });
  await expectKeysWork(page, 'the outlines list');
  await clickAxial(page, [360, 360]);
  await expect(scope).toHaveValue('shape');
  await scope.selectOption({ label: 'Liver on every slice' });
  await slideTo(page, 9);
  await expect(points).toContainText(`of ${kept + liver.length} points on 2 shapes`);
  const few = await keptPoints(page);
  await bar.getByRole('button', { name: 'Apply' }).click();
  await expect(points).toHaveText(`${few} points on 2 shapes`);
  await page.keyboard.press('Control+z');
  await expect(points).toHaveText(`${kept + liver.length} points on 2 shapes`);
  await page.keyboard.press('Control+y');
  await page.keyboard.press('Control+s');
  await expect
    .poll(async () => {
      const a = await pointsOn(sample.id, label('Liver').id, 9);
      const b = await pointsOn(sample.id, label('Liver').id, 10);
      return a[0]! + b[0]!;
    })
    .toBe(few);
  expect(await pointsOn(sample.id, label('Spleen').id, 9)).toEqual([spleen.length]);

  // Redraw part: a click on a dot starts it, a point outside the outline,
  // then a click on another dot ends it.
  const reduced = (await shapes(sample.id)).find(
    (s) => s.frame_number === 9 && s.label_id === label('Liver').id,
  )!.geometry.points;
  await clickAxial(page, [360, 360]);
  await bar.getByRole('button', { name: 'Redraw part' }).click();
  await expect(bar.getByText('Click a dot of the outline to start')).toBeVisible();
  await clickAxial(page, reduced[0]!);
  await expect(page.getByText('Click another dot of the outline to finish')).toBeVisible();
  const outside: Point = [reduced[0]![0] + 60, (reduced[0]![1] + reduced[1]![1]) / 2 + 60];
  await clickAxial(page, outside);
  await clickAxial(page, reduced[2]!);
  await expect(page.getByText('Click another dot of the outline to finish')).toHaveCount(0);
  await page.keyboard.press('Control+s');
  await expect
    .poll(async () => {
      const liverNow = (await shapes(sample.id)).find(
        (s) => s.frame_number === 9 && s.label_id === label('Liver').id,
      )!.geometry.points;
      return liverNow.some((p) => Math.hypot(p[0] - outside[0], p[1] - outside[1]) < 2);
    })
    .toBe(true);

  // Cut in two: the cut tool, then two clicks across the liver.
  await clickAxial(page, [360, 360]);
  await bar.getByRole('button', { name: 'Cut in two' }).click();
  await expect(page.getByText('Click two points across a shape to cut it in two')).toBeVisible();
  await clickAxial(page, [120, 360]);
  await clickAxial(page, [600, 360]);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+s');
  await expect.poll(async () => (await pointsOn(sample.id, label('Liver').id, 9)).length).toBe(2);

  // Delete: one half goes.
  await clickAxial(page, [360, 290]);
  await bar.getByRole('button', { name: 'Delete' }).click();
  await expect(bar).toHaveCount(0);
  await page.keyboard.press('Control+s');
  await expect.poll(async () => (await pointsOn(sample.id, label('Liver').id, 9)).length).toBe(1);

  // The bar in each layout: select the spleen, preview, Cancel.
  for (const layout of ['Three views', '2 × 2', 'Axial large']) {
    await page.getByRole('button', { name: layout, exact: true }).click();
    await clickAxial(page, [560, 220]);
    await expect(bar, layout).toBeVisible();
    await expect(points).toHaveText(`${spleen.length} points`);
    await slideTo(page, 5);
    await expect(points).toContainText(`of ${spleen.length} points`);
    await bar.getByRole('button', { name: 'Cancel' }).click();
    await expect(points).toHaveText(`${spleen.length} points`);
    await page.keyboard.press('Escape');
    await expect(bar).toHaveCount(0);
    await expectKeysWork(page, `the shape bar in the ${layout} layout`);
  }
  await page.keyboard.press('Control+s');
  expect(await pointsOn(sample.id, label('Spleen').id, 9)).toEqual([spleen.length]);
});

test('the shape bar reduces the points of an outline drawn by hand on a video', async ({
  page,
}) => {
  const sample = await jsonOk<Created>(
    await postWithRetry(
      api,
      `/api/samples?dataset_id=${video.dataset.id}`,
      { name: 'Shape bar' },
      auth(user),
    ),
    'create sample',
  );
  await applyAuth(page, user);
  await page.goto(`/editor/${sample.id}`);
  const canvas = page.getByTestId('annotation-canvas');
  await expect(canvas).toBeVisible();
  await expect(page.getByText('Loading saved annotations')).toHaveCount(0);
  const box = (await canvas.boundingBox())!;
  const cx = box.x + 300;
  const cy = box.y + 260;

  // A dense outline, drawn with Shift pressed (a point every few pixels).
  await pickTool(page, 'Polygon (1)', 'Car');
  await page.mouse.click(cx + 120, cy);
  await page.keyboard.down('Shift');
  for (let i = 1; i <= 90; i++) {
    const a = (i / 90) * 2 * Math.PI;
    await page.mouse.move(cx + 120 * Math.cos(a), cy + 90 * Math.sin(a));
  }
  await page.keyboard.up('Shift');
  await page.keyboard.press('w');
  await page.getByTitle('Select (Esc)').click();
  await page.keyboard.press('Control+s');
  const drawn = async () =>
    (await shapes(sample.id)).filter((s) => s.label_id === video.labels[0]!.id);
  await expect.poll(async () => (await drawn()).length).toBe(1);
  const before = (await drawn())[0]!.geometry.points.length;
  expect(before).toBeGreaterThan(30);

  await page.mouse.click(cx, cy);
  const bar = page.getByTestId('shape-bar');
  await expect(bar).toBeVisible();
  await expect(page.getByTestId('shape-bar-points')).toHaveText(`${before} points`);
  await expect(bar.getByRole('option', { name: 'Car on every frame' })).toHaveCount(1);
  await slideTo(page, 6);
  const kept = await keptPoints(page);
  expect(kept).toBeLessThan(before);
  await bar.getByRole('button', { name: 'Apply' }).click();
  // Keys go back to the editor after the slider: Escape lets go of the shape.
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await page.keyboard.press('Control+s');
  await expect.poll(async () => (await drawn())[0]!.geometry.points.length).toBe(kept);
});
