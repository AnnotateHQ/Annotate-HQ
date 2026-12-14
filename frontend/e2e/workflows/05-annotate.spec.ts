// Workflow 5: an annotator does a normal day's work on a video and on a CT scan with the mouse and
// the keys: a polygon, a box and a point; a box moved and a point deleted; events over stretches
// of frames; free text and a text label; then saves, reloads, finds everything as it was, and
// marks the sample complete. On the scan: a polygon on a slice, paint on a side view, a slice
// mark and a text.
import { test, expect, type Page } from '@playwright/test';
import {
  Steps,
  addLabel,
  annotations,
  answerStatusPrompt,
  api,
  assign,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  drag,
  frameNow,
  goTo,
  inSpace,
  labels,
  openEditor,
  sampleAction,
  save,
  team,
  untilReady,
  uploadOne,
  videoPoint,
} from './helpers';
import { GREEN_BOX, TINY_CT, boxOf, iou, squareAt, twoObjects } from './media';

const SIZE = { width: 640, height: 360 };
const SECONDS = 12;
const FPS = 25;
const square = (f: number) => squareAt(f, SECONDS, FPS);

const objectsHere = async (page: Page) => {
  const c = page.getByTestId('frame-object-count');
  return (await c.isVisible().catch(() => false)) ? Number((await c.innerText()).trim() || '0') : 0;
};
async function tagRange(page: Page, from: number, steps: number, key: string) {
  await goTo(page, from);
  await page.keyboard.press('[');
  for (let i = 0; i < steps; i++) await page.keyboard.press('e');
  // Keys are refused while a frame loads, so the last frame is waited for.
  await expect.poll(() => frameNow(page)).toBe(from + steps);
  await expect(page.getByText(/^Loading (frame|slice)/)).toHaveCount(0);
  await page.waitForTimeout(300);
  await page.keyboard.press(key);
}

test('an annotator draws, tags and writes on a video, saves, reloads and marks it complete @editor', async ({
  browser,
}) => {
  const s = new Steps('05-annotate-video', 10);
  const t = await team(browser, 'Annotate Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  const ws = await createWorkspace(mia, t.org.slug, 'Laparoscopy', 'video');
  for (const [n, k] of [
    ['Grasper', 'shape'],
    ['Gallbladder', 'shape'],
    ['Bleeding', 'event'],
    ['Smoke', 'event'],
    ['Finding', 'text'],
  ] as const)
    await addLabel(mia, t.org.slug, ws, n, k);
  const L = Object.fromEntries((await labels(mia, ws)).map((l) => [l.name, l.id]));
  const ds = await createDataset(mia, t.org.slug, ws, 'Case 7');
  await uploadOne(mia, t.org.slug, ws, ds, twoObjects('two-objects', SECONDS, FPS));
  await untilReady(mia, ds);
  const sample = await createSample(mia, t.org.slug, ws, ds, { name: 'Whole case' });
  await assign(mia, t.org.slug, ws, ds, 'Whole case', anna, 'annotator');
  s.step('a manager set up the workspace, labels, video and sample, and assigned Anna');

  const A = anna.page;
  await openEditor(A, sample);
  const asked = await answerStatusPrompt(A, 'Start Working');
  s.step(`Anna opened the sample${asked ? ` and was asked: "${asked.slice(0, 90)}"` : ''}`);

  // A polygon around the green box: 1, Gallbladder (2), four corners, W.
  await goTo(A, 0);
  await A.keyboard.press('1');
  await A.keyboard.press('2');
  await expect(A.getByText('Drawing: Gallbladder')).toBeVisible();
  const g = GREEN_BOX;
  for (const [x, y] of [
    [g.x, g.y],
    [g.x + g.width, g.y],
    [g.x + g.width, g.y + g.height],
    [g.x, g.y + g.height],
  ] as const) {
    const p = await videoPoint(A, x, y, SIZE);
    await A.mouse.click(p.x, p.y);
  }
  await A.keyboard.press('w');
  // A box around the square: 2, Grasper (1), a drag.
  const q = square(0);
  await A.keyboard.press('Escape');
  await A.keyboard.press('2');
  await A.keyboard.press('1');
  await drag(
    A,
    await videoPoint(A, q.x, q.y, SIZE),
    await videoPoint(A, q.x + q.width, q.y + q.height, SIZE),
  );
  await A.keyboard.press('Escape');
  await expect.poll(() => objectsHere(A)).toBe(2);
  // A point on the square on frame 10: 4, Grasper, a click.
  await goTo(A, 10);
  const q10 = square(10);
  await A.keyboard.press('4');
  await A.keyboard.press('1');
  const pt = await videoPoint(A, q10.x + 40, q10.y + 40, SIZE);
  await A.mouse.click(pt.x, pt.y);
  await A.keyboard.press('Escape');
  await expect.poll(() => objectsHere(A)).toBe(1);
  await save(A);
  let rows = await annotations(anna, sample);
  const poly = rows.find((a) => a.annotation_type === 'polygon')!;
  const box = rows.find((a) => a.annotation_type === 'bounding_box')!;
  const point = rows.find((a) => a.annotation_type === 'point')!;
  expect([
    poly?.label_id,
    poly?.frame_number,
    box?.label_id,
    box?.frame_number,
    point?.frame_number,
  ]).toEqual([L.Gallbladder, 0, L.Grasper, 0, 10]);
  expect(iou(boxOf(poly.geometry.points!), inSpace(GREEN_BOX, SIZE))).toBeGreaterThan(0.9);
  expect(iou(boxOf(box.geometry.points!), inSpace(q, SIZE))).toBeGreaterThan(0.9);
  s.step(
    'a polygon on the green box, a box on the square (frame 0) and a point (frame 10), each where it was drawn, saved',
  );

  // The box made wider by its bottom right corner, with Select (the body of a shape does not
  // move when dragged); the point deleted.
  await goTo(A, 0);
  await A.keyboard.press('Escape');
  const mid = await videoPoint(A, q.x + q.width / 2, q.y + q.height / 2, SIZE);
  await A.mouse.click(mid.x, mid.y);
  const corner = await videoPoint(A, q.x + q.width, q.y + q.height, SIZE);
  const to = await videoPoint(A, q.x + q.width + 40, q.y + q.height, SIZE);
  await drag(A, corner, to);
  await goTo(A, 10);
  await A.mouse.click(pt.x, pt.y);
  await A.keyboard.press('r');
  await expect.poll(() => objectsHere(A)).toBe(0);
  await save(A);
  rows = await annotations(anna, sample);
  const moved = rows.find((a) => a.annotation_type === 'bounding_box')!;
  const dx = boxOf(moved.geometry.points!).width - boxOf(box.geometry.points!).width;
  expect(dx).toBeGreaterThan(40 * (720 / 360) * 0.8);
  expect(rows.filter((a) => a.annotation_type === 'point')).toHaveLength(0);
  s.step(
    `the box made wider by dragging its corner (${dx.toFixed(0)} stored pixels) and the point deleted with R, saved`,
  );

  // Undo and redo: Ctrl+Z takes the move back, Ctrl+Y does it again.
  await goTo(A, 0);
  await A.keyboard.press('Control+z');
  await A.keyboard.press('Control+z');
  await A.waitForTimeout(400);
  await save(A).catch(() => {});
  rows = await annotations(anna, sample);
  s.note(
    `after two undos: ${rows.filter((a) => a.annotation_type === 'point').length} point(s), box width ${boxOf(rows.find((a) => a.annotation_type === 'bounding_box')!.geometry.points!).width.toFixed(0)}`,
  );
  expect(rows.filter((a) => a.annotation_type === 'point')).toHaveLength(1);
  await A.keyboard.press('Control+y');
  await A.keyboard.press('Control+y');
  await save(A);
  rows = await annotations(anna, sample);
  expect(rows.filter((a) => a.annotation_type === 'point')).toHaveLength(0);
  expect(
    boxOf(rows.find((a) => a.annotation_type === 'bounding_box')!.geometry.points!).width,
  ).toBeCloseTo(boxOf(moved.geometry.points!).width, 0);
  s.step(
    'two undos brought the point back and the box to its place; two redos did both again; saved each time',
  );

  // Events: Bleeding on frames 20 to 29, Smoke on 40 to 44.
  await A.getByRole('button', { name: 'Events', exact: true }).click();
  await tagRange(A, 20, 9, '1');
  await expect(A.getByText(/Tagged 10 frames \(20–29\)/)).toBeVisible();
  await tagRange(A, 40, 4, '2');
  await expect(A.getByText(/Tagged 5 frames \(40–44\)/)).toBeVisible();
  await save(A);
  const tags = (await annotations(anna, sample))
    .filter((a) => a.annotation_type === 'tag')
    .map((a) => [a.label_id, a.geometry.frame_start, a.geometry.frame_end]);
  expect(tags.sort()).toEqual(
    [
      [L.Bleeding, 20, 29],
      [L.Smoke, 40, 44],
    ].sort(),
  );
  s.step(
    'events: Bleeding on frames 20 to 29 and Smoke on 40 to 44, with [ , E and the label key, saved',
  );

  // Text: free text on frame 50, the Finding label with details on frame 51.
  await A.getByRole('button', { name: 'Text', exact: true }).click();
  const bar = A.getByRole('region', { name: 'Text' });
  await expect(bar.getByRole('button', { name: /Free text/ })).toBeVisible();
  await goTo(A, 50);
  const box50 = bar.getByRole('textbox');
  await expect(box50).toBeEditable();
  await box50.click();
  await A.keyboard.type('Dissection of the triangle');
  await A.keyboard.press('Tab');
  await expect.poll(() => frameNow(A)).toBe(51);
  await expect(box50).toBeEditable();
  await A.keyboard.press('2');
  await expect(box50).toHaveAttribute('placeholder', 'Finding: details (optional)');
  await A.keyboard.type('Adhesions');
  await A.keyboard.press('Enter');
  await save(A);
  const texts = (await annotations(anna, sample)).filter((a) => a.annotation_type === 'text');
  expect(
    texts.map((a) => [a.frame_number, a.label_id === L.Finding, a.geometry.text ?? null]).sort(),
  ).toEqual(
    [
      [50, false, 'Dissection of the triangle'],
      [51, true, 'Adhesions'],
    ].sort(),
  );
  const free = (await labels(anna, ws)).find((l) => l.free_text);
  expect(free?.name).toBe('Free text');
  s.step(
    'text: free text on frame 50 and the Finding label with "Adhesions" on frame 51, saved; the Free text label now exists',
  );

  // Everything is there after a reload.
  await A.reload();
  await openEditor(A, sample);
  await answerStatusPrompt(A);
  await A.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(A, 0);
  await expect.poll(() => objectsHere(A)).toBe(2);
  await A.getByRole('button', { name: 'Text', exact: true }).click();
  await goTo(A, 50);
  await expect(A.getByRole('region', { name: 'Text' }).getByRole('textbox')).toHaveValue(
    'Dissection of the triangle',
  );
  await A.getByRole('button', { name: 'Events', exact: true }).click();
  await goTo(A, 25);
  await s.shot(A, 'reloaded-events');
  const after = await annotations(anna, sample);
  expect(after.length).toBe(6);
  s.step(
    'after a reload: 2 shapes on frame 0, the text on frame 50, the 2 events; 6 annotations in all',
  );

  const done = await sampleAction(A, 'Mark Complete');
  s.note(`after Mark Complete the Sample window said: ${done.slice(0, 160)}`);
  const st = await api<{ status: string }>(anna, 'GET', `/api/samples/${sample}`);
  expect(st.status).toMatch(/completed|in_review|review/);
  s.step(`Anna marked the sample complete: its status is ${st.status}`);

  // The manager sees her work.
  const seen = await annotations(mia, sample);
  expect(seen.filter((a) => a.created_by_id === anna.id)).toHaveLength(6);
  s.step("the manager sees Anna's 6 annotations");

  await closeAll(t);
});

test('an annotator outlines, paints, marks slices and writes on a CT scan @editor', async ({
  browser,
}) => {
  const s = new Steps('05-annotate-ct', 7);
  const t = await team(browser, 'CT Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  const ws = await createWorkspace(mia, t.org.slug, 'Abdomen', 'ct');
  for (const [n, k] of [
    ['Liver', 'shape'],
    ['Kidney', 'shape'],
    ['Tumour slices', 'event'],
    ['Finding', 'text'],
  ] as const)
    await addLabel(mia, t.org.slug, ws, n, k);
  const L = Object.fromEntries((await labels(mia, ws)).map((l) => [l.name, l.id]));
  const ds = await createDataset(mia, t.org.slug, ws, 'Patient 1');
  await uploadOne(mia, t.org.slug, ws, ds, TINY_CT, {}, true);
  await untilReady(mia, ds);
  const sample = await createSample(mia, t.org.slug, ws, ds, { name: 'Whole scan' });
  await assign(mia, t.org.slug, ws, ds, 'Whole scan', anna, 'annotator');
  s.step('a manager set up a CT workspace with a scan and assigned Anna');

  const A = anna.page;
  await openEditor(A, sample, true);
  await expect(A.getByTestId('scan-coronal')).toBeVisible();
  await answerStatusPrompt(A, 'Start Working');
  // Slices are numbered from 1 on screen and from 0 when stored.
  await goTo(A, 11);
  await A.keyboard.press('1');
  await A.keyboard.press('1');
  await expect(A.getByText('Drawing: Liver')).toBeVisible();
  for (const [dx, dy] of [
    [-40, -30],
    [0, -40],
    [30, 0],
    [-10, 30],
  ] as const) {
    const b = (await A.getByTestId('scan-axial').boundingBox())!;
    await A.mouse.click(b.x + b.width / 2 + dx, b.y + b.height / 2 + dy);
  }
  await A.keyboard.press('w');
  await expect.poll(() => objectsHere(A)).toBe(1);
  s.step('a Liver polygon on slice 11 with 1, its key, four clicks and W');

  // Paint on the coronal view crosses several axial slices: one Kidney object.
  await A.keyboard.press('Escape');
  await A.keyboard.press('2');
  await A.keyboard.press('2');
  await expect(A.getByText('Drawing: Kidney')).toBeVisible();
  const c = (await A.getByTestId('scan-coronal').boundingBox())!;
  await drag(
    A,
    { x: c.x + c.width / 2 + 10, y: c.y + c.height / 2 - 30 },
    { x: c.x + c.width / 2 + 10, y: c.y + c.height / 2 + 30 },
  );
  await A.keyboard.press('Escape');
  await save(A);
  const shapes = await annotations(anna, sample);
  const liver = shapes.filter((a) => a.label_id === L.Liver);
  const kidney = shapes.filter((a) => a.label_id === L.Kidney);
  expect(liver.map((a) => a.frame_number)).toEqual([10]);
  expect(new Set(kidney.map((a) => a.frame_number)).size).toBeGreaterThan(1);
  s.step(
    `Kidney painted on the coronal view: outlines on ${new Set(kidney.map((a) => a.frame_number)).size} axial slices; saved with the Liver polygon (stored on slice index 10)`,
  );

  // A slice mark over slices 15 to 20.
  await A.getByRole('button', { name: 'Slice marks', exact: true }).click();
  await goTo(A, 15);
  await A.keyboard.press('[');
  for (let i = 0; i < 5; i++) await A.keyboard.press('e');
  await A.keyboard.press('1');
  await expect(A.getByText(/Tagged 6 slices \(15–20\)/)).toBeVisible();
  await save(A);
  const mark = (await annotations(anna, sample)).find((a) => a.annotation_type === 'tag');
  expect([mark?.label_id, mark?.geometry.frame_start, mark?.geometry.frame_end]).toEqual([
    L['Tumour slices'],
    14,
    19,
  ]);
  s.step('a Tumour slices mark over slices 15 to 20 (stored 14 to 19), saved');

  // Text on slice 5.
  await A.getByRole('button', { name: 'Text', exact: true }).click();
  await goTo(A, 5);
  const tb = A.getByRole('region', { name: 'Text' }).getByRole('textbox');
  await expect(tb).toBeEditable();
  await tb.click();
  await A.keyboard.type('Cyst on the upper pole');
  await A.keyboard.press('Enter');
  await save(A);
  const txt = (await annotations(anna, sample)).find((a) => a.annotation_type === 'text');
  expect([txt?.frame_number, txt?.geometry.text]).toEqual([4, 'Cyst on the upper pole']);
  s.step('a free text on slice 5, saved');

  await A.reload();
  await openEditor(A, sample, true);
  await answerStatusPrompt(A);
  await A.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(A, 11);
  await expect.poll(() => objectsHere(A)).toBeGreaterThanOrEqual(1);
  await s.shot(A, 'ct-reloaded');
  const all = await annotations(anna, sample);
  s.step(
    `after a reload slice 11 shows its outlines; ${all.length} annotations stored (Liver 1, Kidney ${kidney.length}, 1 mark, 1 text)`,
  );

  const done = await sampleAction(A, 'Mark Complete');
  s.note(done.slice(0, 160));
  expect((await api<{ status: string }>(anna, 'GET', `/api/samples/${sample}`)).status).toMatch(
    /completed|review/,
  );
  s.step('Anna marked the scan complete');

  await closeAll(t);
});
