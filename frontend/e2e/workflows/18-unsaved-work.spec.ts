// Workflow 18: work not saved yet is not lost. An annotator's unsaved box stays when she answers
// no to leaving the sample or to closing the tab; a save while the server cannot be reached says
// so and keeps her work, which the next save stores; unsaved work is saved by itself two minutes
// later, and again two minutes after a failed try. From two windows, new work of both is kept;
// the same box changed in both is not overwritten unseen: the window behind offers to load the
// newer version or to save its own over it. Leaving with Yes drops the unsaved box only.
import { test, expect, type Page } from '@playwright/test';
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
  drag,
  drawBoxOnVideo,
  goTo,
  openEditor,
  save,
  secondWindow,
  team,
  untilReady,
  uploadOne,
  videoPoint,
  type Person,
} from './helpers';
import { boxOf, video } from './media';

const SIZE = { width: 640, height: 360 };
const SAVE_ROUTE = '**/api/annotations/save/**';
const UNREACHABLE = 'The server could not be reached. Check your connection, then try again.';
const STALE =
  'These annotations were changed in another tab, on another device or by a detection run since this page loaded them, so this save was refused.';

/** The frames of the person's boxes, stored. */
async function storedBoxes(p: Person, sample: string): Promise<number[]> {
  return (await annotations(p, sample))
    .filter((r) => r.annotation_type === 'bounding_box' && r.created_by_id === p.id)
    .map((r) => r.frame_number)
    .sort((x, y) => x - y);
}
/** The right edge of the stored box on frame 10, in the video's own pixels. */
async function rightEdge(p: Person, sample: string): Promise<number> {
  const row = (await annotations(p, sample)).find(
    (r) => r.annotation_type === 'bounding_box' && r.frame_number === 10,
  )!;
  const b = boxOf(row.geometry.points!);
  return Math.round(((b.x + b.width) * SIZE.width) / 1280);
}
/** The stored edge, within a pixel of where the mouse was taken: a drag lands to about half a
 *  screen pixel. */
function expectEdge(edge: number, want: number) {
  expect(Math.abs(edge - want), `right edge ${edge}, ${want} wanted`).toBeLessThanOrEqual(1);
}
/** The box on frame 10, (100,100) to (right,200), widened by its bottom right corner. */
async function widen(page: Page, right: number, to: number) {
  await goTo(page, 10);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  const mid = await videoPoint(page, 150, 150, SIZE);
  await page.mouse.click(mid.x, mid.y);
  await drag(page, await videoPoint(page, right, 200, SIZE), await videoPoint(page, to, 200, SIZE));
  await expect(page.getByText('Unsaved').first()).toBeVisible();
}
/** The answer to the next dialog of the page (confirm or beforeunload); returns its text. */
function answerNext(page: Page, accept: boolean): Promise<string> {
  return new Promise((resolve) => {
    page.once('dialog', (d) => {
      const text = `${d.type()}: ${d.message()}`;
      void (accept ? d.accept() : d.dismiss()).then(() => resolve(text));
    });
  });
}

test('unsaved work is kept, saved by itself and not overwritten unseen @editor', async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  const s = new Steps('18-unsaved-work', 10);
  const t = await team(browser, 'Unsaved Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  const ws = await createWorkspace(mia, t.org.slug, 'Saving', 'video');
  await addLabel(mia, t.org.slug, ws, 'Grasper', 'shape');
  const ds = await createDataset(mia, t.org.slug, ws, 'Case 1');
  await uploadOne(
    mia,
    t.org.slug,
    ws,
    ds,
    video('unsaved', { width: 640, height: 360, fps: 25, seconds: 12 }),
  );
  await untilReady(mia, ds);
  const sample = await createSample(mia, t.org.slug, ws, ds, { name: 'Case 1 whole' });
  await assign(mia, t.org.slug, ws, ds, 'Case 1 whole', anna, 'annotator');
  s.step('a manager set up a 300-frame video and assigned Anna');

  // Leaving with unsaved work asks first; No keeps it.
  const A = anna.page;
  await openEditor(A, sample);
  await answerStatusPrompt(A, 'Start Working');
  await goTo(A, 10);
  await drawBoxOnVideo(A, '1', { x: 100, y: 100 }, { x: 200, y: 200 }, SIZE);
  await expect(A.getByText('Unsaved').first()).toBeVisible();
  const asked = answerNext(A, false);
  await A.getByRole('button', { name: 'Back to dataset' }).click();
  const leaveText = await asked;
  expect(leaveText).toBe('confirm: You have unsaved annotations. Leave without saving?');
  await expect(A).toHaveURL(/\/editor\//);
  await expect(A.getByText('Unsaved').first()).toBeVisible();
  const closing = answerNext(A, false);
  await A.close({ runBeforeUnload: true });
  const closeText = await closing;
  expect(closeText.startsWith('beforeunload')).toBe(true);
  expect(A.isClosed()).toBe(false);
  await expect(A.getByText('Unsaved').first()).toBeVisible();
  expect(await storedBoxes(anna, sample)).toEqual([]);
  s.step(
    `a box on frame 10, not saved: "Back to dataset" asked "${leaveText.replace('confirm: ', '')}"; No kept her in the sample; closing the tab asked too, and No kept it open`,
  );

  // A save while the server cannot be reached.
  await A.route(SAVE_ROUTE, (r) => r.abort('internetdisconnected'));
  await A.keyboard.press('Control+s');
  await expect(A.getByText('Not saved', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(A.getByRole('alert').filter({ hasText: UNREACHABLE })).toBeVisible();
  expect(await storedBoxes(anna, sample)).toEqual([]);
  await s.shot(A, 'not-saved');
  await A.unroute(SAVE_ROUTE);
  await A.keyboard.press('Control+s');
  await expect(A.getByText('Not saved', { exact: true })).toHaveCount(0, { timeout: 30_000 });
  await expect(A.getByRole('alert').filter({ hasText: UNREACHABLE })).toHaveCount(0);
  await expect.poll(() => storedBoxes(anna, sample)).toEqual([10]);
  s.step(
    `saved while the server could not be reached: "Not saved" and "${UNREACHABLE}"; nothing stored, the box still there; saved again once it could be reached: stored`,
  );

  // The autosave: two minutes after the first unsaved change.
  await goTo(A, 20);
  await drawBoxOnVideo(A, '1', { x: 300, y: 100 }, { x: 380, y: 180 }, SIZE);
  const t0 = Date.now();
  await expect
    .poll(() => storedBoxes(anna, sample), { timeout: 200_000, intervals: [2000] })
    .toEqual([10, 20]);
  const after = (Date.now() - t0) / 1000;
  expect(after).toBeGreaterThan(110);
  expect(after).toBeLessThan(150);
  await expect(A.getByText('Unsaved')).toHaveCount(0);
  s.step(`a box on frame 20 left unsaved was saved by itself after ${Math.round(after)} s`);

  // A failed autosave is tried again two minutes later.
  await A.route(SAVE_ROUTE, (r) => r.abort('internetdisconnected'));
  await goTo(A, 30);
  await drawBoxOnVideo(A, '1', { x: 450, y: 100 }, { x: 550, y: 180 }, SIZE);
  const t1 = Date.now();
  await expect(A.getByText('Not saved', { exact: true })).toBeVisible({ timeout: 200_000 });
  const failedAfter = (Date.now() - t1) / 1000;
  await A.unroute(SAVE_ROUTE);
  const t2 = Date.now();
  expect(await storedBoxes(anna, sample)).toEqual([10, 20]);
  await expect
    .poll(() => storedBoxes(anna, sample), { timeout: 200_000, intervals: [2000] })
    .toEqual([10, 20, 30]);
  const retriedAfter = (Date.now() - t2) / 1000;
  await expect(A.getByText('Not saved', { exact: true })).toHaveCount(0);
  expect(failedAfter).toBeGreaterThan(110);
  expect(retriedAfter).toBeGreaterThan(100);
  expect(retriedAfter).toBeLessThan(150);
  s.step(
    `with the server out of reach, the autosave of a box on frame 30 failed after ${Math.round(failedAfter)} s ("Not saved"); it was tried again ${Math.round(retriedAfter)} s later and stored`,
  );

  // Two windows: new work of both is kept.
  const W = await secondWindow(browser, anna);
  await openEditor(W, sample);
  await answerStatusPrompt(W);
  await goTo(A, 40);
  await drawBoxOnVideo(A, '1', { x: 100, y: 220 }, { x: 160, y: 300 }, SIZE);
  await goTo(W, 50);
  await drawBoxOnVideo(W, '1', { x: 400, y: 220 }, { x: 460, y: 300 }, SIZE);
  await save(W);
  await save(A);
  await expect(A.getByText(STALE)).toHaveCount(0);
  expect(await storedBoxes(anna, sample)).toEqual([10, 20, 30, 40, 50]);
  s.step(
    'the sample open in a second window: a box on 40 in the first, one on 50 in the second, both saved; both kept',
  );

  // The same box changed in both: the window behind is told, and loads the newer version.
  expectEdge(await rightEdge(anna, sample), 200);
  await widen(W, 200, 240);
  await save(W);
  expectEdge(await rightEdge(anna, sample), 240);
  await widen(A, 200, 280);
  await A.keyboard.press('Control+s');
  const strip = A.getByRole('alert').filter({ hasText: STALE });
  await expect(strip).toBeVisible({ timeout: 30_000 });
  await s.shot(A, 'changed-elsewhere');
  expectEdge(await rightEdge(anna, sample), 240);
  await A.getByRole('button', { name: 'Load the newer version' }).click();
  await expect(strip).toHaveCount(0, { timeout: 30_000 });
  await expect(A.getByText('Unsaved')).toHaveCount(0);
  // The box is where the second window put it: its corner is at 240.
  await widen(A, 240, 260);
  await save(A);
  expectEdge(await rightEdge(anna, sample), 260);
  s.step(
    `the box on 10 widened in both windows: the second saved first; the first was told "${STALE}", loaded the newer version (corner at 240) and widened it from there (260)`,
  );

  // Behind again, the second window saves its own over it.
  await widen(W, 240, 300);
  await W.keyboard.press('Control+s');
  const strip2 = W.getByRole('alert').filter({ hasText: STALE });
  await expect(strip2).toBeVisible({ timeout: 30_000 });
  expectEdge(await rightEdge(anna, sample), 260);
  await W.getByRole('button', { name: 'Save mine over it' }).click();
  await expect(strip2).toHaveCount(0, { timeout: 30_000 });
  await expect(W.getByText('Unsaved')).toHaveCount(0);
  expectEdge(await rightEdge(anna, sample), 300);
  expect(await storedBoxes(anna, sample)).toEqual([10, 20, 30, 40, 50]);
  s.step(
    'then the second window was behind: told the same, it chose "Save mine over it": the box is as it left it (300), the other boxes untouched',
  );
  await W.context().close();

  // Leaving with Yes drops only the unsaved box.
  await A.reload();
  await expect(A.getByTestId('annotation-canvas')).toBeVisible({ timeout: 60_000 });
  await answerStatusPrompt(A);
  await goTo(A, 60);
  await drawBoxOnVideo(A, '1', { x: 250, y: 250 }, { x: 300, y: 300 }, SIZE);
  const yes = answerNext(A, true);
  await A.getByRole('button', { name: 'Back to dataset' }).click();
  await yes;
  await expect(A).toHaveURL(/\/ds\//);
  await A.getByTitle('Open in editor').first().click();
  await expect(A.getByTestId('annotation-canvas')).toBeVisible({ timeout: 60_000 });
  await expect(A.getByText('Unsaved')).toHaveCount(0);
  expect(await storedBoxes(anna, sample)).toEqual([10, 20, 30, 40, 50]);
  s.step(
    'a box on 60, then "Back to dataset" answered Yes: the dataset page; back in the sample, the 5 saved boxes and not the one on 60',
  );
  s.step('done');
  await closeAll(t);
});
