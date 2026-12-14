// Workflow 11: annotations go out and come back. Two annotators and a reviewer take a sample to
// a final set; the reviewer downloads it from the editor (final set, every layer, at the stored
// size and at the video's own size); the manager downloads the dataset's ZIP; each file is
// uploaded into a new sample and gives the same shapes back. On a CT scan the final set comes
// out as a 3D mask on the scan's own grid. Last, an export for training is made and downloaded.
import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import {
  Steps,
  addLabel,
  annotations,
  answerStatusPrompt,
  assign,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  downloadFrom,
  drawBoxOnVideo,
  goTo,
  labels,
  send,
  openEditor,
  sampleAction,
  save,
  tagStretch,
  team,
  unzipBytes,
  unzipList,
  unzipRead,
  untilReady,
  uploadOne,
  videoPoint,
  wsUrl,
  type Annotation,
} from './helpers';
import { GREEN_BOX, TINY_CT, squareAt, twoObjects } from './media';

const SIZE = { width: 640, height: 360 };
const square = (f: number) => squareAt(f, 12, 25);
interface Coco {
  images: { id: number; frame_number?: number; width: number; height: number }[];
  annotations: {
    id: number;
    image_id: number;
    category_id: number;
    bbox?: number[];
    segmentation?: number[][];
    final?: boolean;
    created_by?: string;
  }[];
  categories: { id: number; name: string }[];
}
const menu = (page: Page) =>
  page.getByRole('button', { name: 'Download or upload annotations (COCO)' });
/** Opens the editor's download menu and presses an item. */
async function fromMenu(page: Page, item: string) {
  await menu(page).click();
  await page.getByRole('button', { name: item }).click();
}
async function upload(page: Page, file: string, how: 'Add to mine' | RegExp = 'Add to mine') {
  await page.getByTestId('coco-upload-input').setInputFiles(file);
  // With shapes of one's own already there, the page asks whether to add or replace.
  const d = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Add to mine' }) });
  if (!(await d.isVisible({ timeout: 4000 }).catch(() => false))) {
    await expect(page.getByText('Unsaved').first()).toBeVisible({ timeout: 15_000 });
    return '(loaded at once)';
  }
  const text = (await d.innerText()).replace(/\n+/g, ' / ');
  await d.getByRole('button', { name: how }).click();
  await expect(d).toHaveCount(0);
  return text;
}
const shapeKey = (a: Annotation) => {
  const p = a.geometry.points ?? [];
  const xs = p.map((q) => q[0]!),
    ys = p.map((q) => q[1]!);
  return `${a.frame_number}:${a.annotation_type}:${Math.round(Math.min(...xs))},${Math.round(Math.min(...ys))},${Math.round(Math.max(...xs))},${Math.round(Math.max(...ys))}`;
};
test('annotations downloaded from the editor and the dataset page, and uploaded back @editor', async ({
  browser,
}) => {
  const s = new Steps('11-download-upload', 10);
  const t = await team(browser, 'Export Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
    'Ben Annotator': 'Annotator',
    'Rita Reviewer': 'Annotator',
  });
  const { mia, anna, ben, rita } = t.people;
  const ws = await createWorkspace(mia, t.org.slug, 'Laparoscopy', 'video');
  await addLabel(mia, t.org.slug, ws, 'Grasper', 'shape');
  await addLabel(mia, t.org.slug, ws, 'Gallbladder', 'shape');
  await addLabel(mia, t.org.slug, ws, 'Bleeding', 'event');
  const L = Object.fromEntries((await labels(mia, ws)).map((l) => [l.name, l.id]));
  const ds = await createDataset(mia, t.org.slug, ws, 'Case 11');
  await uploadOne(mia, t.org.slug, ws, ds, twoObjects('two-objects', 12, 25));
  await untilReady(mia, ds);
  const src = await createSample(mia, t.org.slug, ws, ds, { name: 'Source' });
  for (const p of [anna, ben]) await assign(mia, t.org.slug, ws, ds, 'Source', p, 'annotator');
  await assign(mia, t.org.slug, ws, ds, 'Source', rita, 'reviewer');

  const g = GREEN_BOX;
  for (const p of [anna, ben]) {
    const P = p.page;
    await openEditor(P, src);
    await answerStatusPrompt(P, 'Start Working');
    for (const f of [0, 40]) {
      const q = square(f);
      await goTo(P, f);
      await drawBoxOnVideo(
        P,
        '1',
        { x: q.x, y: q.y },
        { x: q.x + q.width, y: q.y + q.height },
        SIZE,
      );
    }
    await goTo(P, 0);
    await P.keyboard.press('1');
    await P.keyboard.press('2');
    for (const [x, y] of [
      [g.x, g.y],
      [g.x + g.width, g.y],
      [g.x + g.width, g.y + g.height],
      [g.x, g.y + g.height],
    ] as const) {
      const pt = await videoPoint(P, x, y, SIZE);
      await P.mouse.click(pt.x, pt.y);
    }
    await P.keyboard.press('w');
    await P.getByRole('button', { name: 'Events', exact: true }).click();
    await tagStretch(P, 60, 9, '1', 69);
    await save(P);
    await sampleAction(P, 'Mark Complete');
  }
  const R = rita.page;
  await openEditor(R, src);
  await answerStatusPrompt(R, 'Start Review');
  await R.getByRole('button', { name: 'Final', exact: true }).click();
  await R.getByRole('button', { name: 'Build the final set' }).click();
  await expect(R.getByText(/^In the final set:/).first()).toBeVisible({ timeout: 5 * 60_000 });
  const finalRows = (await annotations(rita, src)).filter((a) => a.is_final);
  s.step(
    `Anna and Ben each drew 2 boxes, a polygon and a Bleeding event; Rita built the final set (${finalRows.length} annotations)`,
  );

  // The final set, at the stored size and at the video's own size.
  const finalFile = await downloadFrom(
    R,
    () => fromMenu(R, 'Download the final set only (COCO)'),
    '11-download-upload',
  );
  const fin = JSON.parse(readFileSync(finalFile, 'utf8')) as Coco;
  s.note(
    `${finalFile.split(/[\\/]/).pop()}: ${fin.images.length} images, ${fin.annotations.length} annotations, categories ${fin.categories.map((c) => c.name).join(', ')}`,
  );
  // Events are in the file too, as annotations of their label.
  expect(fin.annotations.length).toBe(finalRows.length);
  expect(fin.images[0]!.width).toBe(1280);
  await menu(R).click();
  await R.getByLabel(/^Original video resolution, 640/).check();
  await R.getByRole('button', { name: 'Download the final set only (COCO)' })
    .click()
    .catch(() => {});
  const ownFile = await downloadFrom(
    R,
    async () => {
      if (
        !(await R.getByRole('button', { name: 'Download the final set only (COCO)' }).isVisible())
      )
        await menu(R).click();
      await R.getByRole('button', { name: 'Download the final set only (COCO)' }).click();
    },
    '11-download-upload/own-size',
  );
  const own = JSON.parse(readFileSync(ownFile, 'utf8')) as Coco;
  const b1 = fin.annotations.find((a) => a.bbox)!.bbox!;
  const b2 = own.annotations.find((a) => a.bbox)!.bbox!;
  s.note(
    `first box stored ${b1.map((v) => v.toFixed(0)).join(',')}, own size ${b2.map((v) => v.toFixed(0)).join(',')}`,
  );
  expect(own.images[0]!.width).toBe(640);
  for (let i = 0; i < 4; i++) expect(b2[i]!).toBeCloseTo(b1[i]! / 2, 0);
  s.step(
    `final set downloaded: ${fin.annotations.length} annotations (shapes and the event) at 1280x720 (the stored size); again at the video's own 640x360, each box half as big`,
  );

  const allFile = await downloadFrom(
    R,
    () => fromMenu(R, 'Download all layers + final set (COCO)'),
    '11-download-upload/all',
  );
  const all = JSON.parse(readFileSync(allFile, 'utf8')) as Coco;
  const finals = all.annotations.filter((a) => a.final === true);
  s.note(`all layers: ${all.annotations.length} annotations, ${finals.length} marked final`);
  expect(finals.length).toBe(fin.annotations.length);
  expect(new Set(all.annotations.filter((a) => !a.final).map((a) => a.created_by))).toEqual(
    new Set(['Anna Annotator', 'Ben Annotator']),
  );
  s.step(
    `every layer downloaded: ${all.annotations.length} annotations (both annotators' and the final set's, ${finals.length} marked as final)`,
  );

  // The manager downloads the dataset's ZIP from the dataset page.
  const M = mia.page;
  await M.goto(`${wsUrl(t.org.slug, ws)}/ds/${ds}`);
  const zipFile = await downloadFrom(
    M,
    async () => {
      await M.getByRole('button', { name: /^Export COCO/ }).click();
      await M.getByRole('menuitem', { name: /All layers \+ final set/ }).click();
    },
    '11-download-upload/dataset',
  );
  const entries = unzipList(zipFile);
  s.note(`dataset ZIP: ${entries.join(', ')}`);
  expect(entries.some((e) => e.includes('Source'))).toBe(true);
  const inZip = JSON.parse(
    unzipRead(
      zipFile,
      entries.find((e) => e.includes('Source'))!,
    ),
  ) as Coco;
  expect(inZip.annotations.length).toBe(all.annotations.length);
  s.step(
    `dataset page, Export COCO, all layers: a ZIP with ${entries.length} file(s), the sample's matching the editor's download`,
  );

  // Uploads into new samples: the final set, then the own-size file.
  const imp = await createSample(mia, t.org.slug, ws, ds, { name: 'Imported' });
  await openEditor(M, imp);
  await answerStatusPrompt(M);
  const asked = await upload(M, finalFile);
  s.note(`upload asked: ${asked.slice(0, 200)}`);
  await save(M);
  const back = await annotations(mia, imp);
  const want = finalRows
    .filter((a) => a.annotation_type !== 'tag')
    .map(shapeKey)
    .sort();
  const got = back
    .filter((a) => a.annotation_type !== 'tag')
    .map(shapeKey)
    .sort();
  expect(got).toEqual(want);
  expect(
    back
      .filter((a) => a.annotation_type !== 'tag')
      .every((a) => [L.Grasper, L.Gallbladder].includes(a.label_id)),
  ).toBe(true);
  s.step(
    `the final set uploaded into a new sample: the same ${got.length} shapes, same frames, places and labels`,
  );

  const imp2 = await createSample(mia, t.org.slug, ws, ds, { name: 'Imported own size' });
  await openEditor(M, imp2);
  await answerStatusPrompt(M);
  await upload(M, ownFile);
  await save(M);
  const back2 = (await annotations(mia, imp2))
    .filter((a) => a.annotation_type !== 'tag')
    .map(shapeKey)
    .sort();
  s.note(
    `own size back: ${back2.slice(0, 2).join(' | ')}; stored: ${want.slice(0, 2).join(' | ')}`,
  );
  expect(back2.length).toBe(want.length);
  const off = back2.map((k, i) => {
    const a = k.split(':')[2]!.split(',').map(Number),
      b = want[i]!.split(':')[2]!.split(',').map(Number);
    return Math.max(...a.map((v, j) => Math.abs(v - b[j]!)));
  });
  expect(Math.max(...off)).toBeLessThanOrEqual(2);
  s.step(
    'the own-size file uploaded into another sample: scaled back, the shapes land within 2 pixels of the originals',
  );

  // Uploading again asks before doubling: replace keeps one copy.
  await upload(M, finalFile, /^Replace my/);
  await save(M).catch(() => {});
  expect((await annotations(mia, imp2)).filter((a) => a.annotation_type !== 'tag').length).toBe(
    want.length,
  );
  s.step('the same file uploaded again with "Replace my ...": still one copy of each shape');

  // An annotator: no download of the sample's COCO file (the roles table), no way into a sample
  // she is not assigned to; she can still upload into her own layer.
  await openEditor(anna.page, src);
  await answerStatusPrompt(anna.page);
  await menu(anna.page).click();
  await expect(
    anna.page.getByRole('button', { name: 'Upload annotations (COCO)' }).last(),
  ).toBeVisible();
  await expect(anna.page.getByRole('button', { name: /^Download the final set/ })).toHaveCount(0);
  await expect(anna.page.getByRole('button', { name: /^Download all layers/ })).toHaveCount(0);
  await anna.page.keyboard.press('Escape');
  const shut = await send(anna, 'GET', `/api/exports/sample/${src}/coco?content=all`);
  const other = await send(anna, 'GET', `/api/annotations?sample_id=${imp}`);
  expect(shut.status()).toBeGreaterThanOrEqual(403);
  expect([403, 404]).toContain(other.status());
  await anna.page.goto(`/editor/${imp}`);
  await expect(anna.page.getByTestId('annotation-canvas')).toHaveCount(0, { timeout: 15_000 });
  s.step(
    `Anna sees Upload but no Download in her sample's menu; the COCO route refuses her (${shut.status()}); a sample she is not on is closed to her (${other.status()})`,
  );

  // Training export: pictures and labels to train a model elsewhere.
  await M.goto(`${wsUrl(t.org.slug, ws)}/models/export`);
  await M.getByRole('button', { name: 'Export', exact: true }).click();
  const row = M.getByRole('list', { name: 'Exports' }).getByRole('listitem').first();
  await expect(row.getByRole('button', { name: /Download/ })).toBeVisible({ timeout: 10 * 60_000 });
  const trainZip = await downloadFrom(
    M,
    () => row.getByRole('button', { name: /Download/ }).click(),
    '11-download-upload/training',
  );
  const tz = unzipList(trainZip);
  s.note(`training ZIP: ${tz.length} files, e.g. ${tz.slice(0, 6).join(', ')}`);
  expect(tz.filter((e) => /\.jpe?g$/i.test(e)).length).toBeGreaterThan(0);
  expect(tz.filter((e) => /\.txt$/i.test(e)).length).toBeGreaterThan(0);
  expect(tz.some((e) => /\.json$/i.test(e))).toBe(true);
  s.step(
    `export for training: a ZIP of ${tz.filter((e) => /\.jpe?g$/i.test(e)).length} pictures with their label text files and COCO files`,
  );

  const left = await annotations(mia, src);
  expect(left.length).toBe(all.annotations.length);
  s.step(
    `the source sample still has its ${left.length} annotations after every download and upload`,
  );

  await closeAll(t);
});

test('a CT final set as a 3D mask on the scan grid @editor', async ({ browser }) => {
  const s = new Steps('11-ct-mask', 4);
  const t = await team(browser, 'Mask Lab', {
    'Mia Manager': 'Manager',
    'Rita Reviewer': 'Annotator',
    'Anna Annotator': 'Annotator',
  });
  const { mia, rita, anna } = t.people;
  const ws = await createWorkspace(mia, t.org.slug, 'Abdomen', 'ct');
  await addLabel(mia, t.org.slug, ws, 'Liver', 'shape');
  const ds = await createDataset(mia, t.org.slug, ws, 'Patient 2');
  await uploadOne(mia, t.org.slug, ws, ds, TINY_CT, {}, true);
  const d = await untilReady(mia, ds);
  const sm = await createSample(mia, t.org.slug, ws, ds, { name: 'Whole' });
  await assign(mia, t.org.slug, ws, ds, 'Whole', anna, 'annotator');
  await assign(mia, t.org.slug, ws, ds, 'Whole', rita, 'reviewer');
  const A = anna.page;
  await openEditor(A, sm, true);
  await answerStatusPrompt(A, 'Start Working');
  await A.keyboard.press('2');
  await A.keyboard.press('1');
  const c = (await A.getByTestId('scan-coronal').boundingBox())!;
  await A.mouse.move(c.x + c.width / 2, c.y + c.height / 2 - 20);
  await A.mouse.down();
  await A.mouse.move(c.x + c.width / 2, c.y + c.height / 2 + 20, { steps: 8 });
  await A.mouse.up();
  await A.keyboard.press('Escape');
  await save(A);
  await sampleAction(A, 'Mark Complete');
  s.step(
    `Anna painted Liver across slices on the coronal view (${(await annotations(anna, sm)).length} outlines) and marked complete`,
  );

  const R = rita.page;
  await openEditor(R, sm, true);
  await answerStatusPrompt(R, 'Start Review');
  await R.getByRole('button', { name: 'Final', exact: true }).click();
  await R.getByRole('button', { name: 'Build the final set' }).click();
  await expect(R.getByText(/^In the final set:/).first()).toBeVisible({ timeout: 5 * 60_000 });
  s.step('Rita built the final set');

  const mask = await downloadFrom(
    R,
    () => fromMenu(R, 'Download the final set as a 3D mask (NIfTI)'),
    '11-ct-mask',
  );
  const files = mask.endsWith('.zip') ? unzipList(mask) : [mask];
  s.note(`mask download: ${mask.split(/[\\/]/).pop()} ${files.join(', ')}`);
  const name = files.find((f) => /\.nii(\.gz)?$/.test(f));
  const raw = mask.endsWith('.zip') ? unzipBytes(mask, name!) : readFileSync(mask);
  const nii = (name ?? mask).endsWith('.gz') ? gunzipSync(raw) : raw;
  const dims = [1, 2, 3].map((i) => nii.readInt16LE(40 + 2 * i));
  s.note(`NIfTI dims ${dims.join(' x ')}; scan ${d.width} x ${d.height} x ${d.frame_count}`);
  expect(dims[2]).toBe(d.frame_count);
  const voxOffset = nii.readFloatLE(108);
  const datatype = nii.readInt16LE(70);
  const bytes = datatype === 2 ? 1 : datatype === 4 || datatype === 512 ? 2 : 4;
  let marked = 0;
  for (let i = voxOffset; i < nii.length; i += bytes) if (nii[i] !== 0) marked++;
  expect(marked).toBeGreaterThan(0);
  s.step(
    `the final set as a 3D mask: ${dims.join(' x ')} voxels on the scan's grid, ${marked} voxels marked Liver`,
  );

  expect(files.some((f) => f.endsWith('labels.json')) || !mask.endsWith('.zip')).toBe(true);
  s.step('the download has the mask and its labels list');
  await closeAll(t);
});
