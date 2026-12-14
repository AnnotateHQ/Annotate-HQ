// Workflow 12: models. A manager trains the smallest SAM2 (Small) and the smallest YOLOX (Tiny),
// 2 epochs each, on a video and on a CT scan, from shapes an annotator made with AI Segment and
// Track. Accuracy does not matter here: the point is that each step works. The models are then
// chosen per label, swapped for built-in ones, downloaded, uploaded back and deleted, and the
// editor uses whichever model is chosen.
import { test, expect, type Page } from '@playwright/test';
import {
  Steps,
  addLabel,
  aiSegment,
  annotations,
  answerStatusPrompt,
  api,
  assign,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  downloadFrom,
  goTo,
  labels,
  openEditor,
  save,
  team,
  toasts,
  tracking,
  unzipList,
  unzipRead,
  untilReady,
  uploadOne,
  videoPoint,
  wsUrl,
  EPOCHS,
  detectorChoice,
  detectors,
  sam2Choice,
  sam2Models,
  train,
  type Person,
} from './helpers';
import { GREEN_BOX, TINY_CT, squareAt, twoObjects } from './media';

const SIZE = { width: 640, height: 360 };
const centre = (b: { x: number; y: number; width: number; height: number }) => ({
  x: b.x + b.width / 2,
  y: b.y + b.height / 2,
});
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Under In use, presses Change for one row and picks a model; answers "Use anyway" if asked. */
async function choose(P: Page, slug: string, ws: string, what: string, option: string) {
  await P.goto(`${wsUrl(slug, ws)}/models/shapes/in-use`);
  await P.getByRole('button', { name: `Change the ${what}` }).click();
  // The window closes at the click; the choice is stored once the save has answered.
  const saved = P.waitForResponse(
    (r) => /\/api\/ai\/(finetune|detector)\/choice/.test(r.url()) && r.request().method() === 'PUT',
    { timeout: 30_000 },
  );
  const d = P.getByRole('dialog').last();
  await d
    .getByRole('button', { name: new RegExp(`^${esc(option)}`) })
    .first()
    .click();
  const anyway = P.getByRole('button', { name: 'Use anyway' });
  let asked = '';
  if (await anyway.isVisible({ timeout: 3000 }).catch(() => false)) {
    asked = (await P.getByRole('dialog').last().innerText()).replace(/\n+/g, ' / ');
    await anyway.click();
  }
  expect((await saved).status()).toBe(200);
  await expect(P.getByRole('dialog')).toHaveCount(0, { timeout: 15_000 });
  return asked;
}

/** AI Segment with a label key; returns what the request asked the server to use. */
async function segmentWith(page: Page, key: string, pt: { x: number; y: number }) {
  const req = page.waitForRequest(
    (r) => r.url().includes('/api/ai/segment/point') && r.method() === 'POST',
    { timeout: 240_000 },
  );
  await aiSegment(page, key, pt);
  const body = (await req).postDataJSON() as { finetune_model_id?: string; base_model?: string };
  return { model: body.finetune_model_id ?? null, base: body.base_model ?? null };
}

/** Runs Detect in the editor over a stretch, with a low confidence; returns the finished run. */
async function detect(by: Person, sample: string, from: number, to: number) {
  const P = by.page;
  await P.keyboard.press('Escape');
  await P.getByRole('button', { name: 'Detect', exact: true }).first().click();
  await expect(P.getByText('Detector for each label')).toBeVisible({ timeout: 30_000 });
  await P.getByRole('spinbutton', { name: /^From/ }).fill(String(from));
  await P.getByRole('spinbutton', { name: /^To/ }).fill(String(to));
  await P.getByRole('spinbutton', { name: /^Confidence/ }).fill('0.05');
  await P.getByRole('button', { name: /^Detect on/ }).click();
  let run: {
    status: string;
    boxes: number;
    frames_total: number;
    error: string | null;
    model_name: string;
  } | null = null;
  await expect
    .poll(
      async () => {
        run = await api(by, 'GET', `/api/detection/samples/${sample}`);
        return run?.status;
      },
      { timeout: 15 * 60_000, intervals: [2000] },
    )
    .toMatch(/^(done|error|stopped|failed)$/);
  return run!;
}

async function deleteSam2(by: Person, slug: string, ws: string, name: string) {
  const P = by.page;
  await P.goto(`${wsUrl(slug, ws)}/models/shapes/models`);
  const row = P.getByRole('region', { name: 'SAM2 models' })
    .locator('div', { has: P.getByRole('button', { name: `Download ${name}` }) })
    .last();
  await row.getByRole('button', { name: 'Delete model' }).click();
  const d = P.getByRole('dialog').last();
  await expect(d).toContainText(`Delete "${name}"?`);
  await d.getByLabel('Your password').fill(by.password);
  await d.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(d).toBeHidden({ timeout: 30_000 });
}

test('SAM2 Small and YOLOX Tiny trained for 2 epochs on a video, then swapped, downloaded, uploaded and deleted @editor', async ({
  browser,
}) => {
  const s = new Steps('12-models-video', 12);
  const t = await team(browser, 'Model Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  const slug = t.org.slug;
  const ws = await createWorkspace(mia, slug, 'Laparoscopy', 'video');
  await addLabel(mia, slug, ws, 'Grasper', 'shape');
  await addLabel(mia, slug, ws, 'Gallbladder', 'shape');
  const L = Object.fromEntries((await labels(mia, ws)).map((l) => [l.name, l.id]));
  const ds = await createDataset(mia, slug, ws, 'Case 12');
  await uploadOne(mia, slug, ws, ds, twoObjects('two-objects', 12, 25));
  await untilReady(mia, ds);
  const sample = await createSample(mia, slug, ws, ds, { name: 'Whole case' });
  await assign(mia, slug, ws, ds, 'Whole case', anna, 'annotator');

  // Anna outlines both objects with AI Segment on frame 0, then Track carries them through.
  const A = anna.page;
  await openEditor(A, sample);
  await answerStatusPrompt(A, 'Start Working');
  const plain = await segmentWith(
    A,
    '1',
    await videoPoint(A, centre(squareAt(0, 12, 25)).x, centre(squareAt(0, 12, 25)).y, SIZE),
  );
  await segmentWith(A, '2', await videoPoint(A, centre(GREEN_BOX).x, centre(GREEN_BOX).y, SIZE));
  await save(A);
  await goTo(A, 0);
  await A.getByRole('button', { name: 'Track', exact: true }).first().click();
  await A.getByRole('button', { name: /^Track from/ }).click();
  await expect
    .poll(
      async () =>
        (await tracking(anna, sample)).runs.find((r) => r.created_by_id === anna.id)?.status,
      { timeout: 15 * 60_000, intervals: [3000] },
    )
    .toBe('done');
  // When the page sees the run end, the shape tools come back and the Track panel closes;
  // Track opens it again.
  await expect(A.getByRole('button', { name: 'Rectangle (2)' })).toBeEnabled({ timeout: 60_000 });
  const trackButton = A.getByRole('button', { name: 'Track', exact: true }).first();
  if ((await trackButton.getAttribute('aria-pressed')) !== 'true') await trackButton.click();
  await expect(trackButton).toHaveAttribute('aria-pressed', 'true');
  const adds = A.getByRole('button', { name: /^Add .* to my annotations$/ });
  await expect(adds.first()).toBeVisible({ timeout: 30_000 });
  const names = await adds.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') ?? ''));
  s.note(
    `tracked: ${JSON.stringify((await tracking(anna, sample)).objects)}; buttons ${names.join(' | ')}`,
  );
  for (const n of names) {
    const one = A.getByRole('button', { name: n, exact: true });
    const id = L[/^Add (.+) \d+ to my annotations$/.exec(n)![1]!]!;
    await expect(one).toBeEnabled({ timeout: 60_000 });
    await one.click();
    await expect
      .poll(async () => (await annotations(anna, sample)).filter((a) => a.label_id === id).length, {
        timeout: 60_000,
        message: `${n}: ${await toasts(A)}`,
      })
      .toBeGreaterThan(250);
  }
  await expect
    .poll(
      async () =>
        (await annotations(anna, sample)).filter((a) => a.label_id === L.Gallbladder).length,
      { timeout: 60_000 },
    )
    .toBeGreaterThan(250);
  const rows = await annotations(anna, sample);
  const per = (id: string) => rows.filter((a) => a.label_id === id).length;
  s.step(
    `Anna outlined the square (Grasper) and the box (Gallbladder) with AI Segment on plain SAM2 (${plain.base ?? 'workspace size'}), tracked them: ${per(L.Grasper!)} and ${per(L.Gallbladder!)} frames`,
  );

  // Training the smallest SAM2.
  const sam = await train(mia, slug, ws, 'sam2', {
    label: 'Grasper',
    name: 'Grasper small',
    oneIn: 10,
  });
  s.note(`form: ${sam.plan.slice(0, 600)}`);
  s.note(`SAM2: ${sam.message} (${sam.seconds} s)`);
  expect(sam.epochs).toBe(EPOCHS);
  const tuned = (await sam2Models(mia, ws)).find((m) => m.name === 'Grasper small')!;
  expect(tuned.model_size).toBe('small');
  s.step(
    `SAM2 Small trained on Grasper, one frame in 10, ${sam.epochs} epochs in ${sam.seconds} s: "${sam.message}"`,
  );

  // Training the smallest YOLOX, both labels.
  const yolo = await train(mia, slug, ws, 'yolo', {
    labels: ['Grasper', 'Gallbladder'],
    name: 'Both tiny',
    oneIn: 10,
  });
  s.note(`form: ${yolo.plan.slice(0, 600)}`);
  const det = (await detectors(mia, ws)).find((m) => m.name === 'Both tiny')!;
  s.note(`detector: ${JSON.stringify(det).slice(0, 400)}`);
  expect(det.model_size).toBe('tiny');
  expect(det.classes.map((c) => c.label_name)).toEqual(['Grasper', 'Gallbladder']);
  expect(det.epochs_run ?? yolo.epochs).toBe(EPOCHS);
  s.step(
    `YOLOX Tiny trained on Grasper and Gallbladder, ${det.epochs_run ?? yolo.epochs} epochs in ${yolo.seconds} s`,
  );

  // The trained SAM2 for Grasper; the editor uses it.
  const asked = await choose(mia.page, slug, ws, 'AI Segment model for Grasper', 'Grasper small');
  s.note(`asked first: ${asked || '(no question)'}`);
  expect((await sam2Choice(mia, ws)).labels[L.Grasper!]).toBe(tuned.model_id);
  await openEditor(A, sample);
  // The badge shows while AI Segment is the tool in hand.
  await A.keyboard.press('Escape');
  await A.keyboard.press('3');
  await A.getByRole('button', { name: 'Labels', exact: true }).click();
  await expect(A.getByText('tuned', { exact: true })).toHaveCount(1, { timeout: 30_000 });
  const badge = await A.getByText('tuned', { exact: true }).getAttribute('title');
  s.note(`badge: ${badge}`);
  await A.getByRole('button', { name: 'Objects', exact: true }).click();
  const withTuned = await segmentWith(A, '1', await videoPoint(A, 200, 200, SIZE));
  expect(withTuned.model).toBe(tuned.model_id);
  const gall = await segmentWith(
    A,
    '2',
    await videoPoint(A, centre(GREEN_BOX).x, centre(GREEN_BOX).y, SIZE),
  );
  expect(gall.model).toBeNull();
  await save(A);
  s.step(
    `Grasper set to the trained model under In use${asked ? ' (asked first, as it was not shown to beat base)' : ''}: Grasper shows "tuned", AI Segment on Grasper uses it, Gallbladder stays on plain SAM2`,
  );

  // Swaps: every label to the built-in SAM2 Small, Grasper back to the same as every label.
  await choose(mia.page, slug, ws, 'AI Segment model for all labels', 'SAM2 Small');
  await choose(mia.page, slug, ws, 'AI Segment model for Grasper', 'Same as all labels');
  const c2 = await sam2Choice(mia, ws);
  s.note(`choice after the swap: ${JSON.stringify(c2)}`);
  expect(L.Grasper! in c2.labels).toBe(false);
  await openEditor(A, sample);
  const afterSwap = await segmentWith(A, '1', await videoPoint(A, 200, 200, SIZE));
  expect(afterSwap.model).toBeNull();
  expect(afterSwap.base).toBe('small');
  await save(A);
  s.step(
    'swapped: every label to the built-in SAM2 Small, Grasper back to "Same as all labels"; AI Segment on Grasper now asks for SAM2 Small',
  );

  // The detector for both labels; Detect in the editor.
  await choose(mia.page, slug, ws, 'detector for Grasper', 'Both tiny');
  await choose(mia.page, slug, ws, 'detector for Gallbladder', 'Both tiny');
  const dc = await detectorChoice(mia, ws);
  expect(dc.labels[L.Grasper!]).toBe(det.model_id);
  await openEditor(A, sample);
  const before = (await annotations(anna, sample)).length;
  const run = await detect(anna, sample, 0, 49);
  s.note(`Detect run: ${JSON.stringify(run).slice(0, 400)}`);
  expect(run.status, run.error ?? '').toBe('done');
  const found = (await annotations(anna, sample)).filter((a) => a.source === 'detected');
  expect(found.length).toBe(run.boxes);
  expect((await annotations(anna, sample)).length).toBe(before + run.boxes);
  s.step(
    `the detector chosen for both labels; Anna ran Detect on frames 0 to 49 at confidence 0.05: done, ${run.boxes} boxes added to her layer`,
  );

  // Downloads.
  const M = mia.page;
  await M.goto(`${wsUrl(slug, ws)}/models/shapes/models`);
  const samZip = await downloadFrom(
    M,
    () => M.getByRole('button', { name: 'Download Grasper small' }).click(),
    '12-models',
  );
  const samFiles = unzipList(samZip);
  const report = JSON.parse(
    unzipRead(
      samZip,
      samFiles.find((f) => f.endsWith('training_report.json'))!,
    ),
  ) as Record<string, unknown>;
  s.note(
    `SAM2 ZIP: ${samFiles.join(', ')}; report keys ${Object.keys(report).slice(0, 20).join(', ')}`,
  );
  expect(samFiles.some((f) => f.endsWith('checkpoint.torch'))).toBe(true);
  expect(report.epochs_run).toBe(EPOCHS);
  const detZip = await downloadFrom(
    M,
    () => M.getByRole('button', { name: 'Download Both tiny' }).first().click(),
    '12-models',
  );
  const detFiles = unzipList(detZip);
  s.note(`detector ZIP: ${detFiles.join(', ')}`);
  expect(detFiles.length).toBeGreaterThanOrEqual(2);
  s.step(
    `downloaded: the SAM2 ZIP (${samFiles.length} files: checkpoint.torch, training_report.json with ${String(report.epochs_run)} epochs run) and the detector ZIP (${detFiles.length} files)`,
  );

  // Uploads: the SAM2 ZIP as a generalist used for every label; the detector with its classes matched.
  await M.goto(`${wsUrl(slug, ws)}/models/shapes/upload`);
  const up = M.getByRole('region', { name: 'Upload a model' });
  await up.getByRole('radio', { name: 'SAM2 (outlines, for AI Segment)' }).check();
  await up.locator('input[type=file]').setInputFiles(samZip);
  await up.getByLabel('Category').selectOption({ label: 'Generalist (any label)' });
  await up.getByRole('checkbox', { name: 'Use it for all labels in AI Segment' }).check();
  await up.getByLabel('Description (optional)').fill('Uploaded back from its own download');
  await up.getByRole('button', { name: 'Upload', exact: true }).click();
  await expect
    .poll(async () => (await sam2Models(mia, ws)).filter((m) => m.uploaded).length, {
      timeout: 5 * 60_000,
    })
    .toBe(1);
  const upSam = (await sam2Models(mia, ws)).find((m) => m.uploaded)!;
  s.note(`uploaded SAM2: ${JSON.stringify(upSam).slice(0, 300)}`);
  expect(upSam.model_size).toBe('small');
  expect((await sam2Choice(mia, ws)).all).toBe(upSam.model_id);
  await openEditor(A, sample);
  const withUp = await segmentWith(
    A,
    '2',
    await videoPoint(A, centre(GREEN_BOX).x, centre(GREEN_BOX).y, SIZE),
  );
  expect(withUp.model).toBe(upSam.model_id);
  await save(A);
  s.step(
    `the SAM2 ZIP uploaded back as a generalist for every label: found to be Small from its weights, used by AI Segment on Gallbladder`,
  );

  await M.goto(`${wsUrl(slug, ws)}/models/shapes/upload`);
  await up.getByRole('radio', { name: 'YOLOX (boxes, for Detect)' }).check();
  await up.locator('input[type=file]').setInputFiles(detZip);
  await up.getByRole('button', { name: 'Upload and read' }).click();
  await expect(M.getByText('Match the classes to labels')).toBeVisible({ timeout: 5 * 60_000 });
  const matchText = (await up.innerText()).replace(/\n+/g, ' / ');
  s.note(`match: ${matchText.slice(0, 300)}`);
  await up.getByRole('combobox', { name: /^Label for class 0/ }).selectOption({ label: 'Grasper' });
  await up
    .getByRole('combobox', { name: /^Label for class 1/ })
    .selectOption({ label: 'Gallbladder' });
  await up.getByRole('button', { name: 'Keep the detector' }).click();
  await expect.poll(async () => (await detectors(mia, ws)).length, { timeout: 60_000 }).toBe(2);
  const upDet = (await detectors(mia, ws)).find((m) => m.model_id !== det.model_id)!;
  expect(upDet.classes.map((c) => c.label_name)).toEqual(['Grasper', 'Gallbladder']);
  await choose(M, slug, ws, 'detector for Grasper', upDet.name);
  await openEditor(A, sample);
  const run2 = await detect(anna, sample, 100, 119);
  expect(run2.status, run2.error ?? '').toBe('done');
  expect(run2.model_name).toContain(upDet.name.slice(0, 10));
  s.step(
    `the detector ZIP uploaded back, its 2 classes matched to Grasper and Gallbladder; chosen for Grasper, Detect ran with it (${run2.boxes} boxes)`,
  );

  // Deleting: the trained SAM2 (password asked); the uploaded one stays in use.
  await deleteSam2(mia, slug, ws, 'Grasper small');
  expect((await sam2Models(mia, ws)).map((m) => m.model_id)).not.toContain(tuned.model_id);
  expect((await sam2Choice(mia, ws)).all).toBe(upSam.model_id);
  s.step(
    'the trained SAM2 deleted after the password; the uploaded one is still the model for every label',
  );

  // An annotator sees what is in use, nothing to change.
  await A.goto(`${wsUrl(slug, ws)}/models/shapes`);
  await expect(A.getByRole('tab', { name: /^In use/ })).toBeVisible({ timeout: 30_000 });
  await expect(A.getByRole('tab', { name: /^Train/ })).toHaveCount(0);
  await expect(A.getByRole('tab', { name: /^Upload/ })).toHaveCount(0);
  await A.getByRole('tab', { name: /^In use/ }).click();
  await expect(A.getByText(upSam.name).first()).toBeVisible();
  await expect(A.getByRole('button', { name: /^Change the/ })).toHaveCount(0);
  s.step(
    'Anna, an annotator, sees In use and Models with the uploaded model, but no Train, Upload or Change',
  );
  s.step('done');
  await closeAll(t);
});

test('SAM2 Small and YOLOX Tiny trained for 2 epochs on a CT scan, paired and used @editor', async ({
  browser,
}) => {
  const s = new Steps('12-models-ct', 5);
  const t = await team(browser, 'Scan Model Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  const slug = t.org.slug;
  const ws = await createWorkspace(mia, slug, 'Abdomen', 'ct');
  await addLabel(mia, slug, ws, 'Liver', 'shape');
  const L = Object.fromEntries((await labels(mia, ws)).map((l) => [l.name, l.id]));
  const ds = await createDataset(mia, slug, ws, 'Patient 12');
  await uploadOne(mia, slug, ws, ds, TINY_CT, {}, true);
  await untilReady(mia, ds);
  const sample = await createSample(mia, slug, ws, ds, { name: 'Whole' });
  await assign(mia, slug, ws, ds, 'Whole', anna, 'annotator');

  const A = anna.page;
  await openEditor(A, sample, true);
  await answerStatusPrompt(A, 'Start Working');
  await A.keyboard.press('2');
  await A.keyboard.press('1');
  const c = (await A.getByTestId('scan-coronal').boundingBox())!;
  for (const dx of [-12, 0, 12]) {
    await A.mouse.move(c.x + c.width / 2 + dx, c.y + c.height * 0.2);
    await A.mouse.down();
    await A.mouse.move(c.x + c.width / 2 + dx, c.y + c.height * 0.8, { steps: 20 });
    await A.mouse.up();
  }
  await A.keyboard.press('Escape');
  await save(A);
  const painted = (await annotations(anna, sample)).filter((a) => a.label_id === L.Liver);
  s.step(
    `Anna painted Liver on the coronal view: outlines on ${new Set(painted.map((a) => a.frame_number)).size} slices`,
  );

  const sam = await train(mia, slug, ws, 'sam2', { label: 'Liver', name: 'Liver small' });
  s.note(`form: ${sam.plan.slice(0, 500)}`);
  expect(sam.epochs).toBe(EPOCHS);
  const yolo = await train(mia, slug, ws, 'yolo', { labels: ['Liver'], name: 'Liver tiny' });
  s.note(`form: ${yolo.plan.slice(0, 500)}`);
  const det = (await detectors(mia, ws)).find((m) => m.name === 'Liver tiny')!;
  expect(det.model_size).toBe('tiny');
  s.step(
    `on the scan: SAM2 Small on Liver (${sam.epochs} epochs, ${sam.seconds} s, "${sam.message}") and YOLOX Tiny on Liver (${det.epochs_run ?? yolo.epochs} epochs, ${yolo.seconds} s)`,
  );

  // Pairing from the Models window makes it the label's model.
  const M = mia.page;
  await M.goto(`${wsUrl(slug, ws)}/models/shapes/models`);
  await M.getByRole('button', { name: 'Pair', exact: true }).first().click();
  const sure = M.getByRole('button', { name: 'Pair anyway' });
  let asked = '';
  if (await sure.isVisible({ timeout: 4000 }).catch(() => false)) {
    asked = (await M.getByRole('dialog').last().innerText()).replace(/\n+/g, ' / ');
    await sure.click();
  }
  await expect(M.getByText('Paired').first()).toBeVisible({ timeout: 15_000 });
  const tuned = (await sam2Models(mia, ws)).find((m) => m.name === 'Liver small')!;
  expect((await sam2Choice(mia, ws)).labels[L.Liver!]).toBe(tuned.model_id);
  s.note(`pair asked: ${asked.slice(0, 300) || '(no question)'}`);
  s.step(`the SAM2 model paired with Liver from the Models window${asked ? ' (asked first)' : ''}`);

  await openEditor(A, sample, true);
  const ax = (await A.getByTestId('scan-axial').boundingBox())!;
  const used = await segmentWith(A, '1', { x: ax.x + ax.width / 2, y: ax.y + ax.height / 2 });
  expect(used.model).toBe(tuned.model_id);
  await save(A).catch(() => {});
  s.step('AI Segment on Liver in the scan uses the paired model');

  await choose(M, slug, ws, 'detector for Liver', 'Liver tiny');
  await openEditor(A, sample, true);
  const run = await detect(anna, sample, 1, 40);
  s.note(`Detect run: ${JSON.stringify(run).slice(0, 300)}`);
  expect(run.status, run.error ?? '').toBe('done');
  s.step(`the detector chosen for Liver; Detect on slices 1 to 40: done, ${run.boxes} boxes`);
  await closeAll(t);
});
