// Workflow 22: clips start fresh. Anna and Ben annotate a video, Rita and Carl review it; Carl
// annotates a second video. Each annotator tags Smoke and draws a box, and Anna marks her work
// complete. From the workspace page the manager makes a sample of the clips in each video, then
// one new dataset joining them. The new samples have everyone's annotations but nobody assigned
// and are pending: an annotator cannot open them until the manager assigns people again. Then it
// is as on any sample: each annotator sees only their own work, on screen and through the API,
// and the manager and the reviewer see everyone's.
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
  drawBoxOnVideo,
  goTo,
  openEditor,
  sampleAction,
  samples,
  save,
  tagStretch,
  send,
  team,
  tickOnly,
  untilReady,
  uploadOne,
  workspaceAction,
  wsUrl,
  type Person,
} from './helpers';
import { twoObjects, video } from './media';

const SIZE = { width: 640, height: 360 };

interface SampleInfo {
  status: string;
  assignments: { user_id: string; role: string; completed_at: string | null }[];
}

/** The number of objects the editor lists on the frame shown. */
const objectsHere = async (page: Page) => {
  const c = page.getByTestId('frame-object-count');
  return (await c.isVisible().catch(() => false)) ? Number((await c.innerText()).trim() || '0') : 0;
};

/** Tags Smoke from `from` for 20 frames and draws a Grasper box on `box`, then saves. */
async function annotate(page: Page, sampleId: string, from: number, box: number, x: number) {
  await openEditor(page, sampleId);
  await answerStatusPrompt(page, 'Start Working');
  await page.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(page, from, 19, '1', from + 19);
  await save(page);
  await page.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(page, box);
  await drawBoxOnVideo(page, '1', { x, y: 100 }, { x: x + 100, y: 200 }, SIZE);
  await save(page);
}

test('clips start with nobody assigned, and once people are assigned each sees as on any sample @editor', async ({
  browser,
}) => {
  const s = new Steps('22-clips-people', 9);
  const t = await team(browser, 'Clips People Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
    'Ben Annotator': 'Annotator',
    'Rita Reviewer': 'Annotator',
    'Carl Both': 'Annotator',
  });
  const { mia, anna, ben, rita, carl } = t.people;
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
  const wholeA = await createSample(mia, t.org.slug, ws, dA, { name: 'Whole' });
  const wholeB = await createSample(mia, t.org.slug, ws, dB, { name: 'Whole' });
  for (const p of [anna, ben]) await assign(mia, t.org.slug, ws, dA, 'Whole', p, 'annotator');
  for (const p of [rita, carl]) await assign(mia, t.org.slug, ws, dA, 'Whole', p, 'reviewer');
  await assign(mia, t.org.slug, ws, dB, 'Whole', carl, 'annotator');
  s.step(
    'Case A: Anna and Ben annotate, Rita and Carl review; Case B: Carl annotates (assigned on the dataset pages)',
  );

  await annotate(anna.page, wholeA, 10, 15, 100);
  await annotate(ben.page, wholeA, 100, 105, 300);
  await annotate(carl.page, wholeB, 30, 35, 200);
  expect(new Set((await annotations(anna, wholeA)).map((a) => a.created_by_id))).toEqual(
    new Set([anna.id]),
  );
  const annaDone = await sampleAction(anna.page, 'Mark Complete');
  s.note(`Anna, after Mark Complete: ${annaDone.slice(0, 120)}`);
  const before = await api<SampleInfo>(mia, 'GET', `/api/samples/${wholeA}`);
  expect(before.assignments.find((a) => a.user_id === anna.id)?.completed_at).not.toBeNull();
  s.step(
    `Smoke and a Grasper box each: Anna on 10 to 29 (box on 15), Ben on 100 to 119 (box on 105), Carl in Case B on 30 to 49 (box on 35); Anna marked complete (Case A is ${before.status})`,
  );

  // A sample of the clips in each video, from every annotator's tags.
  await M.goto(wsUrl(t.org.slug, ws));
  await workspaceAction(M, 'Create clips');
  const d = M.getByRole('dialog');
  await d.getByLabel('Tags from').selectOption('all');
  await tickOnly(d, ['Case A / Whole', 'Case B / Whole']);
  await d.getByLabel('Name').fill('Smoke clips');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Sample Smoke clips created in 2 videos/)).toBeVisible();
  await M.keyboard.press('Escape');
  const clipsA = (await samples(mia, dA)).find((r) => r.name === 'Smoke clips')!;
  const clipsB = (await samples(mia, dB)).find((r) => r.name === 'Smoke clips')!;
  expect(clipsA.keyframes?.clips).toEqual([
    [10, 29],
    [100, 119],
  ]);
  expect(clipsB.keyframes?.clips).toEqual([[30, 49]]);
  const infoA = await api<SampleInfo>(mia, 'GET', `/api/samples/${clipsA.id}`);
  const infoB = await api<SampleInfo>(mia, 'GET', `/api/samples/${clipsB.id}`);
  expect([infoA.assignments, infoA.status]).toEqual([[], 'pending']);
  expect([infoB.assignments, infoB.status]).toEqual([[], 'pending']);
  expect((await annotations(mia, clipsA.id)).length).toBe(4);
  // Not assigned, Anna cannot open it, though she annotated its source.
  const shut = await send(anna, 'GET', `/api/annotations?sample_id=${clipsA.id}`);
  expect([403, 404]).toContain(shut.status());
  s.step(
    `"Smoke clips" in each video, with the 4 annotations of Case A in its clips: nobody assigned, pending; Anna, not on it, is refused (${shut.status()})`,
  );

  // The manager assigns people, on the dataset page as for any sample.
  for (const p of [anna, ben]) await assign(mia, t.org.slug, ws, dA, 'Smoke clips', p, 'annotator');
  await assign(mia, t.org.slug, ws, dA, 'Smoke clips', rita, 'reviewer');
  s.step(
    'the manager made Anna and Ben annotators of Case A\'s "Smoke clips" and Rita its reviewer',
  );

  // Who sees what in Case A's clips, by the API.
  const authors = async (p: Person, id: string) =>
    [...new Set((await annotations(p, id)).map((a) => a.created_by_id))].sort();
  expect(await authors(anna, clipsA.id)).toEqual([anna.id]);
  expect(await authors(ben, clipsA.id)).toEqual([ben.id]);
  for (const p of [mia, rita])
    expect(await authors(p, clipsA.id), p.fullName).toEqual([anna.id, ben.id].sort());
  s.step(
    "Case A's clips by the API: Anna gets only her 2 annotations, Ben only his; Mia and Rita get all 4",
  );

  // And on screen: each annotator's box only, and the clip marks.
  await openEditor(anna.page, clipsA.id);
  await answerStatusPrompt(anna.page, 'Start Working');
  await expect(anna.page.getByTestId('clip-counter')).toHaveText(/Clip 1 of 2/);
  await goTo(anna.page, 15);
  expect(await objectsHere(anna.page)).toBe(1);
  await goTo(anna.page, 105);
  await expect(anna.page.getByTestId('clip-counter')).toHaveText(/Clip 2 of 2/);
  expect(await objectsHere(anna.page)).toBe(0);
  await s.shot(anna.page, 'anna-clips');
  await openEditor(ben.page, clipsA.id);
  await answerStatusPrompt(ben.page, 'Start Working');
  await goTo(ben.page, 105);
  expect(await objectsHere(ben.page)).toBe(1);
  await goTo(ben.page, 15);
  expect(await objectsHere(ben.page)).toBe(0);
  s.step(
    'in the editor Anna sees her box on 15 and none on 105 (clip 2 of 2), Ben his on 105 and none on 15',
  );

  // One new dataset joining the clips of both videos.
  await M.goto(wsUrl(t.org.slug, ws));
  await workspaceAction(M, 'Create clips');
  await d.getByLabel('Tags from').selectOption('all');
  await tickOnly(d, ['Case A / Whole', 'Case B / Whole']);
  await d.getByLabel('One new dataset of all the clips').check();
  await d.getByLabel('Name').fill('Smoke joined');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Dataset Smoke joined created from 3 clips of 2 videos/)).toBeVisible();
  await d.getByRole('link', { name: 'Open dataset' }).click();
  await expect(M).toHaveURL(/\/ds\//);
  const joinedId = M.url().split('/ds/')[1]!.split(/[?#]/)[0]!;
  await untilReady(mia, joinedId);
  const joined = (await samples(mia, joinedId))[0]!;
  const infoJ = await api<SampleInfo>(mia, 'GET', `/api/samples/${joined.id}`);
  expect([infoJ.assignments, infoJ.status]).toEqual([[], 'pending']);
  const shutJ = await send(carl, 'GET', `/api/annotations?sample_id=${joined.id}`);
  expect([403, 404]).toContain(shutJ.status());
  for (const p of [anna, ben, carl])
    await assign(mia, t.org.slug, ws, joinedId, 'Full video', p, 'annotator');
  await assign(mia, t.org.slug, ws, joinedId, 'Full video', rita, 'reviewer');
  s.step(
    `the joined dataset's "Full video": nobody assigned, pending, Carl refused (${shutJ.status()}); the manager made Anna, Ben and Carl annotators and Rita reviewer`,
  );

  // Clips at 0 to 19 (Case A 10 to 29), 20 to 39 (Case A 100 to 119), 40 to 59 (Case B 30 to 49).
  expect(await authors(anna, joined.id)).toEqual([anna.id]);
  expect(await authors(carl, joined.id)).toEqual([carl.id]);
  expect(await authors(rita, joined.id)).toEqual([anna.id, ben.id, carl.id].sort());
  const carlFrames = (await annotations(carl, joined.id)).map((a) => a.frame_number).sort();
  expect(carlFrames).toEqual([40, 45]);
  s.step(
    "by the API Anna gets only her annotations in the joined video, Carl only his (tag from 40, box on 45), Rita everyone's",
  );

  await openEditor(carl.page, joined.id);
  await answerStatusPrompt(carl.page, 'Start Working');
  await goTo(carl.page, 45);
  await expect(carl.page.getByTestId('clip-counter')).toHaveText(/Clip 3 of 3/);
  await expect(carl.page.getByTestId('clip-source')).toHaveText('· Case B');
  expect(await objectsHere(carl.page)).toBe(1);
  await goTo(carl.page, 5);
  expect(await objectsHere(carl.page)).toBe(0);
  await s.shot(carl.page, 'carl-joined');
  await openEditor(anna.page, joined.id);
  await answerStatusPrompt(anna.page, 'Start Working');
  await goTo(anna.page, 5);
  expect(await objectsHere(anna.page)).toBe(1);
  await goTo(anna.page, 25);
  expect(await objectsHere(anna.page)).toBe(0);
  s.step(
    "in the editor Carl sees his box on 45 (clip 3 of 3, from Case B) and not Anna's on 5; Anna sees hers on 5 and not Ben's on 25",
  );

  await closeAll(t);
});
