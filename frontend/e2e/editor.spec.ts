import { test, expect, type Page } from '@playwright/test';
import {
  applyAuth,
  auth,
  jsonOk,
  pickTool,
  postWithRetry,
  seedProject,
  type Created,
} from './helpers';
import { freshUser } from './shared-user';

/**
 * Checks the editor's draw-and-save loop through a real browser, for the main
 * ways of drawing: a point (click), a rectangle (drag), a polygon (several
 * clicks, then a click on the first corner to close it), and moving an
 * existing annotation with the select tool. The SAM2 and fine-tuning features
 * rely on the same annotation-creation path.
 */

type Ann = { geometry: { points: [number, number][] } };

/** Signs in and seeds org→ws→ds→label→sample through the API. */
async function seedSample(page: Page) {
  // Use the suite's shared login (the register form is covered by
  // smoke.spec.ts; repeating it here would only use up the auth rate limit).
  const user = await freshUser(page.request);
  const token = await applyAuth(page, user);
  const project = await seedProject(page.request, user);
  const sample = await jsonOk<Created>(
    await postWithRetry(
      page.request,
      `/api/samples?dataset_id=${project.dataset.id}`,
      { name: 'E2E Sample' },
      auth(user),
    ),
    `create sample in dataset ${project.dataset.id}`,
  );
  const getAnnotations = async (): Promise<Ann[]> => {
    const res = await page.request.get('/api/annotations', {
      headers: { Authorization: `Bearer ${token}` },
      params: { sample_id: sample.id },
    });
    return res.ok() ? ((await res.json()) as Ann[]) : [];
  };
  return { sample, getAnnotations, token, user };
}

test('draw a point, a rectangle and a polygon, move one, and all are saved', async ({ page }) => {
  // 1-2. Sign in and seed the sample.
  const { sample, getAnnotations } = await seedSample(page);
  const pointY = (anns: Ann[]) => {
    const p = anns.find((a) => a.geometry?.points?.length === 1);
    return p ? p.geometry.points[0]![1] : null;
  };

  // 3. Open the editor.
  await page.goto(`/editor/${sample.id}`);
  const canvas = page.getByTestId('annotation-canvas');
  await expect(canvas).toBeVisible();
  const box = (await canvas.boundingBox())!;

  // 4a. Point (single mousedown).
  await pickTool(page, 'Point (4)', 'E2E Label');
  await canvas.click({ position: { x: 200, y: 110 } });

  // 4b. Rectangle (drag: mousedown + mousemove + mouseup).
  await pickTool(page, 'Rectangle (2)', 'E2E Label');
  await page.mouse.move(box.x + 300, box.y + 300);
  await page.mouse.down();
  await page.mouse.move(box.x + 430, box.y + 400, { steps: 8 });
  await page.mouse.up();

  // 4c. Polygon (multi-click, then click the first vertex again to close).
  await pickTool(page, 'Polygon (1)', 'E2E Label');
  await canvas.click({ position: { x: 130, y: 250 } });
  await canvas.click({ position: { x: 250, y: 250 } });
  await canvas.click({ position: { x: 190, y: 340 } });
  await canvas.click({ position: { x: 130, y: 250 } });

  // 5. Save, then assert all three persisted.
  await page.getByTestId('editor-save').click();
  await expect
    .poll(async () => (await getAnnotations()).length, { timeout: 10_000 })
    .toBeGreaterThanOrEqual(3);

  // 6. Select tool: drag the point downward and assert its position changed.
  const yBefore = pointY(await getAnnotations());
  expect(yBefore).not.toBeNull();
  await page.getByTitle('Select (Esc)').click();
  await page.mouse.move(box.x + 200, box.y + 110);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 480, { steps: 10 });
  await page.mouse.up();
  await page.getByTestId('editor-save').click();
  await expect
    .poll(
      async () => {
        const y = pointY(await getAnnotations());
        return y === null ? 0 : Math.abs(y - (yBefore as number));
      },
      { timeout: 10_000 },
    )
    .toBeGreaterThan(50);
});

test('saving while a polygon is being extended keeps the polygon', async ({ page }) => {
  const { sample, getAnnotations } = await seedSample(page);
  await page.goto(`/editor/${sample.id}`);
  const canvas = page.getByTestId('annotation-canvas');
  await expect(canvas).toBeVisible();
  // Drawing is disabled until the saved annotations have loaded.
  await expect(page.getByText('Loading saved annotations')).toHaveCount(0);
  const objectCount = page.getByTestId('frame-object-count');

  await pickTool(page, 'Polygon (1)', 'E2E Label');
  await canvas.click({ position: { x: 130, y: 250 } });
  await canvas.click({ position: { x: 250, y: 250 } });
  await canvas.click({ position: { x: 190, y: 340 } });
  await canvas.click({ position: { x: 130, y: 250 } });
  await page.getByTestId('editor-save').click();
  await expect.poll(async () => (await getAnnotations()).length, { timeout: 10_000 }).toBe(1);
  await expect(objectCount).toHaveText('1');

  // With the polygon tool, a click on one of its corners starts extending it:
  // the polygon leaves the canvas and its outline becomes the drawing.
  await canvas.click({ position: { x: 250, y: 250 } });
  // Check that the extension started (a click that missed the corner would
  // start a new drawing instead, and the test would pass without testing
  // anything).
  await expect(objectCount).toHaveText('0');
  // A save with nothing changed sends no request, and a request that is sent
  // must succeed. Either way, the polygon must still be on the server
  // afterwards.
  const saved = page
    .waitForResponse(
      (r) => r.url().includes('/api/annotations/save/') && r.request().method() === 'PUT',
      { timeout: 5_000 },
    )
    .then((r) => r.ok())
    .catch(() => true);
  await page.keyboard.press('Control+s');
  expect(await saved).toBeTruthy();
  // The save must include the polygon being extended; otherwise the server
  // would delete it.
  const after = await getAnnotations();
  expect(after).toHaveLength(1);
  expect(after[0]!.geometry.points).toHaveLength(3);
});

test('Save pressed during a slow save: nothing saved twice, and what was drawn meanwhile is named', async ({
  page,
}) => {
  const { sample, getAnnotations } = await seedSample(page);
  await page.goto(`/editor/${sample.id}`);
  const canvas = page.getByTestId('annotation-canvas');
  await expect(canvas).toBeVisible();
  await expect(page.getByText('Loading saved annotations')).toHaveCount(0);
  // Every save takes 2 seconds, as on a slow connection.
  await page.route('**/api/annotations/save/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await route.continue();
  });
  const point = async (x: number) => {
    await pickTool(page, 'Point (4)', 'E2E Label');
    await canvas.click({ position: { x, y: 150 } });
  };
  // A point, a save, then more presses and a second point while it runs.
  await point(150);
  await page.getByTestId('editor-save').click();
  await page.keyboard.press('Control+s');
  await point(250);
  await page.keyboard.press('Control+s');
  await page.keyboard.press('Control+s');
  // The save in progress takes the first point only, and says the second is
  // not saved yet.
  await expect(
    page.getByText('Edits made while saving are not saved yet. Save again.'),
  ).toBeVisible({ timeout: 10_000 });
  expect(await getAnnotations()).toHaveLength(1);
  // The next save stores the second point, once.
  await page.getByTestId('editor-save').click();
  await expect.poll(async () => (await getAnnotations()).length, { timeout: 10_000 }).toBe(2);
  await expect(page.getByText('Edits made while saving are not saved yet.')).toHaveCount(0);
  await page.waitForTimeout(3000);
  expect(await getAnnotations()).toHaveLength(2);
  await page.unroute('**/api/annotations/save/**');
  await page.reload();
  await expect(page.getByText('Loading saved annotations')).toHaveCount(0);
  await expect(page.getByTestId('frame-object-count')).toHaveText('2');
});

test('a save from an out-of-date page is refused, and the person chooses', async ({ page }) => {
  const { sample, getAnnotations, token } = await seedSample(page);
  type Saved = { id: string; geometry: { points: number[][] } };
  const savedPoint = async () => (await getAnnotations())[0] as unknown as Saved;
  // Simulates another tab or device moving the point somewhere else meanwhile.
  const moveElsewhere = async (x: number, y: number) => {
    const p = await savedPoint();
    const res = await page.request.patch(`/api/annotations/${p.id}`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { geometry: { points: [[x, y]] } },
    });
    expect(res.ok(), await res.text()).toBeTruthy();
  };

  await page.goto(`/editor/${sample.id}`);
  const canvas = page.getByTestId('annotation-canvas');
  await expect(canvas).toBeVisible();
  await expect(page.getByText('Loading saved annotations')).toHaveCount(0);
  const box = (await canvas.boundingBox())!;
  await pickTool(page, 'Point (4)', 'E2E Label');
  await canvas.click({ position: { x: 200, y: 110 } });
  await page.getByTestId('editor-save').click();
  await expect.poll(async () => (await getAnnotations()).length, { timeout: 10_000 }).toBe(1);

  const dragPoint = async (toY: number) => {
    await page.getByTitle('Select (Esc)').click();
    await page.mouse.move(box.x + 200, box.y + 110);
    await page.mouse.down();
    await page.mouse.move(box.x + 200, box.y + toY, { steps: 8 });
    await page.mouse.up();
    await page.getByTestId('editor-save').click();
  };
  const strip = page.getByRole('alert').filter({ hasText: 'changed in another tab' });

  // 1. Changed elsewhere, then saved here: refused, and the other version stays.
  await moveElsewhere(7, 7);
  await dragPoint(400);
  await expect(strip).toBeVisible();
  expect((await savedPoint()).geometry.points[0]).toEqual([7, 7]);
  // The user keeps their own version.
  await strip.getByRole('button', { name: 'Save mine over it' }).click();
  await expect(strip).toHaveCount(0);
  await expect
    .poll(async () => (await savedPoint()).geometry.points[0]![1], { timeout: 10_000 })
    .not.toBe(7);

  // 2. Again, and this time the user takes the newer version.
  await moveElsewhere(9, 9);
  // The point is where this page saved it (dragged to y=400 above).
  await page.mouse.move(box.x + 200, box.y + 400);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 200, { steps: 8 });
  await page.mouse.up();
  await page.getByTestId('editor-save').click();
  await expect(strip).toBeVisible();
  await strip.getByRole('button', { name: 'Load the newer version' }).click();
  await expect(strip).toHaveCount(0);
  expect((await savedPoint()).geometry.points[0]).toEqual([9, 9]);
  // Check that the page now has the newer version: one more point is saved
  // without a conflict, and the first point is still the one moved elsewhere.
  // If the reload had kept the old copy, this save would be refused again (or
  // would put the old position back).
  await pickTool(page, 'Point (4)', 'E2E Label');
  await canvas.click({ position: { x: 320, y: 150 } });
  await page.getByTestId('editor-save').click();
  await expect.poll(async () => (await getAnnotations()).length, { timeout: 10_000 }).toBe(2);
  await expect(strip).toHaveCount(0);
  const points = (await getAnnotations()).map((a) => a.geometry.points[0]);
  expect(points).toContainEqual([9, 9]);
});

test('leaving the editor while Mark Complete waits on a save keeps the work and the status', async ({
  page,
}) => {
  const { sample, getAnnotations, token, user } = await seedSample(page);
  const headers = { Authorization: `Bearer ${token}` };
  // Mark Complete is the annotator's button, on a sample in progress.
  const assigned = await page.request.put(`/api/samples/${sample.id}/assignments`, {
    headers,
    data: { annotator_ids: [user.id], reviewer_ids: [] },
  });
  expect(assigned.ok(), await assigned.text()).toBeTruthy();
  const started = await page.request.put(`/api/samples/${sample.id}/status`, {
    headers,
    data: { status: 'in_progress' },
  });
  expect(started.ok(), await started.text()).toBeTruthy();

  await page.goto(`/editor/${sample.id}`);
  const canvas = page.getByTestId('annotation-canvas');
  await expect(canvas).toBeVisible();
  await expect(page.getByText('Loading saved annotations')).toHaveCount(0);
  await pickTool(page, 'Point (4)', 'E2E Label');
  await canvas.click({ position: { x: 200, y: 110 } });
  await page.getByTestId('editor-save').click();
  await expect.poll(async () => (await getAnnotations()).length, { timeout: 10_000 }).toBe(1);

  // A second point, and a save delayed by 3 seconds, as on a slow connection.
  await canvas.click({ position: { x: 320, y: 150 } });
  await page.route('**/api/annotations/save/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.continue();
  });
  await page.getByTestId('editor-save').click();
  // Mark Complete waits for that save. Meanwhile the user leaves the editor.
  await page.getByTitle('Sample details and status').click();
  await page.getByRole('button', { name: 'Mark Complete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).first().click();
  page.once('dialog', (d) => void d.accept());
  await page.getByRole('button', { name: 'Back to dataset' }).click();
  await expect(page).not.toHaveURL(/\/editor\//);

  // The status change is abandoned. It must not save the emptied editor over
  // the sample's annotations (which would delete them) or mark the sample
  // complete.
  await expect(page.getByText('You left the sample before its save finished')).toBeVisible({
    timeout: 15_000,
  });
  expect(await getAnnotations()).toHaveLength(2);
  const now = await page.request.get(`/api/samples/${sample.id}`, { headers });
  expect(((await now.json()) as { status: string }).status).toBe('in_progress');
});
