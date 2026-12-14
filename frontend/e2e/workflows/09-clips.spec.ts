// Workflow 9: clips from every kind of sample. A manager tags Smoke on a whole video, on a frame
// range, on a sample brought down to 1 fps, and on a second video; makes a clips sample from each
// in the editor (a sample of chosen frames offers none); then, from the workspace page, a clips
// sample in each video and one new dataset joining the clips, from one sample per video, all at
// one rate: clips of the 1 fps sample stay at 1 fps, and new samples start with nobody assigned.
// Each clips sample opens on its clips only and takes annotations on the video's own frame
// numbers. The same on CT scans with slice marks, including a sample of evenly chosen slices.
import { test, expect, type Page } from '@playwright/test';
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
  drawBoxOnVideo,
  frameNow,
  goTo,
  labels,
  openEditor,
  samples,
  save,
  send,
  tagStretch,
  team,
  tickOneOfEach,
  tickOnly,
  ticked,
  rowOf,
  untilReady,
  uploadOne,
  workspaceAction,
  wsUrl,
  type DatasetRow,
  type Person,
} from './helpers';
import { TINY_CT, dicomSeries, twoObjects, video, zip } from './media';

const SIZE = { width: 640, height: 360 };

/** Create clips (or Sample from slice marks) in the editor's left toolbar; returns the new sample's id. */
async function clipsInEditor(page: Page, name: string, scan = false): Promise<string> {
  await page
    .getByRole('button', { name: scan ? 'Sample from slice marks' : 'Create clips', exact: true })
    .click();
  const d = page.getByRole('dialog').filter({
    has: page.getByRole('heading', { name: scan ? 'Sample from slice marks' : 'Create clips' }),
  });
  await d.getByLabel('Name').fill(name);
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  const open = d.getByRole('link', { name: 'Open it' });
  await expect(open).toBeVisible();
  const href = (await open.getAttribute('href'))!;
  await d.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(d).toHaveCount(0);
  return href.split('/editor/')[1]!.split(/[?#]/)[0]!;
}
/**
 * Opens a clips sample and checks it starts on its first clip, ends on its last, and E skips the
 * gaps. A sample at a reduced rate ends on its last kept frame, `end`.
 */
async function walkClips(
  page: Page,
  sampleId: string,
  clips: number[][],
  scan = false,
  end = clips.at(-1)![1]!,
) {
  const show = (f: number) => (scan ? f + 1 : f);
  await openEditor(page, sampleId, scan);
  await answerStatusPrompt(page);
  await page.keyboard.press('Home');
  await expect.poll(() => frameNow(page)).toBe(show(clips[0]![0]!));
  await page.keyboard.press('End');
  await expect.poll(() => frameNow(page)).toBe(show(end));
  if (clips.length > 1) {
    await goTo(page, show(clips[0]![1]!));
    await page.keyboard.press('e');
    await expect.poll(() => frameNow(page)).toBe(show(clips[1]![0]!));
  }
}

type Row = [string, string, number, number | null, number | null, string];
/** A sample's annotations as [who, kind, frame, first, last, shape and final-set flag]. */
async function rowsFull(p: Person, sampleId: string, names: Record<string, string>) {
  return (await annotations(p, sampleId)).map((a): Row => {
    const g = a.geometry as { frame_start?: number; frame_end?: number; points?: unknown };
    return [
      names[a.created_by_id] ?? a.created_by_id,
      a.annotation_type,
      a.frame_number,
      g.frame_start ?? null,
      g.frame_end ?? null,
      JSON.stringify([g.points ?? null, (a as { is_final?: boolean }).is_final ?? false]),
    ];
  });
}
const sorted = (rows: unknown[][]) =>
  [...rows].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
/** A sample's annotations as [who, kind, frame, first, last], sorted. */
async function rowsOf(p: Person, sampleId: string, names: Record<string, string>) {
  return sorted((await rowsFull(p, sampleId, names)).map((r) => r.slice(0, 5)));
}
/**
 * What a sample made of clips starts with, copied from these annotations: each one inside a clip
 * once, a tag cut to each clip it reaches, on the frame where its clip is placed. Clips are
 * [first, last, placed at].
 */
function copied(rows: Row[], clips: number[][]) {
  const out = new Map<string, unknown[]>();
  for (const [w, k, f, a, b, shape] of rows)
    for (const [first, last, at] of clips) {
      const lo = Math.max(a ?? f, first!);
      const hi = Math.min(b ?? f, last!);
      if (lo > hi) continue;
      const shift = at! - first!;
      const row = [
        w,
        k,
        Math.min(Math.max(f, lo), hi) + shift,
        a == null ? null : lo + shift,
        b == null ? null : hi + shift,
      ];
      out.set(JSON.stringify([...row, shape]), row);
    }
  return sorted([...out.values()]);
}

test('clips from every kind of video sample, one per video and one joined dataset @editor', async ({
  browser,
}) => {
  const s = new Steps('09-clips-video', 22);
  const t = await team(browser, 'Clips Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  const M = mia.page;
  const ws = await createWorkspace(mia, t.org.slug, 'Laparoscopy', 'video');
  await addLabel(mia, t.org.slug, ws, 'Grasper', 'shape');
  await addLabel(mia, t.org.slug, ws, 'Smoke', 'event');
  const dA = await createDataset(mia, t.org.slug, ws, 'Case A');
  await uploadOne(mia, t.org.slug, ws, dA, twoObjects('two-objects', 12, 25));
  const dB = await createDataset(mia, t.org.slug, ws, 'Case B');
  await uploadOne(
    mia,
    t.org.slug,
    ws,
    dB,
    video('clips-b', { width: 640, height: 360, fps: 25, seconds: 6 }),
  );
  await untilReady(mia, dA);
  await untilReady(mia, dB);
  const whole = await createSample(mia, t.org.slug, ws, dA, { name: 'Whole' });
  const range = await createSample(mia, t.org.slug, ws, dA, {
    name: 'Middle',
    kind: 'range',
    start: 50,
    end: 199,
  });
  const slow = await createSample(mia, t.org.slug, ws, dA, {
    name: 'One per second',
    kind: 'reduced',
    fps: 1,
  });
  const even = await createSample(mia, t.org.slug, ws, dA, {
    name: 'Every tenth',
    kind: 'even',
    percent: 10,
  });
  const wholeB = await createSample(mia, t.org.slug, ws, dB, { name: 'Whole' });
  const rows = Object.fromEntries((await samples(mia, dA)).map((r) => [r.name, r]));
  s.note(
    `1 fps sample frames: ${rows['One per second']!.keyframes?.frames?.slice(0, 6).join(' ')} ...; even sample: ${rows['Every tenth']!.keyframes?.frames?.slice(0, 6).join(' ')} ...`,
  );
  s.step(
    '2 videos (300 and 150 frames at 25 fps) and 5 samples: whole, frames 50 to 199, 1 fps, every tenth frame, whole B',
  );

  // Smoke tagged on each sample, in Events mode.
  await openEditor(M, whole);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 10, 19, '1', 29);
  await tagStretch(M, 100, 19, '1', 119);
  await save(M);
  // Two Grasper boxes, one inside the clips and one outside, not saved: Create
  // clips saves them first.
  await M.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(M, 15);
  await drawBoxOnVideo(M, '1', { x: 100, y: 100 }, { x: 200, y: 200 }, SIZE);
  await goTo(M, 50);
  await drawBoxOnVideo(M, '1', { x: 300, y: 100 }, { x: 400, y: 200 }, SIZE);
  await expect(M.getByText('Unsaved').first()).toBeVisible();
  // Create clips is in the Events mode's toolbar.
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  const wholeClips = await clipsInEditor(M, 'Whole clips');
  const names = { [mia.id]: 'Mia', [anna.id]: 'Anna' };
  const wholeRows = await rowsOf(mia, whole, names);
  expect(wholeRows).toEqual([
    ['Mia', 'bounding_box', 15, null, null],
    ['Mia', 'bounding_box', 50, null, null],
    ['Mia', 'tag', 10, 10, 29],
    ['Mia', 'tag', 100, 100, 119],
  ]);
  s.step(
    'whole video: Smoke on frames 10 to 29 and 100 to 119, Grasper boxes on 15 and 50 left unsaved; Create clips saved them and made "Whole clips"',
  );
  expect(await rowsOf(mia, wholeClips, names)).toEqual(wholeRows.filter((r) => r[2] !== 50));
  s.step(
    '"Whole clips" starts with the annotations inside its clips: both tags and the box on 15, not the one on 50',
  );

  await openEditor(M, range);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 60, 19, '1', 79);
  await save(M);
  const rangeClips = await clipsInEditor(M, 'Middle clips');
  expect(await rowsOf(mia, rangeClips, names)).toEqual([['Mia', 'tag', 60, 60, 79]]);
  s.step('frame range 50 to 199: Smoke on 60 to 79; Create clips made "Middle clips"');

  await openEditor(M, slow);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 150, 2, '1', 200);
  await expect(M.getByText(/Tagged 3 frames/)).toBeVisible();
  await save(M);
  const slowClips = await clipsInEditor(M, 'Slow clips');
  const slowRows = await rowsOf(mia, slow, names);
  expect(await rowsOf(mia, slowClips, names)).toEqual(slowRows);
  s.note(`1 fps sample's tags: ${JSON.stringify(slowRows)}`);
  s.step(
    '1 fps sample: Smoke on its frames 150, 175 and 200; Create clips made "Slow clips"; "Middle clips" and "Slow clips" start with their tags',
  );

  await openEditor(M, even);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await expect(M.getByRole('button', { name: 'Mark Range Start ([)' })).toBeVisible();
  await expect(M.getByRole('button', { name: 'Create clips', exact: true })).toHaveCount(0);
  s.step('the sample of every tenth frame offers no Create clips');

  await openEditor(M, wholeB);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 30, 19, '1', 49);
  await save(M);
  s.step('video B: Smoke on frames 30 to 49');

  const made = Object.fromEntries((await samples(mia, dA)).map((r) => [r.id, r]));
  const clipsOf = (id: string) => made[id]!.keyframes?.clips;
  s.note(
    `Whole clips ${JSON.stringify(clipsOf(wholeClips))}, Middle clips ${JSON.stringify(clipsOf(rangeClips))}, Slow clips ${JSON.stringify(clipsOf(slowClips))}`,
  );
  expect(clipsOf(wholeClips)).toEqual([
    [10, 29],
    [100, 119],
  ]);
  expect(clipsOf(rangeClips)).toEqual([[60, 79]]);
  expect(clipsOf(slowClips)).toEqual([[150, 224]]);
  // At the rate of its sample: 1 fps, the frames of the clip.
  expect([made[slowClips]!.sample_type, made[slowClips]!.keyframes?.frames]).toEqual([
    'reduced_fps',
    [150, 175, 200],
  ]);
  s.step(
    'the clips are as tagged; the 1 fps tags make one clip to the end of the last second, 150 to 224, and "Slow clips" stays at 1 fps (frames 150, 175, 200)',
  );

  for (const [id, clips] of [
    [
      wholeClips,
      [
        [10, 29],
        [100, 119],
      ],
    ],
    [rangeClips, [[60, 79]]],
  ] as const)
    await walkClips(M, id, clips as unknown as number[][]);
  await walkClips(M, slowClips, [[150, 224]], false, 200);
  await expect(M.getByTestId('clip-counter')).toHaveText(/Clip 1 of 1/);
  await M.keyboard.press('Home');
  await M.keyboard.press('e');
  await expect.poll(() => frameNow(M)).toBe(175);
  await s.shot(M, 'slow-clips-open');
  s.step(
    'each clips sample opens on its first clip; Home, End and E stay inside the clips; "Slow clips" shows its clip and E goes 150, 175',
  );

  // An annotator works on a clips sample: shapes keep the video's frame numbers.
  await M.goto(`${wsUrl(t.org.slug, ws)}/ds/${dA}`);
  const row = M.getByRole('row').filter({ hasText: 'Whole clips' });
  await row.getByLabel('Add annotator').selectOption({ label: anna.fullName });
  await openEditor(anna.page, wholeClips);
  await answerStatusPrompt(anna.page, 'Start Working');
  await goTo(anna.page, 105);
  await drawBoxOnVideo(anna.page, '1', { x: 200, y: 100 }, { x: 300, y: 200 }, SIZE);
  await save(anna.page);
  const annaRows = (await annotations(anna, wholeClips)).filter((a) => a.created_by_id === anna.id);
  expect(annaRows.map((a) => a.frame_number)).toEqual([105]);
  await goTo(anna.page, 50).catch(() => {});
  const f = await frameNow(anna.page);
  expect(f === 50).toBe(false);
  s.step(
    `Anna drew on frame 105 of "Whole clips" (stored as frame 105); typing 50, outside the clips, lands on ${f}`,
  );

  // The annotations of the samples ticked in a dataset.
  const rowsOfTicked = async (labels: string[], dsId: string, dsName: string) => {
    const out: Row[] = [];
    for (const r of await samples(mia, dsId))
      if (labels.includes(`${dsName} / ${r.name}`)) out.push(...(await rowsFull(mia, r.id, names)));
    return out;
  };

  // From the workspace page: nothing ticked at first; All videos ticks one sample of each. Each
  // row with its frame rate.
  await M.goto(wsUrl(t.org.slug, ws));
  await workspaceAction(M, 'Create clips');
  const d = M.getByRole('dialog');
  const byDefault = await tickOneOfEach(d);
  await expect(d.getByText(/In 2 of 2 videos/)).toBeVisible();
  s.note(`ticked by All videos: ${byDefault.join('; ')}`);
  expect(byDefault.map((l) => l.split(' / ')[0])).toEqual(['Case A', 'Case B']);
  await expect(rowOf(d, 'Case A / Whole')).toContainText('25 fps');
  await expect(rowOf(d, 'Case A / One per second')).toContainText('1 fps');
  // The samples of one video go into one sample, at one frame rate.
  await expect(
    d.getByText('The samples of one video must be at the same frame rate.'),
  ).toBeVisible();
  for (const l of ['Case A / One per second', 'Case A / Slow clips']) {
    await expect(rowOf(d, l).getByRole('checkbox')).toBeDisabled();
    await expect(rowOf(d, l)).toHaveAttribute(
      'title',
      'At 1 fps. The ticked sample of this video is at 25 fps.',
    );
  }
  // A second sample of Case A can be ticked too, with a warning.
  await tickOnly(d, ['Case A / Middle', 'Case B / Whole']);
  await rowOf(d, 'Case A / Whole').getByRole('checkbox').check();
  expect((await ticked(d)).sort()).toEqual(['Case A / Middle', 'Case A / Whole', 'Case B / Whole']);
  const several = d.getByText(
    'Several samples of Case A are ticked: the annotations of each are copied.',
  );
  await expect(several).toBeVisible();
  await s.shot(M, 'several-of-one-video');
  await rowOf(d, 'Case A / Middle').getByRole('checkbox').uncheck();
  await expect(several).toBeHidden();
  expect(await ticked(d)).toEqual(['Case A / Whole', 'Case B / Whole']);
  s.step(
    `workspace Create clips: nothing ticked at first and no Create; All videos ticks one sample of each video (${byDefault.join(', ')}); each row with its frame rate (25 fps, 1 fps); samples at 1 fps of a video cannot be ticked with its samples at 25 fps; ticking Whole and Middle of Case A warns that the annotations of each are copied`,
  );
  const fromAll = await ticked(d);
  await d.getByLabel('Name').fill('All smoke');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Sample All smoke created in 2 videos/)).toBeVisible();
  await M.keyboard.press('Escape');
  const allA = (await samples(mia, dA)).find((r) => r.name === 'All smoke');
  const allB = (await samples(mia, dB)).find((r) => r.name === 'All smoke');
  s.note(
    `A ${JSON.stringify(allA?.keyframes?.clips)}, B ${JSON.stringify(allB?.keyframes?.clips)}`,
  );
  expect(allA?.keyframes?.clips).toEqual([
    [10, 29],
    [100, 119],
  ]);
  expect(allB?.keyframes?.clips).toEqual([[30, 49]]);
  // The annotations of the ticked samples inside the clips.
  const same = (clips: number[][]) => clips.map(([a, b]) => [a!, b!, a!]);
  const allARows = copied(await rowsOfTicked(fromAll, dA, 'Case A'), same(allA!.keyframes!.clips!));
  const allBRows = copied(await rowsOfTicked(fromAll, dB, 'Case B'), same(allB!.keyframes!.clips!));
  expect(await rowsOf(mia, allA!.id, names)).toEqual(allARows);
  expect(await rowsOf(mia, allB!.id, names)).toEqual(allBRows);
  expect(allARows).toContainEqual(['Mia', 'bounding_box', 15, null, null]);
  s.step(
    `"All smoke": in A the clips of Whole (10 to 29, 100 to 119) with its ${allARows.length} annotations inside them, in B 30 to 49`,
  );

  // Every annotator's tags, from "Whole clips", where Anna annotates.
  await workspaceAction(M, 'Create clips');
  await d.getByLabel('Tags from').selectOption('all');
  // Nothing is ticked after the change of layer either.
  await expect(rowOf(d, 'Case A / Whole clips').getByRole('checkbox')).toBeEnabled();
  expect(await ticked(d)).toEqual([]);
  await expect(d.getByText(/In \d of 2 videos/)).toHaveCount(0);
  await tickOnly(d, ['Case A / Whole clips']);
  await expect(d.getByText(/In 1 of 2 videos/)).toBeVisible();
  await d.getByLabel('Name').fill('Smoke in A');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Sample Smoke in A created in 1 video\./)).toBeVisible();
  await M.keyboard.press('Escape');
  const inA = (await samples(mia, dA)).find((r) => r.name === 'Smoke in A')!;
  expect(inA.keyframes?.clips).toEqual(allA?.keyframes?.clips);
  const inARows = copied(
    await rowsOfTicked(['Case A / Whole clips'], dA, 'Case A'),
    same(inA.keyframes!.clips!),
  );
  expect(await rowsOf(mia, inA.id, names)).toEqual(inARows);
  expect(inARows).toContainEqual(['Anna', 'bounding_box', 105, null, null]);
  expect((await samples(mia, dB)).some((r) => r.name === 'Smoke in A')).toBe(false);
  // A new sample: nobody on it, though Anna annotates "Whole clips".
  const fresh = await api<{ assignments: unknown[]; status: string }>(
    mia,
    'GET',
    `/api/samples/${inA.id}`,
  );
  expect([fresh.assignments, fresh.status]).toEqual([[], 'pending']);
  s.step(
    `every annotator's tags of "Whole clips" only: "Smoke in A" in A, ${inARows.length} annotations with Anna's box on 105; nobody assigned, pending`,
  );

  // The 1 fps sample: clips at 1 fps.
  await workspaceAction(M, 'Create clips');
  await tickOnly(d, ['Case A / One per second']);
  // With a sample at 1 fps ticked, those at 25 fps of the same video cannot be ticked; those of
  // another video can, since each video gets its own sample.
  await expect(rowOf(d, 'Case A / Whole').getByRole('checkbox')).toBeDisabled();
  await expect(rowOf(d, 'Case B / Whole').getByRole('checkbox')).toBeEnabled();
  await expect(
    d.getByText(
      'One new sample in each video, with only these clips at 1 fps and the annotations in them.',
    ),
  ).toBeVisible();
  await d.getByLabel('Name').fill('Smoke at 1 fps');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Sample Smoke at 1 fps created in 1 video\./)).toBeVisible();
  await M.keyboard.press('Escape');
  const at1 = (await samples(mia, dA)).find((r) => r.name === 'Smoke at 1 fps')!;
  expect([at1.sample_type, at1.keyframes?.clips, at1.keyframes?.frames]).toEqual([
    'reduced_fps',
    [[150, 224]],
    [150, 175, 200],
  ]);
  expect(await rowsOf(mia, at1.id, names)).toEqual(await rowsOf(mia, slow, names));
  s.step(
    '"One per second" alone: "Smoke at 1 fps" is a sample at 1 fps (frames 150, 175, 200 of the clip 150 to 224) with its 3 tags',
  );

  // One new dataset joining the clips of Case A's Whole and Case B's Whole.
  await workspaceAction(M, 'Create clips');
  await tickOnly(d, ['Case A / Whole', 'Case B / Whole']);
  await d.getByLabel('One new dataset of all the clips').check();
  // Joined into one video: every sample at the same frame rate.
  await expect(d.getByText('Only samples at the same frame rate can be joined.')).toBeVisible();
  await expect(rowOf(d, 'Case A / One per second').getByRole('checkbox')).toBeDisabled();
  await expect(rowOf(d, 'Case A / One per second')).toHaveAttribute(
    'title',
    'At 1 fps. The ticked samples are at 25 fps.',
  );
  await s.shot(M, 'join-same-rate');
  const fromJoin = await ticked(d);
  await d.getByLabel('Name').fill('Smoke joined');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Dataset Smoke joined created from 3 clips of 2 videos/)).toBeVisible();
  await d.getByRole('link', { name: 'Open dataset' }).click();
  await expect(M).toHaveURL(/\/ds\//);
  const joinedId = M.url().split('/ds/')[1]!.split(/[?#]/)[0]!;
  await untilReady(mia, joinedId);
  type Joined = DatasetRow & {
    made_from?: {
      parts: { dataset_name: string; first: number; last: number; at: number; frames: number }[];
    };
  };
  const full = await api<Joined>(mia, 'GET', `/api/datasets/${joinedId}`);
  const parts = full.made_from?.parts.map((p) => [p.dataset_name, p.first, p.last, p.at, p.frames]);
  s.note(`joined: ${full.frame_count} frames at ${full.fps} fps; parts ${JSON.stringify(parts)}`);
  expect([full.frame_count, full.fps]).toEqual([60, 25]);
  expect(parts).toEqual([
    ['Case A', 10, 29, 0, 20],
    ['Case A', 100, 119, 20, 20],
    ['Case B', 30, 49, 40, 20],
  ]);
  await M.reload();
  await expect(M.getByText(/Made from 3 clips of 2 videos, event Smoke/)).toBeVisible();
  await s.shot(M, 'joined-dataset');
  s.step(
    'one new dataset joining the 3 clips: 60 frames at 25 fps, its page lists where each clip comes from',
  );

  // Its full-video sample is there, with the annotations of the clips on their new frames.
  const joinedSamples = await samples(mia, joinedId);
  expect(joinedSamples.map((r) => [r.name, r.sample_type])).toEqual([['Full video', 'full_video']]);
  const js = joinedSamples[0]!.id;
  const joinedFrom = {
    'Case A': await rowsOfTicked(fromJoin, dA, 'Case A'),
    'Case B': await rowsOfTicked(fromJoin, dB, 'Case B'),
  };
  const expected = sorted(
    full.made_from!.parts.flatMap((p) =>
      copied(joinedFrom[p.dataset_name as 'Case A' | 'Case B'], [[p.first, p.last, p.at]]),
    ),
  );
  const joinedRows = await rowsOf(mia, js, names);
  s.note(`Full video of the joined dataset: ${JSON.stringify(joinedRows)}`);
  expect(joinedRows).toEqual(expected);
  s.step(
    `the joined dataset has its "Full video" sample at once, with the ${expected.length} annotations of the clips on their new frames`,
  );

  await openEditor(M, js);
  await answerStatusPrompt(M);
  await M.keyboard.press('End');
  await expect.poll(() => frameNow(M)).toBe(59);
  await expect(M.getByTestId('clip-counter')).toHaveText(/Clip 3 of 3/);
  await expect(M.getByTestId('clip-source')).toHaveText('· Case B');
  await expect(M.getByTestId('clip-counter')).toHaveAttribute(
    'title',
    'From Case B, frames 30 to 49',
  );
  await goTo(M, 25);
  await expect(M.getByTestId('clip-counter')).toHaveText(/Clip 2 of 3/);
  await expect(M.getByTestId('clip-source')).toHaveText('· Case A');
  await s.shot(M, 'joined-full-video');
  s.step(
    'it opens in the editor: End reaches frame 59, in clip 3 of 3 from Case B; frame 25 is in clip 2 of 3 from Case A',
  );

  // Joined from the 1 fps sample: the new video's sample is at 1 fps, and shows its clip.
  await M.goto(wsUrl(t.org.slug, ws));
  await workspaceAction(M, 'Create clips');
  await tickOnly(d, ['Case A / One per second']);
  await d.getByLabel('One new dataset of all the clips').check();
  await expect(
    d.getByText(
      'One new dataset, its video these clips joined, with a sample at 1 fps and the annotations in the clips.',
    ),
  ).toBeVisible();
  await d.getByLabel('Name').fill('Slow joined');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Dataset Slow joined created from 1 clip of 1 video/)).toBeVisible();
  await d.getByRole('link', { name: 'Open dataset' }).click();
  const slowJoinedId = M.url().split('/ds/')[1]!.split(/[?#]/)[0]!;
  await untilReady(mia, slowJoinedId);
  const slowJoined = await samples(mia, slowJoinedId);
  expect(slowJoined.map((r) => [r.name, r.sample_type, r.keyframes?.frames])).toEqual([
    ['Full video', 'reduced_fps', [0, 25, 50]],
  ]);
  const slowRowsNow = await rowsOf(mia, slowJoined[0]!.id, names);
  expect(slowRowsNow.map((r) => r[2])).toEqual([0, 25, 50]);
  await openEditor(M, slowJoined[0]!.id);
  await answerStatusPrompt(M);
  await expect(M.getByTestId('clip-counter')).toHaveText(/Clip 1 of 1/);
  await expect(M.getByTestId('clip-source')).toHaveText('· Case A');
  await M.keyboard.press('Home');
  await M.keyboard.press('e');
  await expect.poll(() => frameNow(M)).toBe(25);
  await M.keyboard.press('End');
  await expect.poll(() => frameNow(M)).toBe(50);
  await s.shot(M, 'slow-joined');
  s.step(
    'joined from "One per second": its sample "Full video" is at 1 fps, keeps frames 0, 25, 50 with the 3 tags on them, shows clip 1 of 1 from Case A, and E steps 0, 25',
  );

  // Samples at two rates cannot be joined.
  const refusedJoin = await send(mia, 'POST', `/api/workspaces/${ws}/event-clips/dataset`, {
    label_id: (await labels(mia, ws)).find((l) => l.name === 'Smoke')!.id,
    name: 'Mixed rates',
    source: 'auto',
    sample_ids: [slow, wholeB],
  });
  s.note(`two rates by the API: ${refusedJoin.status()} ${await refusedJoin.text()}`);
  expect(refusedJoin.status()).toBe(400);
  expect(await refusedJoin.text()).toContain('Only samples at the same frame rate can be joined.');
  s.step(
    "asked for by the API, samples at two rates (Case A's 1 fps, Case B's every frame) are refused (400)",
  );

  // A joined dataset takes only whole-video samples and samples of clips.
  await M.goto(`${wsUrl(t.org.slug, ws)}/ds/${joinedId}`);
  await M.getByRole('button', { name: 'New sample' }).click();
  const nd = M.getByRole('dialog');
  await expect(nd.getByLabel('Sample name')).toBeVisible();
  for (const kind of ['Frame range', 'Reduce fps', 'Sampled'])
    await expect(nd.getByRole('button', { name: kind, exact: true })).toHaveCount(0);
  await nd.getByRole('button', { name: 'Cancel' }).click();
  // In Create clips its sample is listed like any other, unticked like them.
  await M.goto(wsUrl(t.org.slug, ws));
  await workspaceAction(M, 'Create clips');
  const joinedRow = d
    .getByRole('group', { name: 'Samples' })
    .locator('label')
    .filter({ hasText: 'Smoke joined /' });
  await expect(joinedRow.getByRole('checkbox')).not.toBeChecked();
  expect(await ticked(d)).toEqual([]);
  await M.keyboard.press('Escape');
  s.step(
    'the joined dataset offers no frame range, reduced or sampled sample, and its Full video is listed in Create clips, unticked like every sample',
  );

  // A video at 30 fps tagged too: its sample cannot be ticked with those at 25 fps, whichever
  // is made, and with it ticked those at 25 fps cannot.
  const dC = await createDataset(mia, t.org.slug, ws, 'Case C');
  await uploadOne(
    mia,
    t.org.slug,
    ws,
    dC,
    video('clips-c30', { width: 640, height: 360, fps: 30, seconds: 4 }),
  );
  await untilReady(mia, dC);
  const wholeC = await createSample(mia, t.org.slug, ws, dC, { name: 'Whole' });
  await openEditor(M, wholeC);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 30, 19, '1', 49);
  await save(M);
  await M.goto(wsUrl(t.org.slug, ws));
  await workspaceAction(M, 'Create clips');
  const rowC = rowOf(d, 'Case C / Whole');
  const boxesOf = async (video: string) =>
    d
      .getByRole('group', { name: 'Samples' })
      .locator('label')
      .filter({ hasText: `${video} /` })
      .all();
  await expect(rowC).toContainText('30 fps');
  const others = async () => [...(await boxesOf('Case A')), ...(await boxesOf('Case B'))];
  const greyedOthers = async () => {
    const out: boolean[] = [];
    for (const row of await others()) out.push(await row.getByRole('checkbox').isDisabled());
    return out;
  };
  // A sample in each video: each video gets its own sample, so Case C at 30 fps is ticked
  // along with Case A and Case B at 25 fps.
  await d.getByLabel('A sample in each video').check();
  await tickOnly(d, ['Case A / Whole', 'Case B / Whole']);
  await expect(rowC.getByRole('checkbox')).toBeEnabled();
  await rowC.getByRole('checkbox').check();
  expect(await ticked(d)).toEqual(['Case A / Whole', 'Case B / Whole', 'Case C / Whole']);
  await expect(d.getByText(/In 3 of \d+ videos/)).toBeVisible();
  await expect(d.getByRole('button', { name: 'Create', exact: true })).toBeEnabled();
  await s.shot(M, 'each-video-its-rate');
  // One new dataset: only samples at the same frame rate. Those at 25 fps, in the most
  // videos, stay ticked; Case C is unticked and greyed.
  await d.getByLabel('One new dataset of all the clips').check();
  await expect(d.getByText('Only samples at the same frame rate can be joined.')).toBeVisible();
  expect(await ticked(d)).toEqual(['Case A / Whole', 'Case B / Whole']);
  await expect(rowC.getByRole('checkbox')).toBeDisabled();
  await expect(rowC).toHaveAttribute('title', 'At 30 fps. The ticked samples are at 25 fps.');
  await s.shot(M, 'other-rate-greyed');
  // With Case C ticked alone, every sample of the other videos is greyed.
  await d.getByRole('button', { name: 'None', exact: true }).click();
  await rowC.getByRole('checkbox').check();
  expect(await ticked(d)).toEqual(['Case C / Whole']);
  expect(await greyedOthers()).not.toContain(false);
  await expect(d.getByRole('button', { name: 'Create', exact: true })).toBeEnabled();
  await s.shot(M, 'only-30-fps');
  // Back to a sample in each video: the samples with clips of the other videos can be ticked.
  await d.getByLabel('A sample in each video').check();
  await expect(rowOf(d, 'Case A / Whole').getByRole('checkbox')).toBeEnabled();
  await expect(rowOf(d, 'Case B / Whole').getByRole('checkbox')).toBeEnabled();
  // The three videos, each at its own rate, get a sample each.
  await tickOnly(d, ['Case A / One per second', 'Case B / Whole', 'Case C / Whole']);
  await d.getByLabel('Name').fill('Each at its rate');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Sample Each at its rate created in 3 videos/)).toBeVisible();
  await M.keyboard.press('Escape');
  const eachKind = async (ds: string) => {
    const r = (await samples(mia, ds)).find((x) => x.name === 'Each at its rate');
    return [r?.sample_type, r?.keyframes?.clips];
  };
  s.note(
    `Each at its rate: A ${JSON.stringify(await eachKind(dA))}, B ${JSON.stringify(await eachKind(dB))}, C ${JSON.stringify(await eachKind(dC))}`,
  );
  expect((await eachKind(dA))[0]).toBe('reduced_fps');
  expect((await eachKind(dB))[0]).toBe('clips');
  expect(await eachKind(dC)).toEqual(['clips', [[30, 49]]]);
  s.step(
    'with a 30 fps video tagged too: for a sample in each video it is ticked along with the 25 fps videos, and "Each at its rate" is made in the 3 videos (at 1 fps in Case A, every frame in B and C); for one new dataset it is greyed while 25 fps samples are ticked, and with it ticked every sample of the other videos is greyed',
  );

  // In the editor, a manager who sees every layer chooses whose tags make the clips, for the
  // open sample only.
  await openEditor(M, wholeC);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await M.getByRole('button', { name: 'Create clips', exact: true }).click();
  const ed = M.getByRole('dialog').filter({
    has: M.getByRole('heading', { name: 'Create clips' }),
  });
  const from = ed.getByLabel('Tags from');
  await expect(from).toHaveValue('auto');
  const gives = ed.getByTestId('layer-clips');
  await expect(gives).toHaveText('your own · 1 clip, 20 frames');
  await from.selectOption('final');
  await expect(gives).toHaveText('It has no final set.');
  await expect(ed.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
  await s.shot(M, 'editor-tags-from');
  await from.selectOption('all');
  await expect(gives).toHaveText('every layer · 1 clip, 20 frames');
  await ed.getByLabel('Name').fill('From every layer');
  await ed.getByRole('button', { name: 'Create', exact: true }).click();
  const openIt = ed.getByRole('link', { name: 'Open it' });
  await expect(openIt).toBeVisible();
  const madeId = (await openIt.getAttribute('href'))!.split('/editor/')[1]!;
  const inC = await samples(mia, dC);
  expect(inC.map((r) => r.name).sort()).toEqual(['Each at its rate', 'From every layer', 'Whole']);
  const madeRow = await api<{ keyframes: { clips: number[][] }; sample_type: string }>(
    mia,
    'GET',
    `/api/samples/${madeId}`,
  );
  expect([madeRow.sample_type, madeRow.keyframes.clips]).toEqual(['clips', [[30, 49]]]);
  await ed.getByRole('button', { name: 'Close', exact: true }).last().click();
  s.step(
    'in the editor of Case C\'s "Whole", Create clips has Tags from: the default gives "your own · 1 clip, 20 frames", Final set only says it has no final set and offers no Create, and every annotator\'s tags makes "From every layer" with clip 30 to 49, in Case C only',
  );

  await closeAll(t);
});

test('samples from slice marks on CT scans, one per scan @editor', async ({ browser }) => {
  const s = new Steps('09-clips-ct', 6);
  const t = await team(browser, 'CT Clips Lab', { 'Mia Manager': 'Manager' });
  const mia = t.people.mia;
  const M = mia.page;
  const ws = await createWorkspace(mia, t.org.slug, 'Abdomen', 'ct');
  await addLabel(mia, t.org.slug, ws, 'Liver', 'shape');
  await addLabel(mia, t.org.slug, ws, 'Tumour', 'event');
  const d1 = await createDataset(mia, t.org.slug, ws, 'NIfTI scan');
  await uploadOne(mia, t.org.slug, ws, d1, TINY_CT, {}, true);
  const d2 = await createDataset(mia, t.org.slug, ws, 'DICOM scan');
  await uploadOne(
    mia,
    t.org.slug,
    ws,
    d2,
    zip(
      'clips-ct.zip',
      dicomSeries('clips-ct', { slices: 24, seed: 7 }).map((p, i) => ({
        path: p,
        name: `ct/${i}.dcm`,
      })),
    ),
    {},
    true,
  );
  await untilReady(mia, d1);
  await untilReady(mia, d2);
  const whole = await createSample(mia, t.org.slug, ws, d1, { name: 'Whole' });
  const even = await createSample(mia, t.org.slug, ws, d2, {
    name: 'Every fourth',
    kind: 'even',
    percent: 25,
  });
  const picked = (await samples(mia, d2)).find((r) => r.id === even)!.keyframes!.frames!;
  s.step(
    `2 scans (40 and 24 slices); a whole sample and one of evenly chosen slices (${picked.join(' ')})`,
  );

  await openEditor(M, whole, true);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Slice marks', exact: true }).click();
  await tagStretch(M, 10, 9, '1', 19);
  await tagStretch(M, 30, 5, '1', 35);
  await save(M);
  const marks = await clipsInEditor(M, 'Tumour slices', true);
  const clips = (await samples(mia, d1)).find((r) => r.id === marks)!.keyframes!.clips;
  expect(clips).toEqual([
    [9, 18],
    [29, 34],
  ]);
  s.step(
    'whole scan: Tumour on slices 10 to 19 and 30 to 35; Sample from slice marks stores 9 to 18 and 29 to 34',
  );

  await walkClips(M, marks, clips!, true);
  s.step('the new sample opens on slice 10, ends on 35, and E goes from 19 to 30');

  await openEditor(M, even, true);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Slice marks', exact: true }).click();
  await tagStretch(M, picked[1]! + 1, 0, '1', picked[1]! + 1);
  await save(M);
  s.step(`evenly chosen slices: Tumour on slice ${picked[1]! + 1}`);

  // One sample of each scan, each at its own rate: every slice, or evenly chosen slices.
  await M.goto(wsUrl(t.org.slug, ws));
  await workspaceAction(M, 'Samples from slice marks');
  const d = M.getByRole('dialog');
  // Nothing ticked at first; All scans ticks one sample of each scan, whatever its rate.
  const scansTicked = await tickOneOfEach(d, true);
  s.note(`ticked by All scans: ${scansTicked.join('; ')}`);
  await expect(d.getByText(/In 2 of 2 scans/)).toBeVisible();
  await tickOnly(d, ['NIfTI scan / Whole']);
  // Each row with its rate. Each scan gets its own sample, so the two scans need not be at
  // the same rate; only the samples of one scan must be (the whole scan and its sample made
  // above are both at every slice).
  await expect(rowOf(d, 'NIfTI scan / Whole')).toContainText('every slice');
  await expect(rowOf(d, 'DICOM scan / Every fourth')).toContainText('25% evenly spaced');
  await expect(rowOf(d, 'DICOM scan / Every fourth').getByRole('checkbox')).toBeEnabled();
  await rowOf(d, 'DICOM scan / Every fourth').getByRole('checkbox').check();
  await expect(d.getByText(/In 2 of 2 scans/)).toBeVisible();
  await expect(d.getByLabel('One new dataset of all the clips')).toHaveCount(0);
  await s.shot(M, 'two-scans-two-rates');
  await d.getByLabel('Name').fill('Tumour everywhere');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Sample Tumour everywhere created in 2 scans/)).toBeVisible();
  await M.keyboard.press('Escape');
  const a = (await samples(mia, d1)).find((r) => r.name === 'Tumour everywhere');
  const b = (await samples(mia, d2)).find((r) => r.name === 'Tumour everywhere');
  s.note(
    `NIfTI ${JSON.stringify(a?.keyframes?.clips)}, DICOM ${JSON.stringify(b?.keyframes?.clips)} frames ${JSON.stringify(b?.keyframes?.frames)}`,
  );
  expect(a?.keyframes?.clips).toEqual([
    [9, 18],
    [29, 34],
  ]);
  expect(b?.keyframes?.clips).toEqual([[picked[1], picked[2]! - 1]]);
  // At the rate of its sample: the evenly chosen slice in the range.
  expect([b?.sample_type, b?.keyframes?.frames]).toEqual(['keyframes', [picked[1]]]);
  s.step(
    'workspace Samples from slice marks: the whole scan and the scan of evenly chosen slices are ticked together and each gets its sample; the evenly chosen slice stands for the slices up to the next one, and the new sample keeps that one slice',
  );

  // Like any sample of evenly chosen slices, it shows its whole range with its slice marked.
  await walkClips(M, b!.id, b!.keyframes!.clips!, true);
  s.step("the DICOM scan's new sample opens on its slice range, its chosen slice first");

  await closeAll(t);
});
