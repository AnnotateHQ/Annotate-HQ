// Workflow 17: the picture on screen is the frame the editor names. Each picture of the test
// videos carries its own number in a band of black and white blocks, read from the video
// element the editor shows, and compared with the frame counter: after Home and End, a typed
// frame, Q and E, the arrows, playback, a reload, in every kind of sample, in a video brought
// down to 10 fps at upload, in a sample of clips and in a video joined from clips. A box drawn
// on a picture is stored on that picture's frame.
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
  openEditor,
  samples,
  save,
  shownFrame,
  tagStretch,
  team,
  untilReady,
  uploadOne,
  tickOneOfEach,
  tickOnly,
  workspaceAction,
  wsUrl,
  type DatasetRow,
} from './helpers';
import { codedVideo } from './media';

const SIZE = { width: 1280, height: 720 };
/** The pictures of video B are numbered from this one. */
const B_FIRST = 5000;

/**
 * Waits until the picture shown carries the number `expected` gives for the frame on the
 * counter (a seek takes a moment); fails with both when it does not within 5 s.
 */
async function sameFrame(page: Page, expected: (frame: number) => number, seen: string[]) {
  let last = '';
  await expect
    .poll(
      async () => {
        const f = await frameNow(page);
        const p = await shownFrame(page);
        last = `frame ${f}, picture ${p}`;
        return p === expected(f) ? 'same' : last;
      },
      { timeout: 5000, intervals: [100, 200, 300] },
    )
    .toBe('same');
  seen.push(last.replace(/^frame (\d+), picture (\d+)$/, '$1:$2'));
}

async function closeDialog(page: Page) {
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /Close|Done/ })
    .first()
    .click()
    .catch(() => page.keyboard.press('Escape'));
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

async function press(page: Page, key: string, times = 1) {
  for (let i = 0; i < times; i++) await page.keyboard.press(key);
  await expect(page.getByText(/^Loading frame/)).toHaveCount(0, { timeout: 30_000 });
}

test('the picture on screen is the frame the editor names @editor', async ({ browser }) => {
  test.setTimeout(60 * 60_000);
  const s = new Steps('17-right-picture', 12);
  const A = codedVideo('coded-a', { width: 1280, height: 720, fps: 30, seconds: 120 });
  const B = codedVideo('coded-b', {
    width: 1280,
    height: 720,
    fps: 30,
    seconds: 20,
    first: B_FIRST,
  });
  const t = await team(browser, 'Frame Lab', { 'Mia Manager': 'Manager' });
  const mia = t.people.mia;
  const M = mia.page;
  const ws = await createWorkspace(mia, t.org.slug, 'Pictures', 'video');
  await addLabel(mia, t.org.slug, ws, 'Grasper', 'shape');
  await addLabel(mia, t.org.slug, ws, 'Smoke', 'event');
  const dA = await createDataset(mia, t.org.slug, ws, 'Case A');
  await uploadOne(mia, t.org.slug, ws, dA, A);
  const dA10 = await createDataset(mia, t.org.slug, ws, 'Case A at 10 fps');
  await uploadOne(mia, t.org.slug, ws, dA10, A, { fps: 10 });
  const dB = await createDataset(mia, t.org.slug, ws, 'Case B');
  await uploadOne(mia, t.org.slug, ws, dB, B);
  const a = await untilReady(mia, dA, 20);
  const a10 = await untilReady(mia, dA10, 20);
  const b = await untilReady(mia, dB, 20);
  s.note(
    `A ${a.frame_count} frames at ${a.fps} fps; A at 10 fps ${a10.frame_count} at ${a10.fps}; B ${b.frame_count} at ${b.fps}`,
  );
  expect([a.frame_count, a.fps, a10.frame_count, a10.fps, b.frame_count, b.fps]).toEqual([
    3600, 30, 1200, 10, 600, 30,
  ]);
  const whole = await createSample(mia, t.org.slug, ws, dA, { name: 'Whole' });
  const range = await createSample(mia, t.org.slug, ws, dA, {
    name: 'Middle',
    kind: 'range',
    start: 1000,
    end: 1999,
  });
  const five = await createSample(mia, t.org.slug, ws, dA, {
    name: 'Five fps',
    kind: 'reduced',
    fps: 5,
  });
  const even = await createSample(mia, t.org.slug, ws, dA, {
    name: 'Even',
    kind: 'even',
    percent: 1,
  });
  const random = await createSample(mia, t.org.slug, ws, dA, {
    name: 'Random',
    kind: 'random',
    percent: 1,
  });
  const ten = await createSample(mia, t.org.slug, ws, dA10, { name: 'Whole' });
  const wholeB = await createSample(mia, t.org.slug, ws, dB, { name: 'Whole' });
  s.step(
    'a 2-minute video (3600 frames at 30 fps), the same uploaded at 10 fps, and a second video; samples: whole, frames 1000 to 1999, 5 fps, 1% evenly spaced, 1% random',
  );

  // The whole video.
  const own = (f: number) => f;
  const seen: string[] = [];
  await openEditor(M, whole);
  await answerStatusPrompt(M);
  await sameFrame(M, own, seen);
  await press(M, 'End');
  expect(await frameNow(M)).toBe(3599);
  await sameFrame(M, own, seen);
  await press(M, 'Home');
  await sameFrame(M, own, seen);
  for (const n of [1234, 17, 3598, 2999, 3000, 1]) {
    await goTo(M, n);
    await sameFrame(M, own, seen);
  }
  await goTo(M, 1234);
  await press(M, 'e', 3);
  expect(await frameNow(M)).toBe(1237);
  await sameFrame(M, own, seen);
  await press(M, 'q');
  await sameFrame(M, own, seen);
  await press(M, 'ArrowRight', 2);
  expect(await frameNow(M)).toBe(1238);
  await sameFrame(M, own, seen);
  await press(M, 'ArrowLeft', 5);
  await sameFrame(M, own, seen);
  s.note(`frame:picture ${seen.join(' ')}`);
  s.step(
    'whole video: Home, End, typed frames (1234, 17, 3598, 2999, 3000, 1), E, Q and the arrows each show the picture of the frame on the counter',
  );

  // Playback: paused, the picture is the counter's frame.
  const played: string[] = [];
  for (const ms of [1500, 700, 2300]) {
    await M.keyboard.press('Space');
    await M.waitForTimeout(ms);
    await M.keyboard.press('Space');
    await M.waitForTimeout(300);
    await sameFrame(M, own, played);
  }
  s.note(`after pauses: ${played.join(' ')}`);
  s.step('played and paused three times: the picture stopped on is the frame on the counter');

  // A box on 2345 is stored on 2345 and shown there after a reload.
  await M.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(M, 2345);
  await sameFrame(M, own, []);
  await drawBoxOnVideo(M, '1', { x: 400, y: 300 }, { x: 600, y: 450 }, SIZE);
  await save(M);
  const boxes = (await annotations(mia, whole)).filter((r) => r.annotation_type === 'bounding_box');
  expect(boxes.map((r) => r.frame_number)).toEqual([2345]);
  await M.reload();
  await expect(M.getByTestId('annotation-canvas')).toBeVisible({ timeout: 60_000 });
  await answerStatusPrompt(M);
  await goTo(M, 100);
  await press(M, 'd');
  expect(await frameNow(M)).toBe(2345);
  await sameFrame(M, own, []);
  s.step(
    'a box drawn on the picture of frame 2345 is stored on 2345; after a reload, D finds it there, on that picture',
  );

  // The other kinds of sample of the same video.
  const walk = async (
    id: string,
    keys: string[],
    expected: (f: number) => number = own,
    typed: number[] = [],
  ) => {
    const out: string[] = [];
    await openEditor(M, id);
    await answerStatusPrompt(M);
    await press(M, 'Home');
    await sameFrame(M, expected, out);
    for (const k of keys) {
      await press(M, k);
      await sameFrame(M, expected, out);
    }
    for (const n of typed) {
      await goTo(M, n);
      await sameFrame(M, expected, out);
    }
    await press(M, 'End');
    await sameFrame(M, expected, out);
    return out;
  };
  const r = await walk(range, ['e', 'e', 'q'], own, [1500, 1999, 1000]);
  expect(r[0]!.startsWith('1000:')).toBe(true);
  expect(r.at(-1)!.startsWith('1999:')).toBe(true);
  s.note(`frames 1000 to 1999: ${r.join(' ')}`);
  s.step(
    'frames 1000 to 1999: Home is 1000, End 1999, and every step shows the frame on the counter',
  );

  const f = await walk(five, ['e', 'e', 'e', 'q']);
  expect(f.slice(0, 4).map((x) => Number(x.split(':')[0]))).toEqual([0, 6, 12, 18]);
  s.note(`5 fps: ${f.join(' ')}`);
  s.step('5 fps: E steps 0, 6, 12, 18, each on its own picture; End too');

  const e = await walk(even, ['d', 'd', 'd', 'a']);
  const rn = await walk(random, ['d', 'd', 'd', 'a']);
  s.note(`1% evenly spaced: ${e.join(' ')}; 1% random: ${rn.join(' ')}`);
  s.step(
    '1% evenly spaced and 1% random: D and A move between the chosen frames, each on its own picture',
  );

  // Brought down to 10 fps at upload: frame n of the stream is frame 3n of the file.
  const t10 = await walk(ten, ['e', 'e', 'q'], (n) => 3 * n, [400, 1199, 7]);
  s.note(`10 fps (picture = 3 x frame): ${t10.join(' ')}`);
  s.step('the video uploaded at 10 fps: each frame n shows the picture of frame 3n of the file');

  // Video B, and Smoke tagged on A and B for clips.
  const tB = await walk(wholeB, ['e', 'q'], (n) => n + B_FIRST, [300]);
  s.note(`B (picture = frame + ${B_FIRST}): ${tB.join(' ')}`);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 100, 29, '1', 129);
  await save(M);
  await openEditor(M, whole);
  await answerStatusPrompt(M);
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 600, 59, '1', 659);
  await tagStretch(M, 3000, 29, '1', 3029);
  await save(M);
  s.step(
    'video B shows its own pictures; Smoke tagged on A (600 to 659, 3000 to 3029) and on B (100 to 129)',
  );

  // A sample of clips in each video, from the workspace page.
  await M.goto(wsUrl(t.org.slug, ws));
  await workspaceAction(M, 'Create clips');
  const d = M.getByRole('dialog');
  await tickOneOfEach(d);
  await expect(d.getByText(/In 2 of 3 videos/)).toBeVisible();
  await d.getByLabel('Name').fill('Smoke clips');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Sample Smoke clips created in 2 videos/)).toBeVisible();
  await closeDialog(M);
  const clipsA = (await samples(mia, dA)).find((x) => x.name === 'Smoke clips')!;
  expect(clipsA.keyframes?.clips).toEqual([
    [600, 659],
    [3000, 3029],
  ]);
  const c: string[] = [];
  await openEditor(M, clipsA.id);
  await answerStatusPrompt(M);
  await press(M, 'Home');
  await sameFrame(M, own, c);
  await goTo(M, 659);
  await sameFrame(M, own, c);
  await press(M, 'e');
  expect(await frameNow(M)).toBe(3000);
  await sameFrame(M, own, c);
  await press(M, 'End');
  await sameFrame(M, own, c);
  s.note(`clips: ${c.join(' ')}`);
  s.step(
    'the sample of clips: Home on 600, E from 659 to the next clip at 3000, End on 3029, each on its own picture',
  );

  // One new dataset joining the clips: its frames show the pictures of the clips.
  await M.goto(wsUrl(t.org.slug, ws));
  await workspaceAction(M, 'Create clips');
  await d.getByLabel('One new dataset of all the clips').check();
  // One sample of each of the two videos (their new samples of clips hold the same tags).
  await tickOnly(d, ['Case A / Whole', 'Case B / Whole']);
  await d.getByLabel('Name').fill('Joined');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Dataset Joined created from 3 clips of 2 videos/)).toBeVisible();
  await d.getByRole('link', { name: 'Open dataset' }).click();
  await expect(M).toHaveURL(/\/ds\//);
  const joinedId = M.url().split('/ds/')[1]!.split(/[?#]/)[0]!;
  await untilReady(mia, joinedId);
  type Joined = DatasetRow & {
    made_from?: { parts: { dataset_name: string; first: number; at: number; frames: number }[] };
  };
  const parts = (await api<Joined>(mia, 'GET', `/api/datasets/${joinedId}`)).made_from!.parts;
  expect(parts.map((p) => [p.dataset_name, p.first, p.at, p.frames])).toEqual([
    ['Case A', 600, 0, 60],
    ['Case A', 3000, 60, 30],
    ['Case B', 100, 90, 30],
  ]);
  const source = (k: number) => {
    const p = parts.find((x) => x.at <= k && k < x.at + x.frames)!;
    return (p.dataset_name === 'Case B' ? B_FIRST : 0) + p.first + k - p.at;
  };
  const full = (await samples(mia, joinedId)).find((x) => x.name === 'Full video')!;
  const j = await walk(full.id, ['e', 'e'], source, [59, 60, 89, 90, 100]);
  s.note(`joined (frame:picture): ${j.join(' ')}`);
  s.step(
    'the video joined from the 3 clips: each of its frames shows the picture of its clip, across both joins',
  );
  s.step('done');
  await closeAll(t);
});
