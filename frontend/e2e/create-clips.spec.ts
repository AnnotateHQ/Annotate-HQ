import { test, expect } from '@playwright/test';
import {
  applyAuth,
  auth,
  cleanup,
  jsonOk,
  postWithRetry,
  putWithRetry,
  seedProject,
  uploadFixtureVideo,
  type Created,
} from './helpers';
import { freshUser } from './shared-user';

/**
 * An event tagged on two frame ranges. The Create clips button in the Events
 * panel makes a new sample of the same video that contains only those frames,
 * and the editor moves only through them.
 */
test('Create clips makes a sample of the places an event was tagged', async ({ page, request }) => {
  const user = await freshUser(page.request);
  const project = await seedProject(request, user, { labels: ['Tool'] });
  await uploadFixtureVideo(request, user, project.dataset.id);
  const headers = auth(user);
  const sample = await jsonOk<Created>(
    await postWithRetry(
      request,
      `/api/samples?dataset_id=${project.dataset.id}`,
      { name: 'Case' },
      headers,
    ),
    'create sample',
  );
  const event = await jsonOk<Created>(
    await postWithRetry(
      request,
      '/api/labels',
      {
        workspace_id: project.workspace.id,
        name: 'Bleed',
        color: '#0ea5e9',
        label_type: 'event',
      },
      headers,
    ),
    'create event label',
  );
  const saved = await putWithRetry(
    request,
    `/api/annotations/save/${sample.id}`,
    {
      annotations: [
        [2, 4],
        [10, 12],
      ].map(([from, to]) => ({
        sample_id: sample.id,
        label_id: event.id,
        frame_number: from,
        annotation_type: 'tag',
        geometry: { points: [], frame_start: from, frame_end: to },
        source: 'manual',
      })),
    },
    headers,
  );
  await jsonOk(saved, 'save the tags');

  await applyAuth(page, user);
  await page.goto(`/editor/${sample.id}`);
  await expect(page.getByTestId('annotation-canvas')).toBeVisible();
  await page.getByRole('button', { name: 'Events', exact: true }).click();
  await page.getByRole('button', { name: 'Create clips' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create clips' });
  await expect(dialog.getByText('2 clips, 6 frames')).toBeVisible();
  await expect(dialog.getByLabel('Event')).toHaveValue(event.id);
  await dialog.getByLabel('Name').fill('Bleeds');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await dialog.getByRole('link', { name: 'Open it' }).click();

  await expect(page.getByText('Clip 1 of 2')).toBeVisible();
  const counter = page.getByTestId('frame-counter-max');
  await expect(counter).toHaveText('/ 12');
  // Stepping past the end of the first clip goes to the start of the next
  // one: 2, 3, 4, then 10.
  await page.getByTestId('annotation-canvas').click({ position: { x: 5, y: 5 } });
  for (let i = 0; i < 3; i++) await page.keyboard.press('e');
  await expect(page.getByText('Clip 2 of 2')).toBeVisible();
  await expect(page.getByTitle('Click to edit frame')).toHaveText('10');

  const samples = (await (
    await request.get(`/api/samples?dataset_id=${project.dataset.id}`, { headers })
  ).json()) as { name: string; sample_type: string; keyframes: unknown }[];
  const made = samples.find((s) => s.name === 'Bleeds');
  expect(made?.sample_type).toBe('clips');
  expect(made?.keyframes).toEqual({
    clips: [
      [2, 4],
      [10, 12],
    ],
    event: 'Bleed',
  });
  await cleanup(request, user, project.org.slug);
});
