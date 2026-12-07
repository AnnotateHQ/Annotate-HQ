import { test, expect } from '@playwright/test';
import {
  applyAuth,
  auth,
  cleanup,
  jsonOk,
  postWithRetry,
  seedProject,
  uploadFixtureVideo,
  type Created,
} from './helpers';
import { freshUser } from './shared-user';

/**
 * The Track panel in a real browser. This suite runs without an AI service, so
 * the test only starts and stops a run; the tracking results are covered by
 * the tracker worker's own tests.
 */
test('Track starts a run from what was drawn, and it can be stopped', async ({ page, request }) => {
  const user = await freshUser(page.request);
  const project = await seedProject(request, user, { labels: ['Tool'] });
  await uploadFixtureVideo(request, user, project.dataset.id);
  const sample = await jsonOk<Created>(
    await postWithRetry(
      request,
      `/api/samples?dataset_id=${project.dataset.id}`,
      { name: 'Case' },
      auth(user),
    ),
    'create sample',
  );

  await applyAuth(page, user);
  await page.goto(`/editor/${sample.id}`);
  await expect(page.getByTestId('annotation-canvas')).toBeVisible();
  await page.getByRole('button', { name: 'Track', exact: true }).click();
  // The panel's button, not the toolbar's Track (a toggle, aria-pressed),
  // which has the same name.
  const start = page
    .getByRole('button', { name: /^Track( from frame|$)/ })
    .and(page.locator(':not([aria-pressed])'));
  await expect(start).toBeDisabled();
  await expect(page.getByText(/Draw an object first/)).toBeVisible();

  await jsonOk(
    await postWithRetry(
      request,
      '/api/annotations',
      {
        sample_id: sample.id,
        label_id: project.labels[0]!.id,
        frame_number: 5,
        annotation_type: 'polygon',
        geometry: {
          points: [
            [100, 100],
            [300, 100],
            [300, 300],
          ],
        },
      },
      auth(user),
    ),
    'draw a polygon',
  );

  await page.reload();
  await expect(page.getByTestId('annotation-canvas')).toBeVisible();
  await page.getByRole('button', { name: 'Track', exact: true }).click();
  await page.getByRole('button', { name: /^Track from frame 5/ }).click();
  await expect(page.getByRole('button', { name: /Stop/ })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: /Stop/ }).click();
  await expect(page.getByRole('button', { name: /Resume/ })).toBeVisible({ timeout: 15_000 });

  const { runs }: { runs: { sample_id: string; status: string }[] } = await jsonOk(
    await request.get(`/api/tracking/samples/${sample.id}`, { headers: auth(user) }),
    "the sample's tracking runs",
  );
  expect(runs.find((r) => r.sample_id === sample.id)?.status).toBe('stopped');

  await cleanup(request, user, project.org.slug);
});
