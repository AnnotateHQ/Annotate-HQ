// Workflow 23: exports of clips. A manager tags Smoke and draws Grasper outlines on a whole video
// and on its 1 fps sample, then makes from the workspace page a sample of clips from each and a
// new dataset joining the clips of each. Every export is checked against the frames each sample
// holds: the editor's COCO file of each new sample (its clips, its kept frames, only the
// annotations in its clips), the dataset's COCO ZIP, the Insights events (each event ends with
// its clip, also in a joined video) and the export for training (pictures of the kept frames
// only).
import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import {
  Steps,
  addLabel,
  annotations,
  answerStatusPrompt,
  api,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  downloadFrom,
  frameNow,
  goTo,
  openEditor,
  samples,
  save,
  tagStretch,
  team,
  tickOnly,
  unzipList,
  unzipRead,
  untilReady,
  videoPoint,
  uploadOne,
  workspaceAction,
  wsUrl,
} from './helpers';
import { twoObjects } from './media';

const SIZE = { width: 640, height: 360 };

interface Coco {
  info: {
    sample: {
      type: string;
      clips?: number[][];
      event?: string;
      frames?: number[];
      stride?: number;
      first_frame: number;
      last_frame: number;
    };
    video?: { frame_count?: number };
    clips_from?: {
      event: string;
      videos: { id: string; name: string }[];
      parts: {
        frame_start: number;
        frame_end: number;
        video_id: string;
        video_name: string;
        video_frame_start: number;
        video_frame_end: number;
      }[];
    };
  };
  images: { id: number; frame_number: number }[];
  annotations: {
    image_id: number;
    category_id: number;
    annotation_type?: string;
    frame_start?: number;
    frame_end?: number;
  }[];
  categories: { id: number; name: string }[];
}

/** Parses a small CSV (no quoted commas or new lines in the cells used here). */
function csv(text: string) {
  const [head, ...rows] = text
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/);
  const cols = head!.split(',');
  return rows.map((r) =>
    Object.fromEntries(r.split(',').map((v, i) => [cols[i]!, v.replace(/^"|"$/g, '')])),
  );
}

/** The frames of a COCO file's images, and of its annotations by kind. */
function framesOf(c: Coco) {
  const at = new Map(c.images.map((i) => [i.id, i.frame_number]));
  const kind = (a: Coco['annotations'][number]) => a.annotation_type ?? 'shape';
  return {
    images: c.images.map((i) => i.frame_number).sort((a, b) => a - b),
    tags: c.annotations
      .filter((a) => kind(a) === 'tag')
      .map((a) => [at.get(a.image_id)!, a.frame_end ?? at.get(a.image_id)!])
      .sort((a, b) => a[0]! - b[0]!),
    shapes: c.annotations
      .filter((a) => kind(a) !== 'tag')
      .map((a) => at.get(a.image_id)!)
      .sort((a, b) => a - b),
  };
}

/** A Grasper outline (polygon tool, label key 1, four corners, W) of 100 by 100 video pixels. */
async function outline(page: Page, x: number) {
  await page.keyboard.press('Escape');
  await page.keyboard.press('1');
  await page.keyboard.press('1');
  for (const [px, py] of [
    [x, 100],
    [x + 100, 100],
    [x + 100, 200],
    [x, 200],
  ] as const) {
    const p = await videoPoint(page, px, py, SIZE);
    await page.mouse.click(p.x, p.y);
  }
  await page.keyboard.press('w');
  await page.keyboard.press('Escape');
}

const menu = (page: Page) =>
  page.getByRole('button', { name: 'Download or upload annotations (COCO)' });

/** The editor's COCO file of every layer of a sample, saved to disk. */
async function cocoFile(page: Page, sampleId: string, folder: string): Promise<string> {
  await openEditor(page, sampleId);
  await answerStatusPrompt(page);
  return downloadFrom(
    page,
    async () => {
      await menu(page).click();
      await page.getByRole('button', { name: 'Download all layers + final set (COCO)' }).click();
    },
    `23-clips-export/${folder}`,
  );
}
const cocoOf = async (page: Page, sampleId: string, folder: string) =>
  JSON.parse(readFileSync(await cocoFile(page, sampleId, folder), 'utf8')) as Coco;

test('exports of samples of clips, at every frame and at 1 fps, and of joined videos @editor', async ({
  browser,
}) => {
  const s = new Steps('23-clips-export', 10);
  const t = await team(browser, 'Clips Export Lab', { 'Mia Manager': 'Manager' });
  const mia = t.people.mia;
  const M = mia.page;
  const ws = await createWorkspace(mia, t.org.slug, 'Laparoscopy', 'video');
  await addLabel(mia, t.org.slug, ws, 'Grasper', 'shape');
  await addLabel(mia, t.org.slug, ws, 'Smoke', 'event');
  const dA = await createDataset(mia, t.org.slug, ws, 'Case A');
  await uploadOne(mia, t.org.slug, ws, dA, twoObjects('two-objects', 12, 25));
  await untilReady(mia, dA);
  const whole = await createSample(mia, t.org.slug, ws, dA, { name: 'Whole' });
  const slow = await createSample(mia, t.org.slug, ws, dA, {
    name: 'One per second',
    kind: 'reduced',
    fps: 1,
  });
  // Case B, another video with one outline: it has no picture in common with the others.
  const dB = await createDataset(mia, t.org.slug, ws, 'Case B');
  await uploadOne(mia, t.org.slug, ws, dB, twoObjects('case-b', 4, 25));
  await untilReady(mia, dB);
  const wholeB = await createSample(mia, t.org.slug, ws, dB, { name: 'Whole B' });
  await openEditor(M, wholeB);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(M, 20);
  await outline(M, 300);
  await save(M);

  // Whole: Smoke on 10 to 29 and 100 to 119, outlines on 15 and 105 (in the clips) and 50 (not).
  await openEditor(M, whole);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 10, 19, '1', 29);
  await tagStretch(M, 100, 19, '1', 119);
  await save(M);
  await M.getByRole('button', { name: 'Shapes', exact: true }).click();
  for (const [f, x] of [
    [15, 100],
    [50, 300],
    [105, 200],
  ] as const) {
    await goTo(M, f);
    await outline(M, x);
  }
  await save(M);
  // 1 fps (frames 0, 25, 50 ...): Smoke on 50, and on 150 and 175; outlines on 175 and 250.
  await openEditor(M, slow);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 50, 0, '1', 50);
  await tagStretch(M, 150, 1, '1', 175);
  await save(M);
  await M.getByRole('button', { name: 'Shapes', exact: true }).click();
  for (const [f, x] of [
    [175, 100],
    [250, 300],
  ] as const) {
    await goTo(M, f);
    await outline(M, x);
  }
  await save(M);
  s.step(
    'Case B (100 frames) with an outline on 20; Case A (300 frames): Whole with Smoke on 10 to 29 and 100 to 119 and outlines on 15, 50, 105; its 1 fps sample with Smoke on 50, 150, 175 and outlines on 175, 250',
  );

  // From the workspace page: a sample of clips from each, and a joined dataset from each.
  await M.goto(wsUrl(t.org.slug, ws));
  const d = M.getByRole('dialog');
  const made: Record<string, string> = {};
  for (const [from, name, join] of [
    ['Case A / Whole', 'Smoke clips', false],
    ['Case A / One per second', 'Slow clips', false],
    ['Case A / Whole', 'Smoke joined', true],
    ['Case A / One per second', 'Slow joined', true],
  ] as const) {
    await workspaceAction(M, 'Create clips');
    await tickOnly(d, [from]);
    if (join) await d.getByLabel('One new dataset of all the clips').check();
    await d.getByLabel('Name').fill(name);
    await d.getByRole('button', { name: 'Create', exact: true }).click();
    if (join) {
      const open = d.getByRole('link', { name: 'Open dataset' });
      await expect(open).toBeVisible();
      made[name] = (await open.getAttribute('href'))!.split('/ds/')[1]!.split(/[?#]/)[0]!;
    } else {
      await expect(d.getByText(new RegExp(`Sample ${name} created in 1 video`))).toBeVisible();
    }
    await M.keyboard.press('Escape');
    await expect(d).toHaveCount(0);
  }
  await untilReady(mia, made['Smoke joined']!);
  await untilReady(mia, made['Slow joined']!);
  const inA = Object.fromEntries((await samples(mia, dA)).map((r) => [r.name, r]));
  const smokeJoined = (await samples(mia, made['Smoke joined']!))[0]!;
  const slowJoined = (await samples(mia, made['Slow joined']!))[0]!;
  s.note(
    `Slow clips: ${inA['Slow clips']!.sample_type} ${JSON.stringify(inA['Slow clips']!.keyframes)}; Slow joined: ${slowJoined.name} ${slowJoined.sample_type} ${JSON.stringify(slowJoined.keyframes?.frames)}`,
  );
  expect(inA['Smoke clips']!.keyframes?.clips).toEqual([
    [10, 29],
    [100, 119],
  ]);
  expect(inA['Slow clips']!.keyframes?.clips).toEqual([
    [50, 74],
    [150, 199],
  ]);
  expect([slowJoined.name, slowJoined.sample_type, slowJoined.keyframes?.frames]).toEqual([
    'Full video',
    'reduced_fps',
    [0, 25, 50],
  ]);
  s.step(
    '"Smoke clips" (10 to 29, 100 to 119), "Slow clips" at 1 fps (50 to 74, 150 to 199), and the joined datasets "Smoke joined" and "Slow joined", whose sample "Full video" is at 1 fps on frames 0, 25, 50',
  );

  // The editor's COCO file of each.
  const smoke = await cocoOf(M, inA['Smoke clips']!.id, 'smoke-clips');
  const sf = framesOf(smoke);
  s.note(`Smoke clips COCO: ${JSON.stringify(smoke.info.sample)} ${JSON.stringify(sf)}`);
  expect([smoke.info.sample.type, smoke.info.sample.clips, smoke.info.sample.event]).toEqual([
    'clips',
    [
      [10, 29],
      [100, 119],
    ],
    'Smoke',
  ]);
  expect(sf.shapes).toEqual([15, 105]);
  expect(sf.tags).toEqual([
    [10, 29],
    [100, 119],
  ]);
  expect(sf.images.every((f) => (f >= 10 && f <= 29) || (f >= 100 && f <= 119))).toBe(true);
  s.step(
    '"Smoke clips" COCO: type clips, its 2 clips and event listed, the outlines on 15 and 105 (not 50) and the 2 tags',
  );

  const slowC = await cocoOf(M, inA['Slow clips']!.id, 'slow-clips');
  // In the editor its 2 clips sit side by side, a line between them, like any sample of clips.
  await expect(M.getByTestId('clip-counter')).toHaveText(/Clip 1 of 2/);
  await expect.poll(() => frameNow(M)).toBe(50);
  await M.keyboard.press('e');
  await expect.poll(() => frameNow(M)).toBe(150);
  await expect(M.getByTestId('clip-counter')).toHaveText(/Clip 2 of 2/);
  await s.shot(M, 'slow-clips-two');
  const lf = framesOf(slowC);
  s.note(`Slow clips COCO: ${JSON.stringify(slowC.info.sample)} ${JSON.stringify(lf)}`);
  const ss = slowC.info.sample;
  expect([ss.type, ss.frames, ss.stride, ss.clips, ss.event]).toEqual([
    'reduced_fps',
    [50, 150, 175],
    25,
    [
      [50, 74],
      [150, 199],
    ],
    'Smoke',
  ]);
  expect(lf.shapes).toEqual([175]);
  expect(lf.images.every((f) => [50, 150, 175].includes(f))).toBe(true);
  expect(lf.tags.map((x) => x[0])).toEqual([50, 150, 175]);
  s.step(
    '"Slow clips" opens on clip 1 of 2 and E goes 50, 150 (clip 2 of 2); its COCO: type reduced_fps, frames 50, 150, 175 (1 in 25), its clips and event listed; the outline on 175 (not 250) and the tags on its frames',
  );

  const sjc = await cocoOf(M, smokeJoined.id, 'smoke-joined');
  const sj = framesOf(sjc);
  const lj = await cocoOf(M, slowJoined.id, 'slow-joined');
  const ljf = framesOf(lj);
  s.note(
    `Smoke joined: ${JSON.stringify(sj)}; Slow joined: ${JSON.stringify(lj.info.sample)} ${JSON.stringify(ljf)}`,
  );
  // Where each clip of a joined video comes from: the video and its frames.
  const partsOf = (c: Coco) =>
    c.info.clips_from?.parts.map((p) => [
      p.frame_start,
      p.frame_end,
      p.video_id,
      p.video_name,
      p.video_frame_start,
      p.video_frame_end,
    ]);
  s.note(
    `clips_from: Smoke joined ${JSON.stringify(partsOf(sjc))}; Slow joined ${JSON.stringify(partsOf(lj))}`,
  );
  for (const c of [sjc, lj]) {
    expect(c.info.clips_from?.event).toBe('Smoke');
    expect(c.info.clips_from?.videos).toEqual([{ id: dA, name: 'Case A' }]);
  }
  expect(partsOf(sjc)).toEqual([
    [0, 19, dA, 'Case A', 10, 29],
    [20, 39, dA, 'Case A', 100, 119],
  ]);
  expect(partsOf(lj)).toEqual([
    [0, 24, dA, 'Case A', 50, 74],
    [25, 74, dA, 'Case A', 150, 199],
  ]);
  expect(smoke.info.clips_from).toBeUndefined();
  expect(sj.shapes).toEqual([5, 25]);
  expect(sj.tags).toEqual([
    [0, 19],
    [20, 39],
  ]);
  expect([lj.info.sample.type, lj.info.sample.frames]).toEqual(['reduced_fps', [0, 25, 50]]);
  expect(ljf.shapes).toEqual([50]);
  expect(ljf.tags.map((x) => x[0])).toEqual([0, 25, 50]);
  s.step(
    'the joined videos\' COCO files: "Smoke joined" has the outlines on 5 and 25 and the tags 0 to 19, 20 to 39; "Slow joined" is at 1 fps on 0, 25, 50, with the outline on 50; each says where its clips come from (Case A, frames 10 to 29 and 100 to 119; 50 to 74 and 150 to 199), and a clips sample\'s file does not',
  );

  // The dataset's ZIP has each sample's file, the same as the editor's.
  await M.goto(`${wsUrl(t.org.slug, ws)}/ds/${dA}`);
  const zipFile = await downloadFrom(
    M,
    async () => {
      await M.getByRole('button', { name: /^Export COCO/ }).click();
      await M.getByRole('menuitem', { name: /All layers \+ final set/ }).click();
    },
    '23-clips-export/dataset',
  );
  const entries = unzipList(zipFile);
  s.note(`dataset ZIP: ${entries.join(', ')}`);
  const entry = entries.find((e) => e.includes('Slow') && e.includes('clips'))!;
  const fromZip = JSON.parse(unzipRead(zipFile, entry)) as Coco;
  expect(framesOf(fromZip)).toEqual(lf);
  expect(fromZip.info.sample.clips).toEqual(ss.clips);
  expect(entries.filter((e) => e.endsWith('.json')).length).toBe(4);
  s.step(
    `dataset page, Export COCO: a ZIP of the 4 samples of Case A; "Slow clips" in it matches the editor's file`,
  );

  // Insights: each event ends with its clip, also in a joined video.
  await M.goto(`${wsUrl(t.org.slug, ws)}/insights/event`);
  await expect(M.getByRole('tab', { name: /^Event/ })).toBeVisible({ timeout: 60_000 });
  const ev = await downloadFrom(
    M,
    () => M.getByRole('button', { name: 'Events (CSV)' }).click(),
    '23-clips-export',
  );
  const rows = csv(readFileSync(ev, 'utf8'));
  s.note(`Events CSV: ${JSON.stringify(rows)}`);
  const of = (video: string, sample: string) =>
    rows
      .filter((r) => r.video === video && r.sample === sample)
      .map((r) => [Number(r.first_frame), Number(r.last_frame)])
      .sort((a, b) => a[0]! - b[0]!);
  // The samples the clips come from: a gap ends an event, at every frame as on kept frames
  // (50, then 150 and 175: the kept frames 75 to 125 have no tag).
  expect(of('Case A', 'Whole')).toEqual([
    [10, 29],
    [100, 119],
  ]);
  expect(of('Case A', 'One per second')).toEqual([
    [50, 74],
    [150, 199],
  ]);
  expect(of('Case A', 'Smoke clips')).toEqual([
    [10, 29],
    [100, 119],
  ]);
  expect(of('Case A', 'Slow clips')).toEqual([
    [50, 74],
    [150, 199],
  ]);
  expect(of('Smoke joined', 'Full video')).toEqual([
    [0, 19],
    [20, 39],
  ]);
  expect(of('Slow joined', 'Full video')).toEqual([
    [0, 24],
    [25, 74],
  ]);
  s.step(
    'Insights, Events (CSV): "Whole" 10 to 29 and 100 to 119, "One per second" 50 to 74 and 150 to 199 (a gap ends an event: the tags on 150 and 175, one kept frame after the other, are one event, the one on 50 another); "Smoke clips" and "Slow clips" the same (each event ends with its clip), the joined videos cut at their clips too',
  );

  // Export for training: pictures of the kept frames only, and a joined video on the side of
  // the video its clips come from.
  await M.goto(`${wsUrl(t.org.slug, ws)}/models/export`);
  const fromA = M.getByText('Clips from Case A', { exact: true });
  await expect(fromA).toHaveCount(2, { timeout: 60_000 });
  await expect(fromA.first()).toHaveAttribute(
    'title',
    'Same pictures as in Case A: kept on the same side as it in training and validation.',
  );
  await fromA.first().scrollIntoViewIfNeeded();
  await s.shot(M, 'export-clips-from');
  await M.getByRole('button', { name: 'Export', exact: true }).click();
  const row = M.getByRole('list', { name: 'Exports' }).getByRole('listitem').first();
  await expect(row.getByRole('button', { name: /Download/ })).toBeVisible({ timeout: 10 * 60_000 });
  const trainZip = await downloadFrom(
    M,
    () => row.getByRole('button', { name: /Download/ }).click(),
    '23-clips-export/training',
  );
  const tz = unzipList(trainZip);
  const pictures = (stem: string) =>
    tz
      .map((e) => e.match(new RegExp(`frames/(?:train|val)/${stem}_[0-9a-f]{8}/(\\d+)\\.jpe?g$`)))
      .filter((m): m is RegExpMatchArray => m != null)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
  const slowPics = pictures('Slow-joined');
  const smokePics = pictures('Smoke-joined');
  s.note(
    `training ZIP: ${tz.length} files; Slow joined pictures ${slowPics.join(' ')}; Smoke joined ${smokePics.length} pictures`,
  );
  const sides = (stem: string) =>
    [
      ...new Set(
        tz
          .map((e) => e.match(new RegExp(`/(train|val)/${stem}_[0-9a-f]{8}[/_]`))?.[1])
          .filter((x): x is string => x != null),
      ),
    ].sort();
  const split = Object.fromEntries(
    ['Case-A', 'Case-B', 'Smoke-joined', 'Slow-joined'].map((v) => [v, sides(v)]),
  );
  s.note(`training ZIP sides: ${JSON.stringify(split)}`);
  const readme = unzipRead(
    trainZip,
    tz.find((e) => e.endsWith('/README.txt'))!,
  )
    .split(/\s+/)
    .join(' ');
  expect(readme).toContain(
    'A video made of clips of other videos is in the same set as they are: Slow joined (clips from Case A), Smoke joined (clips from Case A).',
  );
  expect(slowPics).toEqual([0, 25, 50]);
  expect(smokePics).toEqual([...Array(40).keys()]);
  expect(split).toEqual({
    'Case-A': ['train'],
    'Case-B': ['val'],
    'Smoke-joined': ['train'],
    'Slow-joined': ['train'],
  });
  s.step(
    `export for training: both joined videos listed as "Clips from Case A"; "Slow joined" gives the pictures of its 3 kept frames (0, 25, 50), "Smoke joined" its 40 frames; Case A and both joined videos in training, Case B in validation, and the README says why`,
  );

  // Training a model from the Models page: a shape copied into a sample of clips is taken once.
  const sent = async (kind: 'sam2' | 'yolo') => {
    await M.goto(`${wsUrl(t.org.slug, ws)}/models/shapes/train`);
    const form = M.getByRole('region', { name: 'Train a model' });
    await expect(form).toBeVisible({ timeout: 30_000 });
    await form.getByLabel('What to train').selectOption(kind);
    if (kind === 'sam2') {
      await form.getByLabel('Label', { exact: true }).selectOption({ label: 'Grasper' });
      await form.getByLabel('Model size').selectOption('small');
    } else {
      await form
        .getByRole('group', { name: 'Labels to find' })
        .getByRole('checkbox', { name: 'Grasper' })
        .check();
      await form.getByLabel('Detector size').selectOption('tiny');
    }
    await form.getByLabel(kind === 'sam2' ? 'Model name' : 'Detector name').fill(`Copies ${kind}`);
    const path = kind === 'sam2' ? '/api/ai/finetune/start' : '/api/ai/detector/start';
    let body: { images?: string[]; frames?: { objects: unknown[] }[] } | null = null;
    // The request is kept from the service: only what would be sent is checked.
    await M.route(`**${path}`, async (r) => {
      body = r.request().postDataJSON() as typeof body;
      await r.fulfill({ status: 400, contentType: 'application/json', body: '{"detail":"test"}' });
    });
    const start = form.getByRole('button', { name: 'Start training' });
    await expect(start).toBeEnabled({ timeout: 120_000 });
    await expect(form.getByText('Clips from Case A', { exact: true })).toHaveCount(2);
    const plan = (await form.innerText()).replace(/\n+/g, ' / ');
    await start.click();
    await expect.poll(() => body !== null, { timeout: 10 * 60_000 }).toBe(true);
    await M.unroute(`**${path}`);
    return { plan, body: body! };
  };
  const sam2 = await sent('sam2');
  const yolo = await sent('yolo');
  const objects = yolo.body.frames!.reduce((n, f) => n + f.objects.length, 0);
  s.note(`SAM2 form: ${sam2.plan}`);
  s.note(`detector form: ${yolo.plan}`);
  s.note(
    `sent: SAM2 ${sam2.body.images!.length} examples; detector ${yolo.body.frames!.length} pictures, ${objects} objects`,
  );
  expect(sam2.body.images).toHaveLength(9);
  expect([yolo.body.frames!.length, objects]).toEqual([9, 9]);
  s.step(
    'training a shape model or a detector on every sample: both joined videos listed as "Clips from Case A"; 9 outlines on 9 pictures (Case A 15, 50, 105, 175, 250, the joined videos 5, 25 and 50, Case B 20), the copies in the clips samples taken once',
  );

  // The file of the 1 fps sample, uploaded into a sample of every frame. At 1 fps an event is one
  // tag on each kept second, each standing for the video up to the next one: uploaded, they are
  // the stretches they stand for, not tags of one frame a second apart.
  const slowFile = await cocoFile(M, slow, 'one-per-second');
  const uploaded = await createSample(mia, t.org.slug, ws, dA, { name: 'Uploaded' });
  await openEditor(M, uploaded);
  await answerStatusPrompt(M);
  await M.getByTestId('coco-upload-input').setInputFiles(slowFile);
  await expect(
    M.getByText(/each is loaded over the frames it stands for \(3 as 2\)/).first(),
  ).toBeVisible({ timeout: 15_000 });
  await s.shot(M, 'uploaded-from-1-fps');
  await save(M);
  const stretches = (await annotations(mia, uploaded))
    .filter((a) => a.annotation_type === 'tag')
    .map((a) => [a.geometry.frame_start ?? a.frame_number, a.geometry.frame_end ?? a.frame_number])
    .sort((x, y) => x[0]! - y[0]!);
  s.note(`uploaded tags: ${JSON.stringify(stretches)}`);
  expect(stretches).toEqual([
    [50, 74],
    [150, 199],
  ]);
  const listed = await api<
    { name: string; samples: { sample_name: string; clips: number[][] }[] }[]
  >(mia, 'GET', `/api/workspaces/${ws}/event-clips`);
  const clipsOfUploaded = listed
    .find((e) => e.name === 'Smoke')!
    .samples.find((x) => x.sample_name === 'Uploaded')!.clips;
  expect(clipsOfUploaded).toEqual([
    [50, 74],
    [150, 199],
  ]);
  s.step(
    "the 1 fps sample's file uploaded into a sample of every frame: its 3 tags (one per kept second) are loaded as 2 events, frames 50 to 74 and 150 to 199, and Create clips lists 2 clips for it",
  );

  await closeAll(t);
});
