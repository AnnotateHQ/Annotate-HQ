// Workflow 6: three annotators work on the same video sample at the same time with the AI.
// They use AI Segment at the same moment; Anna tracks one label, and only that label is locked,
// only for her: she still uses the other label, an event and a text, and saves. Ben is not
// locked by her run and tracks every label, which greys out his shape tools. Cara's AI Segment
// clicks pause their runs. A second run of Anna's is refused. After the runs the locks are gone,
// the tracked shapes follow the objects, Cara stops and resumes a run, and a manager can stop
// anyone's run.
import { test, expect, type Page } from '@playwright/test';
import {
  LOCK_ICON,
  Steps,
  TRACKED_LOCKED,
  aiSegment,
  annotations,
  answerStatusPrompt,
  api,
  assign,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  addLabel,
  drawBoxOnVideo,
  goTo,
  inSpace,
  labels,
  openEditor,
  save,
  send,
  tagStretch,
  team,
  toasts,
  tracking,
  untilReady,
  uploadOne,
  videoPoint,
  type Person,
  type TrackRun,
} from './helpers';
import { GREEN_BOX, boxOf, iou, squareAt, twoObjects } from './media';

const SECONDS = 12;
const FPS = 25;
const FRAMES = SECONDS * FPS;
const SIZE = { width: 640, height: 360 };
const square = (f: number) => squareAt(f, SECONDS, FPS);
/** The square, in the space shapes are stored in. */
const stored = (f: number) => inSpace(square(f), SIZE);
const centre = (b: { x: number; y: number; width: number; height: number }) => ({
  x: b.x + b.width / 2,
  y: b.y + b.height / 2,
});

/** The lock icons next to a label, in the editor's Labels tab. */
async function locksInLabelsTab(page: Page, labelName: string): Promise<number> {
  await page.getByRole('button', { name: 'Labels', exact: true }).click();
  const row = page
    .locator('div.cursor-pointer')
    .filter({ hasText: new RegExp(`\\d\\.\\s*${labelName}`) });
  await expect(row.first()).toBeVisible();
  const n = await row.first().getByRole('img', { name: LOCK_ICON }).count();
  await page
    .getByRole('button', { name: /^Objects/ })
    .first()
    .click();
  return n;
}
async function startTrack(page: Page, label: string | null) {
  await goTo(page, 0);
  await page.getByRole('button', { name: 'Track', exact: true }).first().click();
  if (label) await page.getByRole('combobox', { name: /^Label/ }).selectOption({ label });
  const go = page.getByRole('button', { name: /^Track from/ });
  await expect(go).toBeEnabled();
  await go.click();
}
async function runOf(p: Person, sampleId: string): Promise<TrackRun | undefined> {
  return (await tracking(p, sampleId)).runs.find((r) => r.created_by_id === p.id);
}

test('three annotators use the AI on one sample at the same time @editor', async ({ browser }) => {
  const s = new Steps('06-ai-together', 16);
  const t = await team(browser, 'AI Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
    'Ben Annotator': 'Annotator',
    'Cara Annotator': 'Annotator',
  });
  const { mia, anna, ben, cara } = t.people;
  const ws = await createWorkspace(mia, t.org.slug, 'Laparoscopy', 'video');
  await addLabel(mia, t.org.slug, ws, 'Grasper', 'shape');
  await addLabel(mia, t.org.slug, ws, 'Gallbladder', 'shape');
  await addLabel(mia, t.org.slug, ws, 'Bleeding', 'event');
  await addLabel(mia, t.org.slug, ws, 'Finding', 'text');
  const L = Object.fromEntries((await labels(mia, ws)).map((l) => [l.name, l.id]));
  const ds = await createDataset(mia, t.org.slug, ws, 'Case 1');
  await uploadOne(mia, t.org.slug, ws, ds, twoObjects('two-objects', SECONDS, FPS));
  await untilReady(mia, ds);
  const sample = await createSample(mia, t.org.slug, ws, ds, { name: 'Whole case' });
  for (const p of [anna, ben, cara])
    await assign(mia, t.org.slug, ws, ds, 'Whole case', p, 'annotator');
  s.step(
    `a manager set up the workspace, uploaded a ${FRAMES}-frame video and assigned Anna, Ben and Cara to one sample`,
  );

  const A = anna.page,
    B = ben.page,
    C = cara.page;
  await Promise.all([A, B, C].map((p) => openEditor(p, sample)));
  for (const p of [A, B, C]) await answerStatusPrompt(p, 'Start Working');
  s.step('all three opened the sample at the same time');

  // AI Segment on the square, by all three at the same moment.
  const at0 = centre(square(0));
  const pts = await Promise.all([A, B, C].map((p) => videoPoint(p, at0.x, at0.y, SIZE)));
  const ms = await Promise.all([A, B, C].map((p, i) => aiSegment(p, '1', pts[i]!)));
  await aiSegment(A, '2', await videoPoint(A, centre(GREEN_BOX).x, centre(GREEN_BOX).y, SIZE));
  for (const p of [A, B, C]) await save(p);
  for (const p of [anna, ben, cara]) {
    const mine = (await annotations(p, sample)).filter(
      (a) => a.created_by_id === p.id && a.label_id === L.Grasper,
    );
    expect(mine, p.fullName).toHaveLength(1);
    expect(
      iou(boxOf(mine[0]!.geometry.points!), stored(0)),
      `${p.fullName}'s outline`,
    ).toBeGreaterThan(0.7);
  }
  s.step(
    `AI Segment by all three at once on the square: 3 outlines, each person's own (${ms.map((m) => `${(m / 1000).toFixed(1)} s`).join(', ')}); Anna also outlined the green box`,
  );

  // Anna tracks Grasper only.
  await startTrack(A, 'Grasper');
  const strip = A.getByText(TRACKED_LOCKED, { exact: true });
  await expect(strip).toBeVisible({ timeout: 30_000 });
  expect(await strip.getAttribute('title')).toBe('Locked: Grasper');
  await expect(A.getByText(`${TRACKED_LOCKED}. Other labels can be used.`)).toBeVisible();
  expect([await locksInLabelsTab(A, 'Grasper'), await locksInLabelsTab(A, 'Gallbladder')]).toEqual([
    1, 0,
  ]);
  await s.shot(A, 'anna-run-locks-grasper');
  s.step(
    'Anna started Track on Grasper: the strip says tracked labels are locked (hover: Grasper); a lock next to Grasper only',
  );

  // Cara uses AI Segment again and again while the runs go; their runs pause.
  let caraOn = true;
  let caraClicks = 0;
  const caraLoop = (async () => {
    const until = Date.now() + 40_000;
    while (caraOn && Date.now() < until) {
      const f = 10 + (caraClicks % 5) * 20;
      await goTo(C, f);
      const c = centre(square(f));
      await aiSegment(C, '1', await videoPoint(C, c.x, c.y, SIZE));
      caraClicks++;
      await C.waitForTimeout(2500);
    }
  })();

  // Grasper is refused to Anna: AI Segment goes back to Select, a box is not made.
  const before = (await annotations(anna, sample)).length;
  await A.keyboard.press('Escape');
  await A.waitForTimeout(3200);
  await A.keyboard.press('3');
  await A.keyboard.press('1');
  await expect.poll(() => toasts(A)).toContain('tracked labels are locked until it ends');
  await A.waitForTimeout(3200);
  await drawBoxOnVideo(A, '1', { x: 300, y: 40 }, { x: 360, y: 90 }, SIZE);
  await A.waitForTimeout(800);
  expect(await A.getByText('Unsaved').count()).toBe(0);
  expect((await annotations(anna, sample)).length).toBe(before);
  s.step(
    'Anna cannot use Grasper during her run: AI Segment and Rectangle with it are refused with the reason',
  );

  // Everything else works for Anna, and saves.
  await goTo(A, 100);
  await aiSegment(A, '2', await videoPoint(A, centre(GREEN_BOX).x, centre(GREEN_BOX).y, SIZE));
  await A.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(A, 120, 4, '1', 124);
  await expect(A.getByText(/Tagged 5 frames \(120–124\)/)).toBeVisible();
  await A.getByRole('button', { name: 'Text', exact: true }).click();
  const textBar = A.getByRole('region', { name: 'Text' });
  await expect(textBar.getByRole('textbox')).toBeEditable();
  await A.keyboard.type('Smoke after the clip');
  await A.keyboard.press('Enter');
  await A.getByRole('button', { name: 'Shapes', exact: true }).click();
  await save(A);
  const annaRows = await annotations(anna, sample);
  expect(
    annaRows.filter((a) => a.label_id === L.Gallbladder && a.frame_number === 100),
  ).toHaveLength(1);
  expect(annaRows.filter((a) => a.label_id === L.Bleeding)).toHaveLength(1);
  expect(annaRows.some((a) => a.geometry.text === 'Smoke after the clip')).toBe(true);
  s.step(
    'during her run Anna outlined the green box (Gallbladder), tagged Bleeding on 5 frames, wrote a text and saved',
  );

  // Ben is not locked by Anna's run, and, working blind, is not told of it. The manager is.
  const benSees = await tracking(ben, sample);
  expect(benSees.runs.filter((r) => r.created_by_id !== ben.id)).toEqual([]);
  await B.getByRole('button', { name: 'Track', exact: true }).first().click();
  await expect(B.getByRole('button', { name: /^Track from/ })).toBeVisible();
  await expect(B.getByText(/is tracking this sample|are tracking this sample/)).toHaveCount(0);
  await B.keyboard.press('Escape');
  expect(await locksInLabelsTab(B, 'Grasper')).toBe(0);
  await openEditor(mia.page, sample);
  await answerStatusPrompt(mia.page);
  await mia.page.getByRole('button', { name: 'Track', exact: true }).first().click();
  await expect(mia.page.getByText('Someone else is tracking this sample.')).toBeVisible({
    timeout: 30_000,
  });
  await s.shot(mia.page, 'manager-sees-tracking');
  await goTo(B, 50);
  const s50 = square(50);
  await drawBoxOnVideo(
    B,
    '1',
    { x: s50.x - 4, y: s50.y - 4 },
    { x: s50.x + s50.width + 4, y: s50.y + s50.height + 4 },
    SIZE,
  );
  await save(B);
  expect(
    (await annotations(ben, sample)).filter(
      (a) => a.created_by_id === ben.id && a.frame_number === 50,
    ),
  ).toHaveLength(1);
  s.step(
    "Ben is not locked and not told of Anna's run (blind); the manager's Track panel says someone else is tracking; Ben drew a Grasper box on frame 50 and saved",
  );

  // Ben tracks every label: his shape tools are greyed out, events still work.
  await startTrack(B, null);
  await expect(
    B.getByText(/Shapes cannot be used until it ends\. Events and Text can be used\./),
  ).toBeVisible({ timeout: 30_000 });
  await expect(
    B.getByRole('button', { name: /^Rectangle: Your Track run is going/ }),
  ).toBeDisabled();
  await expect(
    B.getByRole('button', { name: /^AI Segment \(SAM2\): Your Track run is going/ }),
  ).toBeDisabled();
  await B.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(B, 200, 2, '1', 202);
  await expect(B.getByText(/Tagged 3 frames \(200–202\)/)).toBeVisible();
  await save(B);
  await B.getByRole('button', { name: 'Shapes', exact: true }).click();
  await s.shot(B, 'ben-run-every-label');
  s.step(
    'Ben tracks every label: Rectangle and AI Segment are greyed out with the reason; he tagged an event and saved',
  );

  // A second run of Anna's is refused while hers goes.
  const second = await send(anna, 'POST', '/api/tracking/runs', { sample_id: sample });
  expect(second.status()).toBe(409);
  expect(await second.text()).toContain(
    'You already have tracking running on this sample. Stop it first.',
  );
  s.step(
    'a second Track run by Anna is refused: "You already have tracking running on this sample. Stop it first."',
  );

  // Cara's clicks pause the runs: Anna's top bar says so.
  const paused = A.getByText(/^Your tracking is paused/).first();
  await expect(paused).toBeVisible({ timeout: 90_000 });
  const pausedText = await paused.innerText();
  caraOn = false;
  await caraLoop;
  s.step(
    `while Cara used AI Segment (${caraClicks} clicks), Anna's bar said: "${pausedText.replace(/\n+/g, ' ')}"`,
  );

  // Both runs end; the locks go.
  for (const p of [anna, ben]) {
    await expect
      .poll(async () => (await runOf(p, sample))?.status, {
        timeout: 15 * 60_000,
        intervals: [3000],
      })
      .toBe('done');
  }
  await expect(A.getByText(TRACKED_LOCKED, { exact: true })).toHaveCount(0, { timeout: 30_000 });
  expect(await locksInLabelsTab(A, 'Grasper')).toBe(0);
  await expect(B.getByRole('button', { name: 'Rectangle (2)' })).toBeEnabled();
  s.step("both runs finished; Anna's lock and strip are gone; Ben's shape tools are back");

  // Anna adds her tracked Grasper to her annotations: it follows the square.
  await A.getByRole('button', { name: 'Track', exact: true }).first().click();
  await A.getByRole('button', { name: /^Add .* to my annotations$/ })
    .first()
    .click();
  await expect
    .poll(
      async () => (await annotations(anna, sample)).filter((a) => a.label_id === L.Grasper).length,
      { timeout: 60_000 },
    )
    .toBeGreaterThan(FRAMES * 0.9);
  const grasper = (await annotations(anna, sample)).filter((a) => a.label_id === L.Grasper);
  const fits = [30, 90, 150, 210, 270].map((f) => {
    const a = grasper.find((x) => x.frame_number === f);
    return a ? iou(boxOf(a.geometry.points!), stored(f)) : 0;
  });
  s.note(
    `Anna's tracked Grasper vs the square, frames 30 to 270: ${fits.map((v) => v.toFixed(2)).join(', ')}`,
  );
  for (const v of fits) expect(v).toBeGreaterThan(0.6);
  expect(grasper.every((a) => a.created_by_id === anna.id)).toBe(true);
  s.step(
    `Anna added her tracked Grasper: ${grasper.length} frames, following the square (overlap ${Math.min(...fits).toFixed(2)} or more)`,
  );

  // Nobody's run wrote into someone else's annotations.
  const cRows = await annotations(cara, sample);
  expect(cRows.every((a) => a.created_by_id === cara.id)).toBe(true);
  expect(
    cRows.filter((a) => a.source !== 'manual' && a.source !== 'sam2').map((a) => a.source),
  ).toEqual([]);
  const bRows = await annotations(ben, sample);
  expect(bRows.every((a) => a.created_by_id === ben.id)).toBe(true);
  s.step(
    `each person sees only their own annotations: Cara ${cRows.length} (all hers, none tracked), Ben ${bRows.length}`,
  );

  // After her run Anna can draw Grasper again.
  await A.keyboard.press('Escape');
  await goTo(A, 5);
  await drawBoxOnVideo(A, '1', { x: 300, y: 20 }, { x: 360, y: 70 }, SIZE);
  await save(A);
  expect(
    (await annotations(anna, sample)).some(
      (a) => a.label_id === L.Grasper && a.frame_number === 5 && a.source === 'manual',
    ),
  ).toBe(true);
  s.step('after her run Anna drew a Grasper box again and saved');

  // Cara tracks, stops, resumes.
  await startTrack(C, null);
  await expect
    .poll(async () => (await runOf(cara, sample))?.status, { timeout: 120_000 })
    .toBe('running');
  await C.getByRole('button', { name: 'Stop', exact: true }).click();
  const confirm = C.getByRole('dialog').filter({ hasText: 'Stop now?' });
  if (await confirm.isVisible({ timeout: 1500 }).catch(() => false))
    await confirm.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect
    .poll(async () => (await runOf(cara, sample))?.status, { timeout: 120_000 })
    .toBe('stopped');
  await C.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect
    .poll(async () => (await runOf(cara, sample))?.status, {
      timeout: 15 * 60_000,
      intervals: [3000],
    })
    .toBe('done');
  s.step('Cara started Track, stopped it, resumed it, and it finished');

  // A manager can stop anyone's run.
  await startTrack(B, null);
  await expect
    .poll(async () => (await runOf(ben, sample))?.status, { timeout: 120_000 })
    .toMatch(/queued|running/);
  const benRun = (await runOf(ben, sample))!;
  await api(mia, 'POST', `/api/tracking/runs/${benRun.id}/stop`);
  await expect
    .poll(async () => (await runOf(ben, sample))?.status, { timeout: 120_000 })
    .toBe('stopped');
  const annaStop = await send(anna, 'POST', `/api/tracking/runs/${benRun.id}/stop`);
  // Hidden from her (annotators work blind), so not found rather than refused.
  expect([403, 404]).toContain(annaStop.status());
  s.step(
    `the manager stopped Ben's new run; Anna, an annotator, cannot stop it (${annaStop.status()})`,
  );

  await closeAll(t);
});
