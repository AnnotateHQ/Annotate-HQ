import { inflateRawSync } from 'node:zlib';
import { test, expect, type APIRequestContext } from '@playwright/test';
import { TINY_MP4, applyAuth, auth, cleanup, type SeededUser } from './helpers';
import { freshUser } from './shared-user';
import {
  TINY_CT_SLICES,
  activeTool,
  registerAnnotator,
  serviceUp,
  drag,
  expectKeysWork,
  expectScanWords,
  goToSlice,
  newSample,
  objectsHere,
  openScan,
  savedShapes,
  seedCtProject,
  slice,
  viewPoint,
  type CtProject,
} from './ct-helpers';

/**
 * CT scans, end to end with real keys and clicks. Each tool must behave as it
 * does on video. The tests in this file share one CT scans workspace
 * with a made-up 40-slice abdomen in it (fixtures/make_tiny_ct.py), and each
 * test creates its own sample.
 */

let user: SeededUser;
let project: CtProject;
let api: APIRequestContext;

/** A sample's COCO export, by the fields these tests check. */
interface CocoFile {
  info: { media: string };
  images: { file_name: string }[];
}

test.beforeAll(async ({ playwright }) => {
  api = await playwright.request.newContext({
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
  });
  user = await freshUser(api);
  project = await seedCtProject(api, user);
});

test.afterAll(async () => {
  if (project) await cleanup(api, user, project.org.slug);
  await api.dispose();
});

// A stack with its rate limit on (300 requests a minute per person by
// default) answers a suite that opens the editor in test after test with 429
// responses, and a pause between tests keeps the suite under the limit. Set
// E2E_PACE_MS=25000 for such a stack. CI, and a stack started as
// playwright.config.ts describes, have the rate limit off.
test.beforeEach(async () => {
  const pace = Number(process.env.E2E_PACE_MS ?? 0);
  if (pace > 0) await new Promise((r) => setTimeout(r, pace));
});

const label = (name: string) => project.labels.find((l) => l.name === name)!;

test('a CT scans workspace says so, and takes only scans', async ({ page }) => {
  await applyAuth(page, user);
  await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}`);
  await expect(page.getByTestId('workspace-kind').first()).toHaveText(/CT scans/);
  // The sidebar shows only the workspace's icon, with no line naming its
  // kind.
  await expect(page.getByTestId('sidebar-workspace-kind')).toHaveCount(0);
  // The dataset card: slices, spacing (as precise as the scan gives it, no
  // trailing zero: 5 mm, 0.625 mm), modality.
  const card = page.getByRole('main').getByRole('link', { name: /E2E Abdomen/ });
  await expect(card).toContainText(`${TINY_CT_SLICES}`);
  await expect(card).toContainText('Slices');
  await expect(card).toContainText('5 mm');
  await expectScanWords(page, 'the CT workspace page');

  await expect(page.getByRole('button', { name: 'Upload scans' })).toBeVisible();
  // An empty dataset, as an upload that did not finish leaves it.
  const empty = await api.post(`/api/datasets?workspace_id=${project.workspace.id}`, {
    headers: auth(user),
    data: { name: 'Wrong kind' },
  });
  expect(empty.ok()).toBe(true);
  const { id } = (await empty.json()) as { id: string };
  await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/ds/${id}`);
  await expect(page.getByText('Upload a CT scan to this dataset')).toBeVisible();
  await expectScanWords(page, 'an empty CT dataset');
  // A video dropped on a CT scans dataset is refused with a message.
  await page.getByLabel('Scan file').setInputFiles(TINY_MP4);
  await expect(page.getByText(/CT scan|DICOM|NIfTI/).first()).toBeVisible();
  await expect(page.getByText(/uploading \d+%/)).toHaveCount(0);
});

test('the dataset page speaks of slices, numbered from 1, with no fps', async ({ page }) => {
  await applyAuth(page, user);
  await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/ds/${project.dataset.id}`);
  await expect(page.getByText(`${TINY_CT_SLICES} slices`)).toBeVisible();
  await expectScanWords(page, 'the CT dataset page');

  await page.getByRole('button', { name: 'New sample' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder(/e.g. Phase A/i).fill('Slices 11 to 20');
  await expect(dialog.getByRole('button', { name: 'Whole scan' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: /fps/i })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Sampled' }).click();
  await expect(dialog.getByLabel('Percent of slices')).toBeVisible();
  await expect(dialog.getByRole('button', { name: /fps/i })).toHaveCount(0);
  await expectScanWords(page, 'the sampled sample choice');

  await dialog.getByRole('button', { name: 'Slice range' }).click();
  const start = dialog.getByLabel('Start slice');
  const end = dialog.getByLabel('End slice');
  await expect(start).toHaveValue('1');
  await expect(end).toHaveAttribute('placeholder', `${TINY_CT_SLICES}`);
  await end.fill(`${TINY_CT_SLICES + 1}`);
  await expect(dialog.getByRole('alert')).toHaveText(
    `The end slice can be ${TINY_CT_SLICES} at most, the last slice of the scan.`,
  );
  await start.fill('0');
  await expect(dialog.getByRole('alert')).toHaveText(
    'The start slice must be a whole number, 1 or more.',
  );
  await start.fill('11');
  await end.fill('20');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog).toBeHidden();
  const row = page.getByRole('row', { name: /Slices 11 to 20/ });
  await expect(row).toContainText('Slices 11–20');

  // Stored as frames 10 to 19.
  const samples = (await (
    await api.get(`/api/samples?dataset_id=${project.dataset.id}`, { headers: auth(user) })
  ).json()) as { name: string; start_frame: number | null; end_frame: number | null }[];
  const made = samples.find((s) => s.name === 'Slices 11 to 20');
  expect([made?.start_frame, made?.end_frame]).toEqual([10, 19]);

  // The next sample's range starts at slice 1 again.
  await page.getByRole('button', { name: 'New sample' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Slice range' }).click();
  await expect(page.getByRole('dialog').getByLabel('Start slice')).toHaveValue('1');
  await page.keyboard.press('Escape');
});

test('the editor counts slices from 1 and its keys work after every control', async ({ page }) => {
  const sample = await newSample(api, user, project.dataset.id, { name: 'Keys' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await expectScanWords(page, 'the CT editor');

  await page.keyboard.press('Home');
  await expect.poll(() => slice(page)).toBe(1);
  await page.keyboard.press('End');
  await expect.poll(() => slice(page)).toBe(TINY_CT_SLICES);
  await page.keyboard.press('Home');
  await page.keyboard.press('v');
  await expect.poll(() => slice(page)).toBe(11);
  await page.keyboard.press('c');
  await expect.poll(() => slice(page)).toBe(1);
  await expect(page.getByText(`Slice 1 / ${TINY_CT_SLICES}`)).toBeVisible();

  // Every control of the scan panel, then a key.
  for (const name of ['Three views', '2 × 2', 'Axial large']) {
    await page.getByRole('button', { name, exact: true }).click();
    await expectKeysWork(page, `the ${name} layout`);
  }
  for (const name of ['Lung', 'Bone', 'Soft tissue']) {
    await page.getByRole('button', { name, exact: true }).click();
    await expectKeysWork(page, `the ${name} window`);
  }
  await page.getByRole('button', { name: 'Invert' }).click();
  await expectKeysWork(page, 'Invert');
  await page.getByRole('button', { name: 'Invert' }).click();
  // The slab thickness, picked with the mouse then Enter, as a user does.
  const thickness = page.getByRole('combobox').filter({ hasText: 'One slice' });
  await thickness.click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expectKeysWork(page, 'the thickness list');
  // The wheel over the axial view moves through the slices, not the page.
  const axial = page.getByTestId('scan-axial');
  const box = (await axial.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const at = await slice(page);
  await page.mouse.wheel(0, 120);
  await expect.poll(() => slice(page)).not.toBe(at);

  // The shortcuts list: slices, Paint and Erase.
  await page.keyboard.press('F1');
  const keys = page.getByRole('dialog');
  await expect(keys).toContainText('Previous / next slice');
  await expect(keys).toContainText('Paint');
  await expect(keys).toContainText('Erase');
  await expectScanWords(page, 'the shortcuts list');
  await page.keyboard.press('Escape');
});

test('brightness, contrast and opacity in Appearance change the three views', async ({ page }) => {
  const sample = await newSample(api, user, project.dataset.id, { name: 'Appearance' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await page.getByRole('button', { name: /Appearance/ }).click();
  // The filter on a view's picture: on the axial view it is on the view's
  // container, on the side views on the picture itself.
  const filterOf = (testId: string) =>
    page.getByTestId(testId).evaluate((el) => {
      let e: HTMLElement | null = el as HTMLElement;
      const own = e.querySelector<HTMLElement>('canvas[aria-label]');
      if (own?.style.filter) return own.style.filter;
      while (e && !e.style.filter) e = e.parentElement;
      return e?.style.filter ?? '';
    });
  /** Clicks a slider at a share of its width, as a user does. */
  const clickSlider = async (name: string, share: number) => {
    const slider = page.getByLabel(name, { exact: true });
    const box = (await slider.boundingBox())!;
    await page.mouse.click(box.x + box.width * share, box.y + box.height / 2);
    return slider.inputValue();
  };

  for (const layout of ['Three views', '2 × 2', 'Axial large']) {
    await page.getByRole('button', { name: layout, exact: true }).click();
    const brightness = await clickSlider('Brightness', 0.8);
    const contrast = await clickSlider('Contrast', 0.3);
    expect(brightness, layout).not.toBe('100');
    expect(contrast, layout).not.toBe('100');
    const wanted = `brightness(${brightness}%) contrast(${contrast}%)`;
    for (const view of ['scan-axial', 'scan-coronal', 'scan-sagittal']) {
      expect(await filterOf(view), `${view} in ${layout}`).toBe(wanted);
    }
    const opacity = await clickSlider('Opacity', 0.2);
    for (const view of ['scan-coronal-shapes', 'scan-sagittal-shapes']) {
      await expect(page.getByTestId(view), `${view} in ${layout}`).toHaveCSS(
        'opacity',
        String(Number(opacity) / 100),
      );
    }
    await expectKeysWork(page, `the Appearance sliders in the ${layout} layout`);
  }
});

const groups = async (sampleId: string) =>
  new Set((await savedShapes(api, user, sampleId)).map((a) => a.group_id)).size;

test('Polygon draws a new object on the axial view and on the side views', async ({ page }) => {
  const sample = await newSample(api, user, project.dataset.id, { name: 'Polygon' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await goToSlice(page, 11);

  // As on a video: 1 (Polygon), then the label, then points, then W.
  // The labels are numbered in the order they were made: Kidney 1, Liver 2, Spleen 3.
  await page.keyboard.press('1');
  await page.keyboard.press('2');
  await expect(page.getByText('Drawing: Liver')).toBeVisible();
  for (const [dx, dy] of [
    [-40, -30],
    [0, -40],
    [30, 0],
    [-10, 30],
  ]) {
    const p = await viewPoint(page, 'scan-axial', dx, dy);
    await page.mouse.click(p.x, p.y);
  }
  await page.keyboard.press('w');
  await expect.poll(() => objectsHere(page)).toBe(1);
  expect(await activeTool(page)).toBe('Select (Esc)');
  // W again: back to Polygon with Liver, as for any tool.
  await page.keyboard.press('w');
  expect(await activeTool(page)).toBe('Polygon (1)');

  // On the coronal view: points, closed by clicking the first one again,
  // make a new object.
  const first = await viewPoint(page, 'scan-coronal', -20, -10);
  await page.mouse.click(first.x, first.y);
  for (const [dx, dy] of [
    [20, -10],
    [20, 20],
    [-20, 20],
  ]) {
    const p = await viewPoint(page, 'scan-coronal', dx, dy);
    await page.mouse.click(p.x, p.y);
  }
  await page.mouse.click(first.x, first.y);
  await page.keyboard.press('Control+s');
  await expect.poll(() => groups(sample.id)).toBe(2);
  const shapes = await savedShapes(api, user, sample.id);
  // The side view's outline is on several axial slices.
  expect(new Set(shapes.map((a) => a.frame_number)).size).toBeGreaterThan(1);

  // Undo takes the side view's object back as one step.
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+s');
  await expect.poll(() => groups(sample.id)).toBe(1);
  // And it is there after a reload, on slice 11.
  await page.reload();
  await openScan(page, sample.id);
  await goToSlice(page, 11);
  await expect.poll(() => objectsHere(page)).toBe(1);
  await expectScanWords(page, 'the editor with a polygon');
});

test('Paint and Erase pick only a label, and W switches them off and on', async ({ page }) => {
  const sample = await newSample(api, user, project.dataset.id, { name: 'Paint' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await goToSlice(page, 11);

  // 2 (Paint), then the label: only shape labels are offered, as for Polygon.
  await page.keyboard.press('2');
  await expect(page.getByText(/Select label \(1-9\)/)).toBeVisible();
  await expect(page.getByRole('button', { name: /Contrast/ })).toHaveCount(0);
  await page.keyboard.press('3');
  await expect(page.getByText('Drawing: Spleen')).toBeVisible();
  const bar = page.getByTestId('brush-bar');
  await expect(bar).toBeVisible();
  // The bar offers only the brush size.
  await expect(bar.getByRole('combobox')).toHaveCount(1);
  await expect(bar).not.toContainText(/new object|Selected|all of yours/);

  // Pick the brush size with the mouse then Enter, as a user does; then check
  // the keys.
  await bar.getByRole('combobox').click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expectKeysWork(page, 'the brush size');

  // Two strokes make one object; one undo takes the second back only.
  const a = await viewPoint(page, 'scan-axial', -20, 0);
  const b = await viewPoint(page, 'scan-axial', 0, 0);
  await drag(page, a, b);
  await expect.poll(() => objectsHere(page)).toBe(1);
  const c = await viewPoint(page, 'scan-axial', 0, 10);
  const d = await viewPoint(page, 'scan-axial', 20, 10);
  await drag(page, c, d);
  await expect.poll(() => objectsHere(page)).toBe(1);
  await page.keyboard.press('Control+z');
  await expect.poll(() => objectsHere(page)).toBe(1);

  // W switches Paint off (back to Select), and W again switches it back on
  // with Spleen.
  await page.keyboard.press('w');
  expect(await activeTool(page)).toBe('Select (Esc)');
  await expect(bar).toBeHidden();
  await page.keyboard.press('w');
  expect(await activeTool(page)).toBe('Paint (any view) (2)');
  await expect(page.getByText('Drawing: Spleen')).toBeVisible();

  // Erasing Liver leaves the spleen as it is.
  await page.keyboard.press('4');
  await page.keyboard.press('2');
  await expect(page.getByText('Drawing: Liver')).toBeVisible();
  await drag(
    page,
    await viewPoint(page, 'scan-axial', -30, 0),
    await viewPoint(page, 'scan-axial', 10, 0),
  );
  await expect.poll(() => objectsHere(page)).toBe(1);
  // Erasing Spleen with the biggest brush over the stroke takes it away.
  await page.keyboard.press('4');
  await page.keyboard.press('3');
  await expect(page.getByText('Drawing: Spleen')).toBeVisible();
  await bar.getByRole('combobox').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  for (const dy of [-10, 0, 10]) {
    await drag(
      page,
      await viewPoint(page, 'scan-axial', -40, dy),
      await viewPoint(page, 'scan-axial', 30, dy),
    );
  }
  await expect.poll(() => objectsHere(page)).toBe(0);
  // W with Erase too.
  await page.keyboard.press('w');
  expect(await activeTool(page)).toBe('Select (Esc)');
  await page.keyboard.press('w');
  expect(await activeTool(page)).toBe('Erase (any view) (4)');
  await expectScanWords(page, 'the editor with Erase');
});

test('Paint on a side view outlines every axial slice it crosses, as one object', async ({
  page,
}) => {
  const sample = await newSample(api, user, project.dataset.id, { name: 'Side paint' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await page.keyboard.press('2');
  await page.keyboard.press('1');
  await expect(page.getByText('Drawing: Kidney')).toBeVisible();
  await drag(
    page,
    await viewPoint(page, 'scan-coronal', 0, -30),
    await viewPoint(page, 'scan-coronal', 0, 30),
  );
  await page.keyboard.press('Control+s');
  await expect
    .poll(async () => (await savedShapes(api, user, sample.id)).length)
    .toBeGreaterThan(2);
  const shapes = await savedShapes(api, user, sample.id);
  expect(new Set(shapes.map((s) => s.frame_number)).size).toBeGreaterThan(2);
  expect(new Set(shapes.map((s) => s.group_id)).size).toBe(1);
  expect(new Set(shapes.map((s) => s.label_id))).toEqual(new Set([label('Kidney').id]));
});

test('slice marks: ranges in slices, Delete across slices, and a sample from them', async ({
  page,
}) => {
  const sample = await newSample(api, user, project.dataset.id, { name: 'Marks' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await page.getByRole('button', { name: 'Slice marks', exact: true }).click();
  await expectScanWords(page, 'Slice marks mode');

  // [ at slice 5, then the label's key (1) at slice 9: one mark over
  // slices 5 to 9.
  await goToSlice(page, 5);
  await page.keyboard.press('[');
  await expect(page.getByText('Range start: slice 5', { exact: true })).toBeVisible();
  // The strip over the scan names the same slice, counted from 1.
  await expect(page.getByText(/^Slice range start: slice 5(?!\d)/)).toBeVisible();
  for (let i = 0; i < 4; i++) await page.keyboard.press('e');
  await page.keyboard.press('1');
  await expect(page.getByText('Tagged 5 slices (5–9)')).toBeVisible();
  await goToSlice(page, 20);
  await page.keyboard.press('[');
  for (let i = 0; i < 4; i++) await page.keyboard.press('e');
  await page.keyboard.press('1');
  await expect(page.getByText('Tagged 5 slices (20–24)')).toBeVisible();

  // The Delete across slices panel takes slice numbers. From is the slice on
  // screen.
  await goToSlice(page, 5);
  await page.getByTitle('Delete a label across a slice range').click();
  await expect(page.getByRole('heading', { name: 'Delete across slices' })).toBeVisible();
  await page
    .getByRole('combobox')
    .filter({ hasText: 'Contrast' })
    .selectOption(label('Contrast').id);
  // Its To box (the window's Centre and Width are number boxes too).
  await page.getByRole('spinbutton', { name: /^To/ }).fill('9');
  const go = page.getByRole('button', { name: /\(slices 5–9\)/ });
  await expect(go).toHaveText(/Delete 1 annotation \(slices 5–9\)/);
  await go.click();
  await expect(page.getByText(/Deleted 1 .*Contrast.* annotation \(slices 5–9\)/)).toBeVisible();
  await page.keyboard.press('Control+z');
  await expectScanWords(page, 'Delete across slices');
  await page.getByRole('button', { name: 'Close' }).first().click();

  // A sample of the two ranges. Save first, otherwise the unsaved-work prompt
  // keeps the user on the page, as on a video.
  await page.keyboard.press('Control+s');
  await expect(page.getByText('Unsaved')).toHaveCount(0);
  await page.getByTitle('Sample from slice marks').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Sample from slice marks' })).toBeVisible();
  await expect(dialog).toContainText('2 slice ranges, 10 slices');
  await expect(dialog).toContainText(
    'A new sample of this scan, with only these slice ranges and the annotations in them.',
  );
  await expectScanWords(page, 'the Sample from slice marks dialog');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await dialog.getByRole('link', { name: 'Open it' }).click();
  await expect(page.getByTestId('scan-axial')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('clip-counter')).toHaveText(/Range 1 of 2/);
  await expectScanWords(page, 'a sample of slice ranges');
});

test('Text mode writes on slices', async ({ page }) => {
  const sample = await newSample(api, user, project.dataset.id, { name: 'Text' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await goToSlice(page, 12);
  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await expect(page.getByText('Slice 12', { exact: true })).toBeVisible();
  const box = page.getByPlaceholder(/Write anything about this slice/);
  await expect(box).toBeVisible();
  await box.click();
  await box.fill('Small cyst');
  await page.keyboard.press('Tab');
  await expect.poll(() => slice(page)).toBe(13);
  await expectScanWords(page, 'Text mode');
});

test('Text mode notes a text label on a slice and on a range of slices', async ({ page }) => {
  const headers = auth(user);
  const created = await api.post('/api/labels', {
    headers,
    data: {
      workspace_id: project.workspace.id,
      name: 'Cyst',
      color: '#0ea5e9',
      label_type: 'text',
    },
  });
  expect(created.ok(), `label -> ${created.status()} ${await created.text()}`).toBeTruthy();
  const cyst = (await created.json()) as { id: string };
  const sample = await newSample(api, user, project.dataset.id, { name: 'Text label' });
  try {
    await applyAuth(page, user);
    await openScan(page, sample.id);
    await goToSlice(page, 12);
    await page.getByRole('button', { name: 'Text', exact: true }).click();
    const bar = page.getByRole('region', { name: 'Text' });
    const box = bar.getByRole('textbox');
    await expect(box).toBeEditable();
    // Free text is 1 and the text label 2.
    await page.keyboard.press('2');
    await expect(box).toHaveAttribute('placeholder', 'Cyst: details (optional)');
    expect(await slice(page)).toBe(12);
    await page.keyboard.press('Tab');
    await expect.poll(() => slice(page)).toBe(13);
    await expect(box).toBeEditable();
    await page.keyboard.press('[');
    await page.keyboard.press('Tab');
    await expect.poll(() => slice(page)).toBe(14);
    await expect(box).toBeEditable();
    await page.keyboard.press(']');
    await expect(bar.getByTestId('text-asks-label')).toContainText(
      "Slices 13 to 14: press a label's number",
    );
    await expectScanWords(page, 'Text mode with a range');
    await page.keyboard.press('2');
    await expect(box).toBeFocused();
    await expect(box).toHaveAttribute('placeholder', 'Cyst: details (optional)');
    await page.keyboard.type('Small');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Control+s');
    await expect(page.getByText('Unsaved')).toHaveCount(0);
    // Saved from 0: slice 12 is frame 11.
    await expect
      .poll(async () => {
        const rows = (await (
          await api.get(`/api/annotations?sample_id=${sample.id}`, { headers })
        ).json()) as {
          frame_number: number;
          geometry: { text?: string; frame_end?: number };
        }[];
        return rows
          .map((a) => [a.frame_number, a.geometry.frame_end ?? null, a.geometry.text ?? null])
          .sort((a, b) => Number(a[0]) - Number(b[0]));
      })
      .toEqual([
        [11, null, null],
        [12, 13, 'Small'],
      ]);
  } finally {
    // A label in use cannot be deleted: its annotations go first, so the
    // label numbers of the next tests stay as they were.
    const rows = (await (
      await api.get(`/api/annotations?sample_id=${sample.id}`, { headers })
    ).json()) as { id: string }[];
    for (const a of rows) await api.delete(`/api/annotations/${a.id}`, { headers });
    const gone = await api.delete(`/api/labels/${cyst.id}`, { headers });
    expect(gone.ok(), `delete label -> ${gone.status()} ${await gone.text()}`).toBeTruthy();
  }
});

test('measurements: a length with Shift and drag, an ellipse, Escape turns the tool off', async ({
  page,
}) => {
  const sample = await newSample(api, user, project.dataset.id, { name: 'Measure' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await goToSlice(page, 11);
  await page.keyboard.down('Shift');
  await drag(
    page,
    await viewPoint(page, 'scan-axial', -40, 0),
    await viewPoint(page, 'scan-axial', 40, 0),
  );
  await page.keyboard.up('Shift');
  await expect(page.getByTestId('scan-measures')).toContainText(/mm/);
  await page.getByRole('button', { name: 'Ellipse' }).click();
  await drag(
    page,
    await viewPoint(page, 'scan-axial', -20, -20),
    await viewPoint(page, 'scan-axial', 20, 20),
  );
  await expect(page.getByTestId('scan-measures')).toContainText(/HU/);
  await expectKeysWork(page, 'the Ellipse tool');
  // Escape turns the Ellipse off, as it leaves the other tools, and the
  // measurements stay until removed from the list.
  const ellipse = page.getByRole('button', { name: 'Ellipse' });
  await expect(ellipse).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(ellipse).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('scan-measures')).toContainText(/mm/);
  await expect(page.getByTestId('scan-measures')).toContainText(/HU/);
  await expectKeysWork(page, 'Escape');
  const remove = page.getByRole('button', { name: 'Remove this measurement' });
  await remove.first().click();
  await remove.first().click();
  await expect(page.getByTestId('scan-measures')).not.toContainText(/mm|HU/);
  await expectKeysWork(page, 'removing the measurements');
});

/** One file of a zip, read from the zip's central directory. */
function zipEntry(zip: Buffer, name: string): Buffer {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let p = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    const nameLength = zip.readUInt16LE(p + 28);
    const entry = zip.toString('utf8', p + 46, p + 46 + nameLength);
    if (entry === name) {
      const local = zip.readUInt32LE(p + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + zip.readUInt32LE(p + 20));
      return zip.readUInt16LE(p + 10) === 8 ? inflateRawSync(data) : data;
    }
    p += 46 + nameLength + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  throw new Error(`${name} is not in the zip`);
}

test('the value under the mouse, and measurements saved with the work and in the 3D mask', async ({
  page,
}) => {
  const sample = await newSample(api, user, project.dataset.id, { name: 'Measure saved' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await goToSlice(page, 11);

  // The voxel under the mouse, at the bottom left of the view it is on.
  const axial = await viewPoint(page, 'scan-axial');
  await page.mouse.move(axial.x, axial.y);
  await expect(page.getByTestId('scan-axial-value')).toHaveText(/^x \d+, y \d+: -?\d+ HU$/);
  const coronal = await viewPoint(page, 'scan-coronal');
  await page.mouse.move(coronal.x, coronal.y);
  await expect(page.getByTestId('scan-coronal-value')).toHaveText(/^x \d+, slice \d+: -?\d+ HU$/);
  await expect(page.getByTestId('scan-axial-value')).toHaveCount(0);
  // In the side panel the value is under the picture, not on it.
  const picture = (await page.getByTestId('scan-coronal').boundingBox())!;
  const value = (await page.getByTestId('scan-coronal-value').boundingBox())!;
  expect(value.y).toBeGreaterThanOrEqual(picture.y + picture.height);

  await page.mouse.move(axial.x, axial.y);
  await page.keyboard.down('Shift');
  await drag(page, { x: axial.x - 40, y: axial.y }, { x: axial.x + 40, y: axial.y });
  await page.keyboard.up('Shift');
  await page.getByRole('button', { name: 'Ellipse' }).click();
  await drag(page, { x: axial.x - 20, y: axial.y - 20 }, { x: axial.x + 20, y: axial.y + 20 });
  await page.keyboard.press('Escape');
  const list = page.getByTestId('scan-measures');
  await expect(list).toContainText(/mm/);
  await expect(list).toContainText(/HU/);
  const shown = await list.getByRole('listitem').allInnerTexts();

  const saved = page.waitForResponse(
    (r) => r.url().includes('/api/scan-measures/') && r.request().method() === 'PUT',
  );
  await page.getByRole('button', { name: 'Save' }).click();
  expect((await saved).ok()).toBeTruthy();
  await expectKeysWork(page, 'Save');

  await page.reload();
  await expect(page.getByTestId('scan-coronal')).toBeVisible({ timeout: 30_000 });
  await expect(list.getByRole('listitem')).toHaveText(shown);

  // The 3D mask's zip lists each label's volume and the measurements.
  const zip = await api.get(`/api/exports/sample/${sample.id}/nifti`, { headers: auth(user) });
  expect(zip.ok(), `nifti -> ${zip.status()} ${await zip.text()}`).toBeTruthy();
  const body = await zip.body();
  const labels = JSON.parse(zipEntry(body, 'labels.json').toString()) as {
    values: { label: string; volume_ml: number; slices: number }[];
  };
  expect(labels.values.find((v) => v.label === 'Liver')).toMatchObject({
    volume_ml: 0,
    slices: 0,
  });
  const file = JSON.parse(zipEntry(body, 'measurements.json').toString()) as {
    measurements: { kind: string; slice: number; by: string; length_mm?: number; unit?: string }[];
  };
  const me = (await (await api.get('/api/auth/me', { headers: auth(user) })).json()) as {
    full_name: string;
  };
  expect(file.measurements.map((m) => [m.kind, m.slice, m.by])).toEqual([
    ['length', 11, me.full_name],
    ['ellipse', 11, me.full_name],
  ]);
  expect(file.measurements[0]!.length_mm).toBeGreaterThan(0);
  expect(file.measurements[1]!.unit).toBe('HU');
});

test('the sample details say slices, from 1, with no time or rate', async ({ page }) => {
  const sample = await newSample(api, user, project.dataset.id, {
    name: 'Details',
    sample_type: 'frame_range',
    start_frame: 4,
    end_frame: 13,
  });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await page.getByTitle('Sample details and status').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Slice range');
  await expect(dialog).toContainText(/5 –\s*14/);
  await expect(dialog).toContainText('Slices');
  await expect(dialog).not.toContainText(/FPS|Duration/);
  await expectScanWords(page, 'the sample details');
  await page.keyboard.press('Escape');
  // The editor shows slices 5 to 14 only.
  await page.keyboard.press('Home');
  await expect.poll(() => slice(page)).toBe(5);
  await page.keyboard.press('End');
  await expect.poll(() => slice(page)).toBe(14);
});

test('every panel and menu of the CT editor speaks of slices', async ({ page }) => {
  const sample = await newSample(api, user, project.dataset.id, { name: 'Panels' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  // A shape, so the panels that list objects have one.
  await goToSlice(page, 11);
  await page.keyboard.press('1');
  await page.keyboard.press('2');
  for (const [dx, dy] of [
    [-30, -20],
    [20, -20],
    [0, 25],
  ]) {
    const p = await viewPoint(page, 'scan-axial', dx, dy);
    await page.mouse.click(p.x, p.y);
  }
  await page.keyboard.press('w');
  await page.keyboard.press('Control+s');

  // The toolbar's panels, each opened then closed by its button.
  for (const title of ['Track', 'Detect', 'TotalSegmentator']) {
    await page.getByTitle(title, { exact: true }).click();
    await expectScanWords(page, `the ${title} panel`);
    await page.getByTitle(title, { exact: true }).click();
  }
  // The header's dialogs and menus.
  for (const [title, close] of [
    ['Sample details and status', 'Escape'],
    ['View ontology (label descriptions)', 'Escape'],
    ['Keyboard shortcuts (F1)', 'Escape'],
    ['Download or upload annotations (COCO)', 'Escape'],
  ] as const) {
    await page.getByTitle(title).click();
    await expectScanWords(page, title);
    await page.keyboard.press(close);
  }
  // The side bar's tabs.
  for (const tab of ['Labels', 'Issues', 'Objects']) {
    await page.getByRole('button', { name: tab, exact: true }).click();
    await expectScanWords(page, `the ${tab} tab`);
  }
  await page.getByTitle('Filter which labels appear on timeline').click();
  await expectScanWords(page, 'the timeline filter');
  await page.keyboard.press('Escape');
  // The modes.
  for (const mode of ['Slice marks', 'Text', 'Shapes']) {
    await page.getByRole('button', { name: mode, exact: true }).click();
    await expectScanWords(page, `${mode} mode`);
  }
  await expectKeysWork(page, 'all the panels');
});

async function drawLiver(page: import('@playwright/test').Page) {
  await page.keyboard.press('1');
  await page.keyboard.press('2');
  for (const [dx, dy] of [
    [-40, -30],
    [10, -35],
    [30, 5],
    [-10, 30],
  ]) {
    const p = await viewPoint(page, 'scan-axial', dx, dy);
    await page.mouse.click(p.x, p.y);
  }
  await page.keyboard.press('w');
  await page.keyboard.press('Control+s');
}

test('TotalSegmentator shows its percent in the run strip, as Track and Detect', async ({
  page,
}) => {
  test.skip(!(await serviceUp(api, user, 'totalseg')), 'TotalSegmentator is not running here');
  test.setTimeout(300_000);
  const sample = await newSample(api, user, project.dataset.id, { name: 'TotalSegmentator' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await page.getByRole('button', { name: 'TotalSegmentator', exact: true }).click();
  // Each label is matched to the structures its name refers to.
  const find = page.getByRole('button', { name: /^Find \d+ structures?$/ });
  await expect(find).toBeVisible({ timeout: 30_000 });
  await expectScanWords(page, 'the TotalSegmentator panel');
  await find.click();
  const strip = page.getByText(/Your TotalSegmentator \d+%/);
  await expect(strip).toBeVisible({ timeout: 120_000 });
  // With Paint selected, the progress strip appears in Paint's bar, as it
  // does in Polygon's.
  if (await strip.isVisible()) {
    await page.keyboard.press('2');
    await page.keyboard.press('1');
    const bar = page.getByTestId('brush-bar');
    if (await strip.isVisible()) await expect(bar).toContainText(/Your TotalSegmentator|Waiting/);
    await page.keyboard.press('Escape');
  }
  await expect(page.getByText(/Added [\d,]+ outlines? in \d+ s\./)).toBeVisible({
    timeout: 240_000,
  });
  await expect(strip).toBeHidden();
  await expectScanWords(page, 'TotalSegmentator done');
});

test('AI Segment outlines on a CT slice, confirmed with W', async ({ page }) => {
  test.skip(!(await serviceUp(api, user, 'sam2')), 'SAM2 is not running here');
  test.setTimeout(180_000);
  const sample = await newSample(api, user, project.dataset.id, { name: 'AI Segment' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await goToSlice(page, 11);
  await page.keyboard.press('3');
  await page.keyboard.press('2');
  await expect(page.getByText('AI Segment (SAM2)').first()).toBeVisible();
  const p = await viewPoint(page, 'scan-axial', -15, 0);
  const answer = page.waitForResponse(
    (r) => r.url().includes('/api/ai/segment/point') && r.request().method() === 'POST',
    { timeout: 120_000 },
  );
  await page.mouse.click(p.x, p.y);
  expect((await answer).status()).toBe(200);
  // The outline is on screen once the hint strip no longer says it is working.
  await expect(page.getByText(/Starting AI…|Segmenting…/)).toBeHidden();
  await page.keyboard.press('w');
  await expect.poll(() => objectsHere(page), { timeout: 30_000 }).toBe(1);
  await expectScanWords(page, 'AI Segment');
});

test('Track follows a shape from slice to slice, in slices', async ({ page }) => {
  test.skip(!(await serviceUp(api, user, 'sam2')), 'SAM2 is not running here');
  test.setTimeout(600_000);
  const sample = await newSample(api, user, project.dataset.id, { name: 'Track' });
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await goToSlice(page, 11);
  await drawLiver(page);
  await expect.poll(async () => (await savedShapes(api, user, sample.id)).length).toBe(1);
  await page.getByRole('button', { name: 'Track', exact: true }).click();
  await expectScanWords(page, 'the Track panel');
  const go = page.getByRole('button', { name: /^Track from slice 11 to 40$/ });
  await expect(go).toBeVisible({ timeout: 30_000 });
  await go.click();
  await expect(page.getByText(/Your tracking \d+%|Waiting/).first()).toBeVisible({
    timeout: 60_000,
  });
  // Shape tools, including Paint and Erase, are unavailable while tracking
  // runs.
  await page.keyboard.press('2');
  expect(await activeTool(page)).not.toBe('Paint (any view) (2)');
  await page.keyboard.press('Escape');
  // A finished run says so and closes the Track panel.
  await expect(page.getByText('Tracking done.')).toBeVisible({ timeout: 540_000 });
  await expect(page.getByRole('heading', { name: 'Track', exact: true })).toHaveCount(0);
  const tracked = (await (
    await api.get(`/api/tracking/samples/${sample.id}/frames`, { headers: auth(user) })
  ).json()) as { frames: Record<string, number[][]> };
  const later = Object.values(tracked.frames)
    .flat()
    .map(([first, last]): [number, number] => [first!, last!])
    .find(([, last]) => last > 10);
  expect(later, `tracked frames ${JSON.stringify(tracked.frames)}`).toBeTruthy();
  // On a slice after the one drawn, the tracked shape shows (slices from 1).
  await goToSlice(page, Math.min(later![1], 10 + 4) + 1);
  await expect.poll(() => objectsHere(page), { timeout: 30_000 }).toBeGreaterThan(0);
  await expectScanWords(page, 'after tracking');
});

test('review, final set, statistics and exports of a CT sample', async ({ page }) => {
  // An annotator draws; the owner reviews (one person cannot do both).
  const annotator = await registerAnnotator(api, project.org.slug, user);
  const sample = await newSample(api, user, project.dataset.id, { name: 'Review' });
  const headers = auth(user);
  const put = async (url: string, data: unknown, as: SeededUser = user) => {
    const r = await api.put(url, { headers: auth(as), data });
    expect(r.ok(), `${url} -> ${r.status()} ${await r.text()}`).toBeTruthy();
  };
  await put(`/api/samples/${sample.id}/assignments`, {
    annotator_ids: [annotator.id],
    reviewer_ids: [user.id],
  });
  const r = await api.post('/api/annotations', {
    headers: auth(annotator),
    data: {
      sample_id: sample.id,
      label_id: label('Liver').id,
      frame_number: 10,
      annotation_type: 'polygon',
      geometry: {
        points: [
          [100, 100],
          [300, 100],
          [300, 300],
        ],
      },
    },
  });
  expect(r.ok(), `annotation -> ${r.status()} ${await r.text()}`).toBeTruthy();
  // Two slice marks with two unmarked slices between them.
  for (const [from, to] of [
    [3, 5],
    [8, 9],
  ] as const) {
    const tag = await api.post('/api/annotations', {
      headers: auth(annotator),
      data: {
        sample_id: sample.id,
        label_id: label('Contrast').id,
        frame_number: from,
        annotation_type: 'tag',
        geometry: { points: [], frame_start: from, frame_end: to },
      },
    });
    expect(tag.ok(), `slice mark -> ${tag.status()} ${await tag.text()}`).toBeTruthy();
  }
  await put(`/api/samples/${sample.id}/status`, { status: 'in_progress' }, annotator);
  await put(`/api/samples/${sample.id}/status`, { status: 'completed' }, annotator);
  await put(`/api/samples/${sample.id}/status`, { status: 'review' });
  const built = await api.post(`/api/samples/${sample.id}/final/build`, { headers, data: {} });
  expect(built.ok(), `build -> ${built.status()} ${await built.text()}`).toBeTruthy();

  // The COCO file names slices from 1; the NIfTI mask comes as a zip.
  const coco = (await (
    await api.get(`/api/exports/sample/${sample.id}/coco?content=all`, { headers })
  ).json()) as CocoFile;
  expect(coco.info.media).toBe('ct');
  const names = coco.images.map((i) => i.file_name);
  expect(
    names.some((n) => /_slice_011\.jpg$/.test(n)),
    names.join(),
  ).toBeTruthy();
  expect(
    names.some((n) => /_slice_004\.jpg$/.test(n)),
    names.join(),
  ).toBeTruthy();
  const nifti = await api.get(`/api/exports/sample/${sample.id}/nifti`, { headers });
  expect(nifti.ok(), `nifti -> ${nifti.status()} ${await nifti.text()}`).toBeTruthy();
  expect(nifti.headers()['content-type']).toMatch(/zip/);

  // The editor in review, with the final set.
  await applyAuth(page, user);
  await openScan(page, sample.id);
  await expectScanWords(page, 'the editor in review');
  const download = page.waitForEvent('download');
  await page.getByTitle('Download or upload annotations (COCO)').click();
  await page.getByRole('button', { name: /Download the final set only/ }).click();
  expect((await download).suggestedFilename()).not.toMatch(/video|frame/i);

  // Statistics: the CT workspace's breakdown in slices.
  await page.goto(`/org/${project.org.slug}/stats`);
  const main = page.getByRole('main');
  await main.getByRole('tab', { name: 'Current state' }).click();
  await main.getByText('E2E CT', { exact: true }).last().click();
  await main.getByText('E2E Abdomen', { exact: true }).last().click();
  await expect(page.getByRole('columnheader', { name: 'Slices' })).toBeVisible();
  const breakdown = page
    .getByRole('table')
    .filter({ has: page.getByRole('columnheader', { name: 'Slices' }) });
  await expect(breakdown.getByRole('row').filter({ hasText: 'CT Annotator' })).toContainText(
    'Whole scan',
  );
  await expectScanWords(page, 'the statistics page');
  await main.getByRole('tab', { name: 'Overview' }).click();
  await expect(main.getByRole('tab', { name: 'Overview' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expectScanWords(page, 'the statistics Overview');

  // Insights: the shape and the two slice marks, which stay two since the
  // slices between them are slices without contrast.
  await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/insights`);
  const insights = page.getByRole('tablist', { name: 'Insights' });
  await expectScanWords(page, 'the Insights statistics');
  await insights.getByRole('tab', { name: /Shape/ }).click();
  await expect(main.getByText('No shapes yet.')).toHaveCount(0);
  await expectScanWords(page, 'the Insights shapes');
  await insights.getByRole('tab', { name: /Slice mark/ }).click();
  // The row of this sample (the workspace's other samples have marks too).
  const row = page
    .getByTestId('insights-timeline')
    .locator(':scope > div')
    .filter({ has: page.getByTitle(/ · Review · /) });
  await expect(row.getByRole('button', { name: /^Contrast, slice/ })).toHaveCount(2);
  await expect(row.getByRole('button', { name: 'Contrast, slice 4 to slice 6' })).toBeVisible();
  await expect(row.getByRole('button', { name: 'Contrast, slice 9 to slice 10' })).toBeVisible();
  await expectScanWords(page, 'the Insights slice marks');

  // The workspace's other pages.
  await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/labels`);
  await expect(page.getByRole('heading', { name: /Labels/ }).first()).toBeVisible();
  await expectScanWords(page, 'the Labels page');
  await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/models/shapes/models`);
  await expect(page.getByRole('heading', { name: 'Models' })).toBeVisible();
  await expectScanWords(page, 'the Models page');
  await page.getByRole('tab', { name: /Slice mark/ }).click();
  await expect(page.getByText('Models that mark slice marks along a scan.')).toBeVisible();
  // The annotator's My Assignments: the sample as a whole scan. With few
  // samples every group starts open, so the sample shows without a click.
  await applyAuth(page, annotator);
  await page.goto('/assignments');
  const list = page.getByRole('main');
  await expect(
    list.getByRole('button', { name: new RegExp(`^E2E CT ${project.org.slug.slice(7)}`) }),
  ).toHaveAttribute('aria-expanded', 'true');
  await expect(list.getByRole('button', { name: /E2E CT.*CT scans/ })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await expect(list.getByTestId('workspace-kind').first()).toHaveText(/CT scans/);
  await expect(list.getByRole('button', { name: /E2E Abdomen/ }).first()).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await expect(list.getByText('Whole scan').first()).toBeVisible();
  await expectScanWords(page, 'My Assignments');
});

test('a COCO file from one CT sample loads into another on the same slices', async ({ page }) => {
  const from = await newSample(api, user, project.dataset.id, { name: 'COCO from' });
  const r = await api.post('/api/annotations', {
    headers: auth(user),
    data: {
      sample_id: from.id,
      label_id: label('Spleen').id,
      frame_number: 10,
      annotation_type: 'polygon',
      geometry: {
        points: [
          [400, 200],
          [500, 200],
          [450, 300],
        ],
      },
    },
  });
  expect(r.ok(), `annotation -> ${r.status()} ${await r.text()}`).toBeTruthy();
  const coco = (await (
    await api.get(`/api/exports/sample/${from.id}/coco?content=all`, { headers: auth(user) })
  ).json()) as CocoFile;
  expect(coco.images.map((im) => im.file_name)).toEqual(['COCO from_slice_011.jpg']);

  const to = await newSample(api, user, project.dataset.id, { name: 'COCO to' });
  await applyAuth(page, user);
  await openScan(page, to.id);
  await page.getByTestId('coco-upload-input').setInputFiles({
    name: 'from.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(coco)),
  });
  await expect(page.getByText(/Loaded 1 annotation/)).toBeVisible();
  await expectScanWords(page, 'after loading a COCO file');
  await goToSlice(page, 11);
  await expect.poll(() => objectsHere(page)).toBe(1);
  await goToSlice(page, 10);
  await expect.poll(() => objectsHere(page)).toBe(0);
  await page.keyboard.press('Control+s');
  await expect
    .poll(async () => (await savedShapes(api, user, to.id)).map((a) => a.frame_number))
    .toEqual([10]);
});

test('ranges on the timeline: a click sets To, From is the slice on screen, Escape leaves; menus open on top', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const sample = await newSample(api, user, project.dataset.id, { name: 'Timeline' });
  const labelId = (name: string) => project.labels.find((l) => l.name === name)!.id;
  const square = [
    [20, 20],
    [400, 20],
    [400, 400],
    [20, 400],
  ];
  const everywhere = [
    [0, 0],
    [5000, 0],
    [5000, 5000],
    [0, 5000],
  ];
  // A drawn Liver on slice 5, a Spleen made by Propagate on slice 10, and a
  // Kidney over the whole of slice 20.
  for (const [name, frame, source, points] of [
    ['Liver', 4, 'manual', square],
    ['Spleen', 9, 'propagated', square],
    ['Kidney', 19, 'manual', everywhere],
  ] as const) {
    const r = await api.post('/api/annotations', {
      headers: auth(user),
      data: {
        sample_id: sample.id,
        label_id: labelId(name),
        frame_number: frame,
        annotation_type: 'polygon',
        geometry: { points },
        source,
      },
    });
    expect(r.ok(), `create ${name} -> ${r.status()}`).toBeTruthy();
  }
  await applyAuth(page, user);
  await openScan(page, sample.id);

  const timeline = page.getByTestId('frame-timeline');
  const box = (await timeline.boundingBox())!;
  const gutter = await page.evaluate(() =>
    Math.round((100 * parseFloat(getComputedStyle(document.documentElement).fontSize)) / 16),
  );
  const cell = (box.width - gutter) / TINY_CT_SLICES;
  /** The middle of slice s (from 1), and the left edge of its cell, where the
   *  From line (the playhead) is drawn when s is on screen. */
  const at = (s: number) => box.x + gutter + (s - 0.5) * cell;
  const lineOf = (s: number) => box.x + gutter + (s - 1) * cell;
  const y = box.y + 8;

  // Without a range, a click goes to the slice.
  await page.mouse.click(at(20), y);
  await expect.poll(() => slice(page)).toBe(20);

  // Delete across slices: From is the slice on screen, a click sets To, and
  // dragging the From line goes to another slice.
  await page.getByTitle('Delete a label across a slice range').click();
  const from = page.getByLabel('From', { exact: true });
  const to = page.getByRole('spinbutton', { name: /^To/ });
  await expect(from).toHaveValue('20');
  await expect(to).toHaveValue('20');
  await page.mouse.click(at(30), y);
  await expect(to).toHaveValue('30');
  expect(await slice(page)).toBe(20);
  await page.mouse.move(lineOf(20), y);
  await expect(timeline).toHaveClass(/cursor-ew-resize/);
  await drag(page, { x: lineOf(20), y }, { x: lineOf(25), y });
  await expect.poll(() => slice(page)).toBe(25);
  await expect(from).toHaveValue('25');
  await expect(to).toHaveValue('30');
  await page.keyboard.press('e');
  await expect(from).toHaveValue('26');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Delete across slices' })).toHaveCount(0);

  // Propagate from slice 5: a click sets how far; moving to a slice where the
  // object has no shape stops it from starting; Escape leaves the setup.
  await goToSlice(page, 5);
  const middle = await viewPoint(page, 'scan-axial');
  await page.mouse.click(middle.x, middle.y);
  await page.getByRole('button', { name: /Propagate this object/ }).click();
  const forward = page.getByRole('spinbutton', { name: /Propagate forward/ });
  await expect(forward).toBeVisible();
  await page.mouse.click(at(15), y);
  await expect(forward).toHaveValue('10');
  expect(await slice(page)).toBe(5);
  await page.keyboard.press('e');
  await expect(page.getByText('This object has no shape on this slice.')).toBeVisible();
  await expect(forward).toHaveValue('9');
  await page.keyboard.press('q');
  await expect(page.getByText('This object has no shape on this slice.')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(forward).toHaveCount(0);
  await expectKeysWork(page, 'leaving Propagate with Escape');

  // Track starts on the slice on screen, from the shape Propagate made there.
  // A click sets To, and Escape closes the panel.
  await goToSlice(page, 10);
  const trackPanel = page.getByRole('button', { name: 'Track', exact: true });
  await trackPanel.click();
  await expect(page.getByLabel('From slice')).toHaveValue('10');
  await expect(page.getByLabel('How often')).toHaveCount(0);
  await expect(page.getByText(/goes forward only/)).toHaveCount(0);
  const go = page.getByRole('button', { name: /^Track from slice/ });
  await expect(go).toHaveText('Track from slice 10 to 40');
  await page.mouse.click(at(30), y);
  await expect(page.getByLabel('To slice')).toHaveValue('30');
  await expect(go).toHaveText('Track from slice 10 to 30');
  await page.keyboard.press('Escape');
  await expect(go).toHaveCount(0);
  await trackPanel.click();
  await page.mouse.click(at(30), y);
  await expect(go).toHaveText('Track from slice 10 to 30');
  await expectScanWords(page, 'the Track panel');
  await go.click();
  let runId = '';
  await expect
    .poll(async () => {
      const { runs } = (await (
        await api.get(`/api/tracking/samples/${sample.id}`, { headers: auth(user) })
      ).json()) as { runs: { id: string; start_frame: number; end_frame: number }[] };
      runId = runs[0]?.id ?? '';
      return runs.map((r) => [r.start_frame, r.end_frame]);
    })
    .toEqual([[9, 29]]);
  // The Spleen on slice 10 is now the user's own shape, a start of the run.
  const spleen = (await savedShapes(api, user, sample.id)).find(
    (a) => a.label_id === labelId('Spleen'),
  ) as unknown as { source: string; track_id: string | null };
  expect(spleen.source).toBe('manual');
  expect(spleen.track_id).toBeNull();
  await api.post(`/api/tracking/runs/${runId}/stop`, { headers: auth(user) });
  await expect
    .poll(
      async () => {
        const { runs } = (await (
          await api.get(`/api/tracking/samples/${sample.id}`, { headers: auth(user) })
        ).json()) as { runs: { status: string }[] };
        return runs[0]?.status;
      },
      { timeout: 60_000 },
    )
    .toMatch(/stopped|done|failed/);
  await trackPanel.click();

  // In the 2 × 2 layout, a right-click menu near the bottom of the axial view
  // shows over the sagittal view below it.
  await page.getByRole('button', { name: '2 × 2' }).click();
  await goToSlice(page, 20);
  const axial = (await page.getByTestId('scan-axial').boundingBox())!;
  await page.mouse.click(axial.x + axial.width / 2, axial.y + axial.height - 30, {
    button: 'right',
  });
  const last = page.getByRole('button', { name: 'Add text' });
  await expect(last).toBeVisible();
  const b = (await last.boundingBox())!;
  expect(b.y + b.height).toBeGreaterThan(axial.y + axial.height);
  const shown = await page.evaluate(
    ([x, yy]) => document.elementFromPoint(x!, yy!)?.textContent?.trim(),
    [b.x + b.width / 2, b.y + b.height / 2],
  );
  expect(shown).toBe('Add text');
  await page.keyboard.press('Escape');
  await expect(last).toHaveCount(0);
});

test('right-click deletes a TotalSegmentator structure on this slice, from it to the end, or on every slice', async ({
  page,
}) => {
  const sample = await newSample(api, user, project.dataset.id, { name: 'Structure' });
  // Kidney 1 as TotalSegmentator writes it: one group over slices 5 to 15
  // (frames 4 to 14), two pieces on slice 10. A Liver in another group, on
  // slice 3, stays.
  const shapes: [string, number, number][] = [];
  for (let f = 4; f <= 14; f++) shapes.push(['Kidney', f, 7]);
  shapes.push(['Kidney', 9, 7], ['Liver', 2, 8]);
  for (const [name, frame, group] of shapes) {
    const r = await api.post('/api/annotations', {
      headers: auth(user),
      data: {
        sample_id: sample.id,
        label_id: label(name).id,
        frame_number: frame,
        annotation_type: 'polygon',
        geometry: {
          points: [
            [0, 0],
            [5000, 0],
            [5000, 5000],
            [0, 5000],
          ],
        },
        source: 'segmented',
        group_id: group,
        instance_id: 1,
        attributes: { structure: name.toLowerCase() },
      },
    });
    expect(r.ok(), `create ${name} ${frame} -> ${r.status()}`).toBeTruthy();
  }
  await applyAuth(page, user);
  await openScan(page, sample.id);
  const kidneyOn = async () =>
    (await savedShapes(api, user, sample.id))
      .filter((s) => s.label_id === label('Kidney').id)
      .map((s) => s.frame_number + 1)
      .sort((a, b) => a - b);
  const menuOn = async (s: number) => {
    await goToSlice(page, s);
    await page.keyboard.press('Escape');
    const at = await viewPoint(page, 'scan-axial');
    await page.mouse.click(at.x, at.y, { button: 'right' });
    const group = page.getByRole('group', { name: 'Kidney 1' });
    await expect(group).toContainText('Kidney 1, every part:');
    return group;
  };
  const save = async () => {
    await page.keyboard.press('Control+s');
    await expect(page.getByText('Unsaved')).toHaveCount(0);
  };

  // On this slice: both pieces on slice 10 go, the Liver stays.
  await (await menuOn(10)).getByRole('button', { name: 'Delete on this slice' }).click();
  await expect.poll(() => objectsHere(page)).toBe(0);
  await save();
  await expect.poll(kidneyOn).toEqual([5, 6, 7, 8, 9, 11, 12, 13, 14, 15]);

  // From slice 12 to the end, after a question.
  await (
    await menuOn(12)
  )
    .getByRole('button', { name: 'Delete from this slice to the end' })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Delete Kidney 1 from slice 12 to the end?');
  await dialog.getByRole('button', { name: /^Delete/ }).click();
  await save();
  await expect.poll(kidneyOn).toEqual([5, 6, 7, 8, 9, 11]);

  // One undo step brings them back.
  await page.keyboard.press('Control+z');
  await save();
  await expect.poll(kidneyOn).toEqual([5, 6, 7, 8, 9, 11, 12, 13, 14, 15]);

  // On every slice.
  await (await menuOn(6)).getByRole('button', { name: 'Delete on every slice' }).click();
  await expect(dialog).toContainText('Delete Kidney 1 from every slice?');
  await dialog.getByRole('button', { name: /^Delete/ }).click();
  await save();
  await expect.poll(kidneyOn).toEqual([]);
  expect(
    (await savedShapes(api, user, sample.id)).filter((s) => s.label_id === label('Liver').id),
  ).toHaveLength(1);
  await expectKeysWork(page, 'the structure deletes');
});
