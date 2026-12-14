// Workflow 24: clips in a workspace where two people tagged one sample and the videos are not at
// one frame rate. A 30 fps video tagged by two annotators, a sample at 1 fps of another 30 fps
// video, and a video brought down to 1 fps at upload. The manager makes a sample
// in each video (each at its own rate), joins the two samples at 1 fps into one video at 1 fps,
// and chooses whose tags make the clips, on the workspace page and in the editor. Every result
// is read back: the samples made, the pictures of the joined video, what Insights reports for
// each of them, and each download (the editor's COCO file, the dataset ZIP, a file uploaded
// again). The second test does the same on CT scans, with slice marks made by two managers on
// a sample nobody is assigned to.
import { test, expect, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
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
  downloadFrom,
  frameNow,
  goTo,
  openEditor,
  rowOf,
  samples,
  save,
  shownFrame,
  tagStretch,
  team,
  tickOneOfEach,
  tickOnly,
  toasts,
  unzipList,
  unzipRead,
  untilReady,
  videoPoint,
  uploadOne,
  workspaceAction,
  wsUrl,
  type DatasetRow,
  type Person,
} from './helpers';
import { TINY_CT, codedVideo, dicomSeries, zip } from './media';

const SIZE = { width: 640, height: 360 };

interface Coco {
  info: {
    sample: {
      type: string;
      clips?: number[][];
      event?: string;
      frames?: number[];
      stride?: number;
    };
    clips_from?: {
      event: string;
      parts: {
        frame_start: number;
        frame_end: number;
        video_name: string;
        video_frame_start: number;
        video_frame_end: number;
        video_frame_step?: number;
        video_samples?: { id: string; name: string }[];
      }[];
    };
  };
  images: { id: number; frame_number: number; editor_slice?: number }[];
  annotations: {
    image_id: number;
    annotation_type?: string;
    frame_start?: number;
    frame_end?: number;
  }[];
}
interface Part {
  dataset_name: string;
  first: number;
  last: number;
  at: number;
  frames: number;
  step?: number;
  samples?: { id: string; name: string }[];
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
    tags: c.annotations
      .filter((a) => kind(a) === 'tag')
      .map((a) => [a.frame_start ?? at.get(a.image_id)!, a.frame_end ?? at.get(a.image_id)!])
      .sort((a, b) => a[0]! - b[0]!),
    shapes: c.annotations
      .filter((a) => kind(a) !== 'tag')
      .map((a) => at.get(a.image_id)!)
      .sort((a, b) => a - b),
  };
}

/** The tags and the shapes stored in a sample, by frame, with who made each. */
async function stored(p: Person, sampleId: string) {
  const rows = await annotations(p, sampleId);
  return {
    tags: rows
      .filter((a) => a.annotation_type === 'tag')
      .map((a) => [
        a.geometry.frame_start ?? a.frame_number,
        a.geometry.frame_end ?? a.frame_number,
      ])
      .sort((x, y) => x[0]! - y[0]! || x[1]! - y[1]!),
    shapes: rows
      .filter((a) => a.annotation_type !== 'tag')
      .map((a) => a.frame_number)
      .sort((x, y) => x - y),
    by: [...new Set(rows.map((a) => a.created_by_id))].sort(),
  };
}

/** An outline on a video (polygon tool, the first shape label, four corners, W). */
async function outline(page: Page, x: number) {
  await page.keyboard.press('Escape');
  await page.keyboard.press('1');
  await page.keyboard.press('1');
  for (const [px, py] of [
    [x, 150],
    [x + 100, 150],
    [x + 100, 250],
    [x, 250],
  ] as const) {
    const p = await videoPoint(page, px, py, SIZE);
    await page.mouse.click(p.x, p.y);
  }
  await page.keyboard.press('w');
  await page.keyboard.press('Escape');
}

/** An outline on the axial view of a scan, around its middle. */
async function outlineOnScan(page: Page) {
  await page.keyboard.press('Escape');
  await page.keyboard.press('1');
  await page.keyboard.press('1');
  for (const [dx, dy] of [
    [-40, -30],
    [0, -40],
    [30, 0],
    [-10, 30],
  ] as const) {
    const b = (await page.getByTestId('scan-axial').boundingBox())!;
    await page.mouse.click(b.x + b.width / 2 + dx, b.y + b.height / 2 + dy);
  }
  await page.keyboard.press('w');
  await page.keyboard.press('Escape');
}

/** The editor's COCO file of every layer of a sample. */
async function cocoOf(page: Page, sampleId: string, folder: string, scan = false) {
  await openEditor(page, sampleId, scan);
  await answerStatusPrompt(page);
  const path = await downloadFrom(
    page,
    async () => {
      await page.getByRole('button', { name: 'Download or upload annotations (COCO)' }).click();
      await page.getByRole('button', { name: 'Download all layers + final set (COCO)' }).click();
    },
    `24-clips-two-people/${folder}`,
  );
  return { path, coco: JSON.parse(readFileSync(path, 'utf8')) as Coco };
}

/** Sets how the workspace builds a final set, on its Labels page. */
async function setRule(p: Person, slug: string, ws: string, rule: string) {
  await p.page.goto(`${wsUrl(slug, ws)}/labels/final`);
  await p.page.getByLabel('How the final set is built').selectOption(rule);
  await expect
    .poll(
      async () =>
        (await api<{ overlap_rule: string }>(p, 'GET', `/api/workspaces/${ws}`)).overlap_rule,
    )
    .toBe(rule);
}

/** The text of a row of the workspace dialog, on one line. */
const rowText = async (d: Locator, label: string) =>
  (await rowOf(d, label).innerText()).replace(/\s+/g, ' ').trim();

/** Opens the editor's Create clips (or Sample from slice marks) dialog. */
async function editorClips(page: Page, scan = false) {
  const title = scan ? 'Sample from slice marks' : 'Create clips';
  await page.getByRole('button', { name: scan ? 'Slice marks' : 'Events', exact: true }).click();
  await page.getByRole('button', { name: title, exact: true }).click();
  return page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title }) });
}

/** The rows of an Insights CSV downloaded from the button named. */
async function insightsCsv(page: Page, url: string, button: string, folder: string) {
  await page.goto(url);
  const b = page.getByRole('button', { name: `${button} (CSV)`, exact: true });
  await expect(b).toBeVisible({ timeout: 60_000 });
  const file = await downloadFrom(page, () => b.click(), `24-clips-two-people/${folder}`);
  return csv(readFileSync(file, 'utf8'));
}

test('two people on one sample, videos at 30 and 1 fps: clips, a join at 1 fps, Insights and downloads @editor', async ({
  browser,
}) => {
  const s = new Steps('24-clips-video', 10);
  const t = await team(browser, 'Two People Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
    'Ben Annotator': 'Annotator',
  });
  const { mia, anna, ben } = t.people;
  const M = mia.page;
  const A = anna.page;
  const B = ben.page;
  const slug = t.org.slug;
  const ws = await createWorkspace(mia, slug, 'Theatre', 'video');
  await addLabel(mia, slug, ws, 'Grasper', 'shape');
  await addLabel(mia, slug, ws, 'Bleeding', 'event');
  await setRule(mia, slug, ws, 'intersection');

  // Three videos whose pictures carry their number: Room and Long at 30 fps, Slow brought down
  // to 1 fps when uploaded.
  const coded = (name: string, seconds: number, first: number) =>
    codedVideo(name, { width: 640, height: 360, fps: 30, seconds, first });
  const dRoom = await createDataset(mia, slug, ws, 'Room');
  await uploadOne(mia, slug, ws, dRoom, coded('real-room', 20, 0));
  const dLong = await createDataset(mia, slug, ws, 'Long');
  await uploadOne(mia, slug, ws, dLong, coded('real-long', 20, 1000));
  const dSlow = await createDataset(mia, slug, ws, 'Slow');
  await uploadOne(mia, slug, ws, dSlow, coded('real-slow', 30, 3000), { fps: 1 });
  const room = await untilReady(mia, dRoom);
  const long = await untilReady(mia, dLong);
  const slowDs = await untilReady(mia, dSlow);
  expect([room.fps, room.frame_count]).toEqual([30, 600]);
  expect([long.fps, long.frame_count]).toEqual([30, 600]);
  expect([slowDs.fps, slowDs.frame_count]).toEqual([1, 30]);
  const teamSample = await createSample(mia, slug, ws, dRoom, { name: 'Team' });
  for (const p of [anna, ben]) await assign(mia, slug, ws, dRoom, 'Team', p, 'annotator');
  const oneFps = await createSample(mia, slug, ws, dLong, {
    name: '1 fps',
    kind: 'reduced',
    fps: 1,
  });
  const slowWhole = await createSample(mia, slug, ws, dSlow, { name: 'Full video' });
  s.step(
    'Room and Long at 30 fps (600 frames each), Slow brought down to 1 fps at upload (30 frames); samples "Team" (Room, Anna and Ben annotate), "1 fps" (Long) and "Full video" (Slow); the rule is intersection',
  );

  // Anna and Ben each tag another stretch of "Team", and draw an outline in it.
  await openEditor(A, teamSample);
  await answerStatusPrompt(A, 'Start Working');
  await A.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(A, 60, 19, '1', 79);
  await save(A);
  await A.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(A, 70);
  await outline(A, 100);
  await save(A);
  await openEditor(B, teamSample);
  await answerStatusPrompt(B, 'Start Working');
  await B.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(B, 300, 19, '1', 319);
  await save(B);
  await B.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(B, 310);
  await outline(B, 300);
  await save(B);
  // "1 fps" of Long: Bleeding on its frames 60, 90, 120, 150; outlines on 90 (inside) and 300.
  await openEditor(M, oneFps);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 60, 3, '1', 150);
  await save(M);
  await M.getByRole('button', { name: 'Shapes', exact: true }).click();
  for (const [f, x] of [
    [90, 100],
    [300, 300],
  ] as const) {
    await goTo(M, f);
    await outline(M, x);
  }
  await save(M);
  // Slow, at 1 fps: Bleeding on 10 to 19, an outline on 12.
  await openEditor(M, slowWhole);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 10, 9, '1', 19);
  await save(M);
  await M.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(M, 12);
  await outline(M, 200);
  await save(M);
  // The pictures Slow shows on its frames 10 and 19, to find them again in the joined video.
  const slowPictures: number[] = [];
  for (const f of [10, 19]) {
    await goTo(M, f);
    await expect.poll(() => shownFrame(M), { timeout: 30_000 }).not.toBeNull();
    slowPictures.push((await shownFrame(M))!);
  }
  s.note(`Slow shows pictures ${slowPictures.join(' and ')} on its frames 10 and 19`);
  expect(slowPictures[1]! - slowPictures[0]!).toBe(270);
  s.step(
    `"Team": Anna tagged Bleeding on 60 to 79 (outline on 70), Ben on 300 to 319 (outline on 310); the manager on "1 fps" of Long: Bleeding on 60, 90, 120, 150, outlines on 90 and 300; Slow: Bleeding on 10 to 19, outline on 12 (pictures ${slowPictures.join(' to ')} of its file)`,
  );

  // Workspace page, Create clips. With intersection, the two people's tags do not overlap.
  await M.goto(wsUrl(slug, ws));
  await workspaceAction(M, 'Create clips');
  const d = M.getByRole('dialog');
  // Nothing ticked at first; All videos ticks one sample of each video that has clips.
  expect(await tickOneOfEach(d)).toEqual(['Long / 1 fps', 'Slow / Full video']);
  await expect(d.getByText(/In 2 of 3 videos/)).toBeVisible();
  const teamRow = rowOf(d, 'Room / Team');
  s.note(`rows: ${await rowText(d, 'Room / Team')} | ${await rowText(d, 'Long / 1 fps')}`);
  await expect(teamRow).toContainText('no clips');
  await expect(teamRow.getByRole('checkbox')).toBeDisabled();
  await expect(teamRow).toHaveAttribute('title', 'The tags of its 2 annotators do not overlap.');
  // The manager annotated these two alone: her own tags. A clip is counted in frames of its
  // video, with the sample's rate beside it.
  await expect(rowOf(d, 'Long / 1 fps')).toContainText('your own · 1 fps · 1 clip, 120 frames');
  await expect(rowOf(d, 'Slow / Full video')).toContainText('your own · 1 fps · 1 clip, 10 frames');
  await s.shot(M, 'no-clips-row');
  const from = d.getByLabel('Tags from');
  await from.selectOption('all');
  await expect(teamRow).toContainText('every layer · 30 fps · 2 clips, 40 frames');
  // The manager tagged nothing in "Team".
  await from.selectOption('mine');
  await expect(teamRow).toContainText('no clips');
  await expect(teamRow).toHaveAttribute('title', 'You have no tags of this label in it.');
  await expect(rowOf(d, 'Long / 1 fps')).toContainText('your own · 1 fps · 1 clip');
  await from.selectOption('person');
  await d.getByLabel('Whose tags').selectOption(anna.id);
  await expect(teamRow).toContainText('Anna Annotator · 30 fps · 1 clip, 20 frames');
  await expect(rowOf(d, 'Long / 1 fps')).toContainText('no clips');
  await expect(rowOf(d, 'Long / 1 fps')).toHaveAttribute(
    'title',
    'This person has no tags of this label in it.',
  );
  await from.selectOption('final');
  for (const l of ['Room / Team', 'Long / 1 fps', 'Slow / Full video']) {
    await expect(rowOf(d, l)).toContainText('no clips');
    await expect(rowOf(d, l)).toHaveAttribute('title', 'It has no final set.');
  }
  await expect(d.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
  await M.keyboard.press('Escape');
  s.step(
    'workspace Create clips opens with nothing ticked and no Create; with intersection "Team" is listed greyed with "no clips" and "The tags of its 2 annotators do not overlap."; every annotator\'s tags gives it 2 clips, 40 frames, the manager\'s own none ("You have no tags of this label in it."), Anna\'s 1 clip; final set only greys the three samples ("It has no final set.") and offers no Create',
  );

  // With union, a sample in each video: each video at its own rate.
  await setRule(mia, slug, ws, 'union');
  await M.goto(wsUrl(slug, ws));
  await workspaceAction(M, 'Create clips');
  await expect(teamRow).toContainText('union of 2 layers · 30 fps · 2 clips, 40 frames');
  // All videos ticks the three, though Room is at 30 fps and the others at 1 fps.
  expect(await tickOneOfEach(d)).toEqual(['Long / 1 fps', 'Room / Team', 'Slow / Full video']);
  await expect(d.getByText(/In 3 of 3 videos/)).toBeVisible();
  for (const l of ['Long / 1 fps', 'Room / Team', 'Slow / Full video'])
    await expect(rowOf(d, l).getByRole('checkbox')).toBeEnabled();
  // No video has samples at two rates, so no rule is shown.
  await expect(d.getByText(/must be at the same frame rate/)).toHaveCount(0);
  await s.shot(M, 'each-video-its-rate');
  await d.getByLabel('Name').fill('Bleeding clips');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Sample Bleeding clips created in 3 videos/)).toBeVisible();
  await M.keyboard.press('Escape');
  const made = async (ds: string, name: string) =>
    (await samples(mia, ds)).find((r) => r.name === name)!;
  const roomClips = await made(dRoom, 'Bleeding clips');
  const longClips = await made(dLong, 'Bleeding clips');
  const slowClips = await made(dSlow, 'Bleeding clips');
  const inRoom = await stored(mia, roomClips.id);
  const inLong = await stored(mia, longClips.id);
  const inSlow = await stored(mia, slowClips.id);
  s.note(
    `Bleeding clips: Room ${roomClips.sample_type} ${JSON.stringify(roomClips.keyframes)} ${JSON.stringify(inRoom)}; Long ${longClips.sample_type} ${JSON.stringify(longClips.keyframes)} ${JSON.stringify(inLong)}; Slow ${slowClips.sample_type} ${JSON.stringify(slowClips.keyframes)} ${JSON.stringify(inSlow)}`,
  );
  expect([roomClips.sample_type, roomClips.keyframes?.clips]).toEqual([
    'clips',
    [
      [60, 79],
      [300, 319],
    ],
  ]);
  expect([inRoom.tags, inRoom.shapes, inRoom.by]).toEqual([
    [
      [60, 79],
      [300, 319],
    ],
    [70, 310],
    [anna.id, ben.id].sort(),
  ]);
  expect([longClips.sample_type, longClips.keyframes?.clips, longClips.keyframes?.frames]).toEqual([
    'reduced_fps',
    [[60, 179]],
    [60, 90, 120, 150],
  ]);
  expect([inLong.tags.map((x) => x[0]), inLong.shapes]).toEqual([[60, 90, 120, 150], [90]]);
  expect([slowClips.sample_type, slowClips.keyframes?.clips]).toEqual(['clips', [[10, 19]]]);
  expect([inSlow.tags, inSlow.shapes]).toEqual([[[10, 19]], [12]]);
  s.step(
    'with union, "Team" gives "union of 2 layers · 30 fps · 2 clips, 40 frames" and the three samples (30 fps, 1 fps, 1 fps) are ticked together: "Bleeding clips" is made in the 3 videos, in Room with both people\'s tags and outlines (60 to 79, 300 to 319), in Long at 1 fps (60 to 179, its 4 frames, the outline on 90 only), in Slow (10 to 19)',
  );

  // One new dataset: only samples at the same frame rate, whatever their files are at.
  await workspaceAction(M, 'Create clips');
  await d.getByLabel('One new dataset of all the clips').check();
  await tickOnly(d, ['Slow / Full video']);
  await expect(d.getByText('Only samples at the same frame rate can be joined.')).toBeVisible();
  await expect(teamRow.getByRole('checkbox')).toBeDisabled();
  await expect(teamRow).toHaveAttribute('title', 'At 30 fps. The ticked samples are at 1 fps.');
  await expect(rowOf(d, 'Room / Bleeding clips').getByRole('checkbox')).toBeDisabled();
  await expect(rowOf(d, 'Long / 1 fps').getByRole('checkbox')).toBeEnabled();
  await tickOnly(d, ['Long / 1 fps', 'Slow / Full video']);
  await expect(
    d.getByText(
      'One new dataset, its video the frames of these clips at 1 fps, with a full-video sample and the annotations in the clips.',
    ),
  ).toBeVisible();
  const inAll = (await d.getByText(/^In \d+ of \d+ videos/).innerText()).replace(/\s+/g, ' ');
  s.note(`join summary: ${inAll}`);
  expect(inAll).toBe('In 2 of 3 videos: 2 clips, 14 frames');
  await s.shot(M, 'join-at-1-fps');
  await d.getByLabel('Name').fill('Bleeding at 1 fps');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  const open = d.getByRole('link', { name: 'Open dataset' });
  await expect(open).toBeVisible();
  const dJoin = (await open.getAttribute('href'))!.split('/ds/')[1]!.split(/[?#]/)[0]!;
  await M.keyboard.press('Escape');
  const joinedDs = await untilReady(mia, dJoin);
  const parts = (
    await api<DatasetRow & { made_from: { parts: Part[] } }>(mia, 'GET', `/api/datasets/${dJoin}`)
  ).made_from.parts;
  s.note(`joined: ${joinedDs.fps} fps, ${joinedDs.frame_count} frames; ${JSON.stringify(parts)}`);
  expect([joinedDs.fps, joinedDs.frame_count]).toEqual([1, 14]);
  expect(
    parts.map((p) => [
      p.dataset_name,
      p.first,
      p.last,
      p.at,
      p.frames,
      p.step ?? 1,
      p.samples?.map((x) => x.name),
    ]),
  ).toEqual([
    ['Long', 60, 179, 0, 4, 30, ['1 fps']],
    ['Slow', 10, 19, 4, 10, 1, ['Full video']],
  ]);
  const [joined] = await samples(mia, dJoin);
  const inJoined = await stored(mia, joined!.id);
  s.note(`joined sample: ${joined!.name} ${joined!.sample_type} ${JSON.stringify(inJoined)}`);
  expect([joined!.name, joined!.sample_type]).toEqual(['Full video', 'full_video']);
  // The event tagged on each kept frame of "1 fps" is one tag over them.
  expect([inJoined.tags, inJoined.shapes]).toEqual([
    [
      [0, 3],
      [4, 13],
    ],
    [1, 6],
  ]);
  // The dataset page says where each clip comes from, with its sample.
  await M.goto(`${wsUrl(slug, ws)}/ds/${dJoin}`);
  await expect(M.getByText(/Made from 2 clips of 2 videos, event/)).toBeVisible();
  const table = M.getByRole('table').filter({ hasText: 'Frames there' });
  const cells = async () => {
    const out: string[][] = [];
    for (const r of await table.locator('tbody tr').all())
      out.push((await r.locator('td').allInnerTexts()).map((x) => x.trim()));
    return out;
  };
  s.note(`made from: ${JSON.stringify(await cells())}`);
  expect(await cells()).toEqual([
    ['Long', '1 fps', '60–179, 1 in 30', '0–3'],
    ['Slow', 'Full video', '10–19', '4–13'],
  ]);
  await s.shot(M, 'made-from-with-samples');
  // Its pictures: the frames "1 fps" has of Long (60, 90, 120, 150), then Slow's 10 to 19.
  await openEditor(M, joined!.id);
  await answerStatusPrompt(M);
  const pictures: number[] = [];
  for (const f of [0, 1, 3, 4, 13]) {
    await goTo(M, f);
    await expect.poll(() => shownFrame(M), { timeout: 30_000 }).not.toBeNull();
    pictures.push((await shownFrame(M))!);
  }
  s.note(`joined video pictures on 0, 1, 3, 4, 13: ${pictures.join(' ')}`);
  expect(pictures).toEqual([1060, 1090, 1150, slowPictures[0], slowPictures[1]]);
  s.step(
    `one new dataset: with Slow's sample ticked, "Team" (30 fps) is greyed and "1 fps" of Long is not; "Bleeding at 1 fps" is a video at 1 fps of 14 frames, pictures 1060, 1090, 1120, 1150 of Long then Slow's 10 to 19; its sample "Full video" has the event as one tag on 0 to 3 and one on 4 to 13 and the outlines on 1 and 6; the dataset page lists each clip with its video, its sample and "60–179, 1 in 30"`,
  );

  // The server refuses a join of samples at two rates, whatever the page sends.
  const bleeding = (
    await api<{ label_id: string; name: string }[]>(mia, 'GET', `/api/workspaces/${ws}/event-clips`)
  ).find((e) => e.name === 'Bleeding')!.label_id;
  const refused = await M.request.post(`/api/workspaces/${ws}/event-clips/dataset`, {
    headers: { Authorization: `Bearer ${mia.token}` },
    data: {
      label_id: bleeding,
      name: 'Two rates',
      source: 'auto',
      sample_ids: [teamSample, slowWhole],
    },
  });
  s.note(`join of 30 fps and 1 fps: ${refused.status()} ${await refused.text()}`);
  expect(refused.status()).toBe(400);
  expect(await refused.text()).toContain('Only samples at the same frame rate can be joined.');
  s.step('the server refuses to join "Team" (30 fps) with Slow\'s sample (1 fps)');

  // In the editor: the manager chooses whose tags, for the open sample; Anna, who annotates
  // it, has no such choice.
  await openEditor(M, teamSample);
  await answerStatusPrompt(M);
  const ed = await editorClips(M);
  const gives = ed.getByTestId('layer-clips');
  await expect(ed.getByLabel('Tags from')).toHaveValue('auto');
  await expect(gives).toHaveText('union of 2 layers · 2 clips, 40 frames');
  await ed.getByLabel('Tags from').selectOption('final');
  await expect(gives).toHaveText('It has no final set.');
  await expect(ed.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
  await ed.getByLabel('Tags from').selectOption('person');
  await ed.getByLabel('Whose tags').selectOption(anna.id);
  await expect(gives).toHaveText('Anna Annotator · 1 clip, 20 frames');
  await s.shot(M, 'editor-whose-tags');
  await ed.getByLabel('Name').fill('Anna bleeding');
  await ed.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(ed.getByRole('link', { name: 'Open it' })).toBeVisible();
  await ed.getByRole('button', { name: 'Close', exact: true }).last().click();
  const annaClips = await made(dRoom, 'Anna bleeding');
  const inAnna = await stored(mia, annaClips.id);
  s.note(`Anna bleeding: ${JSON.stringify(annaClips.keyframes)} ${JSON.stringify(inAnna)}`);
  expect(annaClips.keyframes?.clips).toEqual([[60, 79]]);
  expect([inAnna.tags, inAnna.shapes]).toEqual([[[60, 79]], [70]]);
  expect((await made(dLong, 'Anna bleeding')) ?? null).toBeNull();
  await openEditor(A, teamSample);
  await answerStatusPrompt(A);
  // Create clips is for managers: an annotator has the range marks and no Create clips.
  await A.getByRole('button', { name: 'Events', exact: true }).click();
  await expect(A.getByRole('button', { name: 'Mark Range Start ([)' })).toBeVisible();
  await expect(A.getByRole('button', { name: 'Create clips', exact: true })).toHaveCount(0);
  s.step(
    'editor of "Team": the manager\'s Create clips has Tags from (default "union of 2 layers · 2 clips, 40 frames"; final set only: "It has no final set."; Anna\'s tags: 1 clip) and makes "Anna bleeding" (60 to 79, her tag and outline) in Room only; Anna, who annotates the sample, has no Create clips in her editor',
  );

  // Insights: the same event lasts as long in its sample, its clips and the joined video.
  const events = await insightsCsv(M, `${wsUrl(slug, ws)}/insights/event`, 'Events', 'insights');
  s.note(`Events CSV: ${JSON.stringify(events)}`);
  const of = (video: string, sample: string) =>
    events
      .filter((r) => r.video === video && r.sample === sample)
      .map((r) => [Number(r.first_frame), Number(r.last_frame), Number(r.seconds)])
      .sort((x, y) => x[0]! - y[0]!);
  const both = [
    [60, 79, 0.67],
    [300, 319, 0.67],
  ];
  // An event ends at the first frame without its tag: Anna's and Ben's tags, 220 frames apart,
  // are two events in "Team", as in its sample of clips.
  expect(of('Room', 'Team')).toEqual(both);
  expect(of('Room', 'Bleeding clips')).toEqual(both);
  expect(of('Room', 'Anna bleeding')).toEqual([[60, 79, 0.67]]);
  expect(of('Long', '1 fps')).toEqual([[60, 179, 4]]);
  expect(of('Long', 'Bleeding clips')).toEqual([[60, 179, 4]]);
  expect(of('Slow', 'Full video')).toEqual([[10, 19, 10]]);
  expect(of('Slow', 'Bleeding clips')).toEqual([[10, 19, 10]]);
  expect(of('Bleeding at 1 fps', 'Full video')).toEqual([
    [0, 3, 4],
    [4, 13, 10],
  ]);
  expect(events).toHaveLength(11);
  const tiles = (await M.locator('main').innerText()).replace(/\s+/g, ' ').slice(0, 400);
  s.note(`Insights Event page: ${tiles}`);
  await s.shot(M, 'insights-events');
  const objects = await insightsCsv(
    M,
    `${wsUrl(slug, ws)}/insights/shape`,
    'Object stretches',
    'insights',
  );
  s.note(`Object stretches CSV: ${JSON.stringify(objects)}`);
  const drawn = (video: string, sample: string) =>
    objects
      .filter((r) => r.video === video && r.sample === sample)
      .map((r) => [Number(r.first_frame), Number(r.last_frame), Number(r.seconds)])
      .sort((x, y) => x[0]! - y[0]!);
  // With an outline on two frames only, the object is taken as there from the first to the
  // second. In a sample of clips and in the joined video a stretch ends with its clip.
  expect(drawn('Room', 'Team')).toEqual([[70, 310, 8.03]]);
  expect(drawn('Room', 'Bleeding clips')).toEqual([
    [70, 70, 0.03],
    [310, 310, 0.03],
  ]);
  expect(drawn('Room', 'Anna bleeding')).toEqual([[70, 70, 0.03]]);
  expect(drawn('Long', '1 fps')).toEqual([[90, 300, 7.03]]);
  expect(drawn('Long', 'Bleeding clips')).toEqual([[90, 90, 0.03]]);
  expect(drawn('Slow', 'Full video')).toEqual([[12, 12, 1]]);
  expect(drawn('Bleeding at 1 fps', 'Full video')).toEqual([
    [1, 1, 1],
    [6, 6, 1],
  ]);
  s.step(
    'Insights: Bleeding lasts 0.67 s twice in "Team" (two tags 220 frames apart are two events) and in its clips, 4 s in "1 fps" of Long (4 frames one second apart), 10 s in Slow, and the same 4 s and 10 s in the joined video; 11 events in all, each sample its own; the outlines are where they were drawn (1 and 6 in the joined video), an object stretch ending with its clip',
  );

  // Downloads: each file says what its sample is, and the joined video where its clips come from.
  const j = (await cocoOf(M, joined!.id, 'joined')).coco;
  const jf = framesOf(j);
  s.note(`joined COCO: ${JSON.stringify(j.info.sample)} ${JSON.stringify(j.info.clips_from)}`);
  expect(j.info.clips_from?.event).toBe('Bleeding');
  expect(
    j.info.clips_from?.parts.map((p) => [
      p.frame_start,
      p.frame_end,
      p.video_name,
      p.video_samples?.map((x) => x.name),
      p.video_frame_start,
      p.video_frame_end,
      p.video_frame_step ?? 1,
    ]),
  ).toEqual([
    [0, 3, 'Long', ['1 fps'], 60, 179, 30],
    [4, 13, 'Slow', ['Full video'], 10, 19, 1],
  ]);
  expect([jf.tags, jf.shapes]).toEqual([
    [
      [0, 3],
      [4, 13],
    ],
    [1, 6],
  ]);
  const rc = (await cocoOf(M, roomClips.id, 'room-clips')).coco;
  expect([rc.info.sample.type, rc.info.sample.clips, rc.info.sample.event]).toEqual([
    'clips',
    [
      [60, 79],
      [300, 319],
    ],
    'Bleeding',
  ]);
  expect([framesOf(rc).tags, framesOf(rc).shapes]).toEqual([
    [
      [60, 79],
      [300, 319],
    ],
    [70, 310],
  ]);
  expect(rc.info.clips_from).toBeUndefined();
  const lc = (await cocoOf(M, longClips.id, 'long-clips')).coco;
  expect([
    lc.info.sample.type,
    lc.info.sample.frames,
    lc.info.sample.stride,
    lc.info.sample.clips,
  ]).toEqual(['reduced_fps', [60, 90, 120, 150], 30, [[60, 179]]]);
  expect([framesOf(lc).tags.map((x) => x[0]), framesOf(lc).shapes]).toEqual([
    [60, 90, 120, 150],
    [90],
  ]);
  // The dataset ZIP of the joined video has the same file.
  await M.goto(`${wsUrl(slug, ws)}/ds/${dJoin}`);
  const zipFile = await downloadFrom(
    M,
    async () => {
      await M.getByRole('button', { name: /^Export COCO/ }).click();
      await M.getByRole('menuitem', { name: /All layers \+ final set/ }).click();
    },
    '24-clips-two-people/joined-zip',
  );
  const entries = unzipList(zipFile).filter((e) => e.endsWith('.json'));
  s.note(`joined dataset ZIP: ${entries.join(', ')}`);
  expect(entries).toHaveLength(1);
  const fromZip = JSON.parse(unzipRead(zipFile, entries[0]!)) as Coco;
  expect(framesOf(fromZip)).toEqual(jf);
  expect(fromZip.info.clips_from).toEqual(j.info.clips_from);
  s.step(
    'downloads: the joined video\'s COCO file lists each clip with its video, its sample and its frames there ("1 fps" of Long, 60 to 179, one frame in 30; "Full video" of Slow, 10 to 19), and the dataset ZIP holds the same file; the clips samples\' files give their clips, their frames (60, 90, 120, 150 at 1 fps) and only the annotations in them',
  );

  // The joined video's file loaded into a new sample of it gives the same annotations.
  const file = (await cocoOf(M, joined!.id, 'joined-again')).path;
  const again = await createSample(mia, slug, ws, dJoin, { name: 'Again' });
  await openEditor(M, again);
  await answerStatusPrompt(M);
  await M.getByTestId('coco-upload-input').setInputFiles(file);
  await save(M);
  const inAgain = await stored(mia, again);
  s.note(`uploaded again: ${JSON.stringify(inAgain)}`);
  expect([inAgain.tags, inAgain.shapes]).toEqual([inJoined.tags, inJoined.shapes]);
  // And the file of "1 fps" loaded into a sample of every frame of Long: the stretch it stands for.
  const slowFile = (await cocoOf(M, oneFps, 'one-fps')).path;
  const everyFrame = await createSample(mia, slug, ws, dLong, { name: 'Every frame' });
  await openEditor(M, everyFrame);
  await answerStatusPrompt(M);
  await M.getByTestId('coco-upload-input').setInputFiles(slowFile);
  await expect(
    M.getByText(/each is loaded over the frames it stands for \(4 as 1\)/).first(),
  ).toBeVisible({ timeout: 15_000 });
  await save(M);
  const inEvery = await stored(mia, everyFrame);
  expect([inEvery.tags, inEvery.shapes]).toEqual([[[60, 179]], [90, 300]]);
  await M.goto(wsUrl(slug, ws));
  await workspaceAction(M, 'Create clips');
  await expect(rowOf(d, 'Long / Every frame')).toContainText('30 fps · 1 clip, 120 frames');
  // Long now has samples at two rates: the rule for one video is shown, and with "1 fps"
  // ticked "Every frame" is greyed.
  await tickOnly(d, ['Long / 1 fps']);
  await expect(
    d.getByText('The samples of one video must be at the same frame rate.'),
  ).toBeVisible();
  await expect(rowOf(d, 'Long / Every frame').getByRole('checkbox')).toBeDisabled();
  await expect(rowOf(d, 'Long / Every frame')).toHaveAttribute(
    'title',
    'At 30 fps. The ticked sample of this video is at 1 fps.',
  );
  await expect(teamRow.getByRole('checkbox')).toBeEnabled();
  await s.shot(M, 'one-video-two-rates');
  await M.keyboard.press('Escape');
  s.step(
    'uploads: the joined video\'s file loaded into a new sample of it gives the same 2 tags and 2 outlines; the file of "1 fps" loaded into a sample of every frame of Long gives one event on 60 to 179 (4 tags as 1), which Create clips lists as "30 fps · 1 clip, 120 frames", greyed while "1 fps" of the same video is ticked, with Room still free to tick',
  );

  await closeAll(t);
});

test('two people mark slices of one CT scan: samples from slice marks, Insights and downloads @editor', async ({
  browser,
}) => {
  const s = new Steps('24-clips-ct', 8);
  const t = await team(browser, 'Two People CT Lab', { 'Mia Manager': 'Manager' });
  const mia = t.people.mia;
  const olivia = t.owner;
  const M = mia.page;
  const O = olivia.page;
  const slug = t.org.slug;
  const ws = await createWorkspace(mia, slug, 'Abdomen', 'ct');
  await addLabel(mia, slug, ws, 'Liver', 'shape');
  await addLabel(mia, slug, ws, 'Tumour', 'event');
  await setRule(mia, slug, ws, 'intersection');
  const d1 = await createDataset(mia, slug, ws, 'Patient 1');
  await uploadOne(mia, slug, ws, d1, TINY_CT, {}, true);
  const d2 = await createDataset(mia, slug, ws, 'Patient 2');
  await uploadOne(
    mia,
    slug,
    ws,
    d2,
    zip(
      'two-people-ct.zip',
      dicomSeries('two-people-ct', { slices: 24, seed: 11 }).map((p, i) => ({
        path: p,
        name: `ct/${i}.dcm`,
      })),
    ),
    {},
    true,
  );
  await untilReady(mia, d1);
  await untilReady(mia, d2);
  const whole1 = await createSample(mia, slug, ws, d1, { name: 'Whole' });
  const whole2 = await createSample(mia, slug, ws, d2, { name: 'Whole' });
  const even2 = await createSample(mia, slug, ws, d2, {
    name: 'Every fourth',
    kind: 'even',
    percent: 25,
  });
  s.step(
    'Patient 1 (40 slices, "Whole") and Patient 2 (24 slices, "Whole" and "Every fourth"), nobody assigned; the rule is intersection',
  );

  // Slices are numbered from 1 on screen and from 0 when stored.
  await openEditor(O, whole1, true);
  await answerStatusPrompt(O);
  await O.getByRole('button', { name: 'Slice marks', exact: true }).click();
  await tagStretch(O, 10, 9, '1', 19);
  await save(O);
  await O.getByRole('button', { name: 'Shapes', exact: true }).click();
  for (const slice of [17, 30]) {
    await goTo(O, slice);
    await outlineOnScan(O);
  }
  await save(O);
  await openEditor(M, whole1, true);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Slice marks', exact: true }).click();
  await tagStretch(M, 15, 9, '1', 24);
  await save(M);
  await openEditor(M, whole2, true);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Slice marks', exact: true }).click();
  await tagStretch(M, 5, 3, '1', 8);
  await save(M);
  await M.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(M, 6);
  await outlineOnScan(M);
  await save(M);
  const before1 = await stored(mia, whole1);
  s.note(`Patient 1 Whole: ${JSON.stringify(before1)}`);
  expect([before1.tags, before1.shapes]).toEqual([
    [
      [9, 18],
      [14, 23],
    ],
    [16, 29],
  ]);
  s.step(
    'Patient 1, nobody assigned: the owner marked Tumour on slices 10 to 19 and outlined Liver on 17 and 30, the manager marked 15 to 24; Patient 2: the manager marked 5 to 8 and outlined Liver on 6',
  );

  // Workspace page: what each choice of slice marks gives.
  await M.goto(wsUrl(slug, ws));
  await workspaceAction(M, 'Samples from slice marks');
  const d = M.getByRole('dialog');
  const row1 = rowOf(d, 'Patient 1 / Whole');
  expect(await tickOneOfEach(d, true)).toEqual(['Patient 1 / Whole', 'Patient 2 / Whole']);
  await expect(d.getByText(/In 2 of 2 scans/)).toBeVisible();
  s.note(
    `rows: ${await rowText(d, 'Patient 1 / Whole')} | ${await rowText(d, 'Patient 2 / Whole')}`,
  );
  await expect(row1).toContainText(
    'intersection of 2 layers · every slice · 1 slice range, 5 slices',
  );
  await expect(rowOf(d, 'Patient 2 / Whole')).toContainText(
    'your own · every slice · 1 slice range, 4 slices',
  );
  await expect(d.getByLabel('One new dataset of all the clips')).toHaveCount(0);
  const from = d.getByLabel('Slice marks from');
  await from.selectOption('all');
  await expect(row1).toContainText('every layer · every slice · 1 slice range, 15 slices');
  await from.selectOption('person');
  await d.getByLabel(/^Whose/).selectOption(olivia.id);
  await expect(row1).toContainText('Olivia Owner · every slice · 1 slice range, 10 slices');
  await from.selectOption('final');
  for (const l of ['Patient 1 / Whole', 'Patient 2 / Whole']) {
    await expect(rowOf(d, l)).toContainText('no slice ranges');
    await expect(rowOf(d, l)).toHaveAttribute('title', 'It has no final set.');
    await expect(rowOf(d, l).getByRole('checkbox')).toBeDisabled();
  }
  await s.shot(M, 'ct-no-final-set');
  await from.selectOption('auto');
  await expect(row1).toContainText('1 slice range, 5 slices');
  await tickOnly(d, ['Patient 1 / Whole', 'Patient 2 / Whole']);
  await d.getByLabel('Name').fill('Tumour slices');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Sample Tumour slices created in 2 scans/)).toBeVisible();
  await M.keyboard.press('Escape');
  const made = async (ds: string, name: string) =>
    (await samples(mia, ds)).find((r) => r.name === name);
  const t1 = (await made(d1, 'Tumour slices'))!;
  const t2 = (await made(d2, 'Tumour slices'))!;
  const in1 = await stored(mia, t1.id);
  const in2 = await stored(mia, t2.id);
  s.note(
    `Tumour slices: Patient 1 ${JSON.stringify(t1.keyframes)} ${JSON.stringify(in1)}; Patient 2 ${JSON.stringify(t2.keyframes)} ${JSON.stringify(in2)}`,
  );
  expect(t1.keyframes?.clips).toEqual([[14, 18]]);
  expect(in1.shapes).toEqual([16]);
  expect(t2.keyframes?.clips).toEqual([[4, 7]]);
  expect([in2.tags, in2.shapes]).toEqual([[[4, 7]], [5]]);
  s.step(
    'workspace Samples from slice marks: Patient 1 gives slices 15 to 19 with intersection (5 slices), 10 to 24 from every layer, 10 to 19 from the owner; final set only greys both scans ("It has no final set."); "Tumour slices" is made in the 2 scans: 15 to 19 with the outline on 17 (not 30) in Patient 1, 5 to 8 with the outline on 6 in Patient 2',
  );

  // The new sample opens on its slices only.
  await openEditor(M, t1.id, true);
  await answerStatusPrompt(M);
  await expect.poll(() => frameNow(M)).toBe(15);
  await M.keyboard.press('End');
  await expect.poll(() => frameNow(M)).toBe(19);
  // In the editor: whose slice marks, for the open sample.
  await openEditor(M, whole1, true);
  await answerStatusPrompt(M);
  const ed = await editorClips(M, true);
  const gives = ed.getByTestId('layer-clips');
  await expect(ed.getByLabel('Slice marks from')).toHaveValue('auto');
  await expect(gives).toHaveText('intersection of 2 layers · 1 slice range, 5 slices');
  await ed.getByLabel('Slice marks from').selectOption('final');
  await expect(gives).toHaveText('It has no final set.');
  await expect(ed.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
  await ed.getByLabel('Slice marks from').selectOption('person');
  await ed.getByLabel(/^Whose/).selectOption(olivia.id);
  await expect(gives).toHaveText('Olivia Owner · 1 slice range, 10 slices');
  await s.shot(M, 'ct-editor-whose-marks');
  await ed.getByLabel('Name').fill('Owner marks');
  await ed.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(ed.getByRole('link', { name: 'Open it' })).toBeVisible();
  await ed.getByRole('button', { name: 'Close', exact: true }).last().click();
  const am = (await made(d1, 'Owner marks'))!;
  const inAm = await stored(mia, am.id);
  s.note(`Owner marks: ${JSON.stringify(am.keyframes)} ${JSON.stringify(inAm)}`);
  expect(am.keyframes?.clips).toEqual([[9, 18]]);
  // Like any sample of clips, it starts with everyone's annotations inside its slices: the
  // owner's mark, the part of the manager's mark in them, and the outline on 17.
  expect([inAm.tags, inAm.shapes]).toEqual([
    [
      [9, 18],
      [14, 18],
    ],
    [16],
  ]);
  expect((await made(d2, 'Owner marks')) ?? null).toBeNull();
  s.step(
    '"Tumour slices" of Patient 1 opens on slice 15 and ends on 19; in the editor of "Whole" the manager\'s Sample from slice marks has Slice marks from (default "intersection of 2 layers · 1 slice range, 5 slices", the owner\'s: 10 slices) and makes "Owner marks" (slices 10 to 19, with the annotations of both people in them) in Patient 1 only',
  );

  // A scan with samples at two rates: only those of one scan must match.
  await openEditor(M, even2, true);
  await answerStatusPrompt(M);
  const picked = (await samples(mia, d2)).find((r) => r.id === even2)!.keyframes!.frames!;
  await M.getByRole('button', { name: 'Slice marks', exact: true }).click();
  await tagStretch(M, picked[1]! + 1, 0, '1', picked[1]! + 1);
  await save(M);
  await M.goto(wsUrl(slug, ws));
  await workspaceAction(M, 'Samples from slice marks');
  await tickOnly(d, ['Patient 1 / Whole', 'Patient 2 / Every fourth']);
  await expect(d.getByText('The samples of one scan must be at the same rate.')).toBeVisible();
  await expect(rowOf(d, 'Patient 2 / Whole').getByRole('checkbox')).toBeDisabled();
  await expect(rowOf(d, 'Patient 2 / Whole')).toHaveAttribute(
    'title',
    'At every slice. The ticked sample of this scan is at 25% evenly spaced.',
  );
  await expect(d.getByRole('button', { name: 'Create', exact: true })).toBeEnabled();
  await s.shot(M, 'ct-one-scan-two-rates');
  await M.keyboard.press('Escape');
  s.step(
    'with "Every fourth" of Patient 2 marked too: it is ticked along with "Whole" of Patient 1 (every slice), and "Whole" of Patient 2 is greyed ("The samples of one scan must be at the same rate.")',
  );

  // Insights: each sample's slice marks, as the layer read gives them.
  const marks = await insightsCsv(
    M,
    `${wsUrl(slug, ws)}/insights/event`,
    'Slice marks',
    'insights-ct',
  );
  s.note(`Slice marks CSV: ${JSON.stringify(marks)}`);
  const of = (scan: string, sample: string) =>
    marks
      .filter((r) => r.scan === scan && r.sample === sample)
      .map((r) => [Number(r.first_slice), Number(r.last_slice), Number(r.slices)])
      .sort((x, y) => x[0]! - y[0]!);
  expect(of('Patient 1', 'Whole')).toEqual([[15, 19, 5]]);
  expect(of('Patient 1', 'Tumour slices')).toEqual([[15, 19, 5]]);
  expect(of('Patient 2', 'Whole')).toEqual([[5, 8, 4]]);
  expect(of('Patient 2', 'Tumour slices')).toEqual([[5, 8, 4]]);
  s.note(`Owner marks in Insights: ${JSON.stringify(of('Patient 1', 'Owner marks'))}`);
  const page = (await M.locator('main').innerText()).replace(/\s+/g, ' ').slice(0, 400);
  s.note(`Insights page: ${page}`);
  await s.shot(M, 'ct-insights');
  s.step(
    'Insights, Slice marks (CSV): Patient 1 "Whole" and its "Tumour slices" both give slices 15 to 19 (what the two people agree on), Patient 2 "Whole" and its "Tumour slices" 5 to 8',
  );

  // Downloads.
  const c1 = (await cocoOf(M, t1.id, 'ct-tumour-slices', true)).coco;
  s.note(`Tumour slices COCO: ${JSON.stringify(c1.info.sample)} ${JSON.stringify(framesOf(c1))}`);
  // The file counts slices as the scan file does, from 0 and here from the other end: slices
  // 15 to 19 of the editor are 21 to 25 of the file, and 17 is 23. editor_slice gives the
  // editor's number.
  expect([c1.info.sample.type, c1.info.sample.clips, c1.info.sample.event]).toEqual([
    'clips',
    [[21, 25]],
    'Tumour',
  ]);
  expect(framesOf(c1)).toEqual({
    tags: [
      [21, 25],
      [21, 25],
    ],
    shapes: [23],
  });
  expect(
    c1.images.map((i) => [i.frame_number, i.editor_slice]).sort((a, b) => a[0]! - b[0]!),
  ).toEqual([
    [23, 17],
    [25, 15],
  ]);
  await M.goto(`${wsUrl(slug, ws)}/ds/${d1}`);
  const zipFile = await downloadFrom(
    M,
    async () => {
      await M.getByRole('button', { name: /^Export COCO/ }).click();
      await M.getByRole('menuitem', { name: /All layers \+ final set/ }).click();
    },
    '24-clips-two-people/ct-zip',
  );
  const entries = unzipList(zipFile).filter((e) => e.endsWith('.json'));
  s.note(`Patient 1 ZIP: ${entries.join(', ')}`);
  expect(entries).toHaveLength(3);
  const fromZip = JSON.parse(
    unzipRead(
      zipFile,
      entries.find((e) => e.includes('Tumour'))!,
    ),
  ) as Coco;
  expect(framesOf(fromZip)).toEqual(framesOf(c1));
  expect(fromZip.info.sample.clips).toEqual([[21, 25]]);
  s.step(
    'downloads: the COCO file of "Tumour slices" gives its slice range (15 to 19 in the editor, 21 to 25 of the scan file), the two slice marks and the outline on 17 only; the scan\'s ZIP holds the 3 samples, the same file among them',
  );

  // The file of "Every fourth" loaded into a sample of every slice of the same scan: its mark is
  // loaded over the slices it stands for, up to the next chosen slice.
  const evenFile = (await cocoOf(M, even2, 'ct-every-fourth', true)).path;
  const loaded = await createSample(mia, slug, ws, d2, { name: 'Loaded' });
  await openEditor(M, loaded, true);
  await answerStatusPrompt(M);
  await M.getByTestId('coco-upload-input').setInputFiles(evenFile);
  await M.waitForTimeout(1500);
  s.note(`after loading the file: ${(await toasts(M)).slice(0, 300)}`);
  await save(M);
  const inLoaded = await stored(mia, loaded);
  s.note(`loaded: ${JSON.stringify(inLoaded)} (chosen slices ${picked.join(' ')})`);
  expect(inLoaded.tags).toEqual([[picked[1], picked[2]! - 1]]);
  s.step(
    `upload: the file of "Every fourth" (a mark on its chosen slice ${picked[1]! + 1}) loaded into a sample of every slice gives one mark on slices ${picked[1]! + 1} to ${picked[2]}`,
  );

  await closeAll(t);
});
