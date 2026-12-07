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

/** Text mode with the keyboard only, in a workspace where the Free text label
 *  does not exist yet (Text mode creates it on the first visit). Typing goes
 *  straight into the text box and Tab moves to the next frame. A number key
 *  notes a label on the frame and the frame stays (2 is the "Blood" text
 *  label); [ and ] mark a stretch, the bar asks for its label, and the box
 *  takes its text. */
test('Text mode writes on a frame and it stays there', async ({ page, request }) => {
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
  await jsonOk(
    await postWithRetry(
      request,
      '/api/labels',
      {
        workspace_id: project.workspace.id,
        name: 'Blood',
        color: '#0ea5e9',
        label_type: 'text',
      },
      headers,
    ),
    'create text label',
  );

  await applyAuth(page, user);
  await page.goto(`/editor/${sample.id}`);
  await expect(page.getByTestId('annotation-canvas')).toBeVisible();
  // Editing starts once the saved annotations are in: keys typed before are
  // refused, which a busy test machine can show.
  await expect(page.getByText('Loading saved annotations')).toHaveCount(0);
  await page.getByRole('button', { name: 'Text', exact: true }).click();
  const bar = page.getByRole('region', { name: 'Text' });
  await expect(bar.getByRole('button', { name: /Free text/ })).toBeVisible();
  await expect(page.getByText(/^Loading frame/)).toHaveCount(0);

  await page.keyboard.type('Dissecting the plane');
  await page.keyboard.press('Tab');
  // Keys are refused while a frame loads (the box is read-only then), so each
  // frame is waited for.
  const box = bar.getByRole('textbox');
  await expect(page.getByTitle('Click to edit frame')).toHaveText('1');
  await expect(box).toBeEditable();
  await page.keyboard.press('2');
  await expect(box).toHaveAttribute('placeholder', 'Blood: details (optional)');
  await expect(page.getByTitle('Click to edit frame')).toHaveText('1');
  await page.keyboard.press('Tab');
  await expect(page.getByTitle('Click to edit frame')).toHaveText('2');
  await expect(box).toBeEditable();
  await page.keyboard.press('[');
  await page.keyboard.press('Tab');
  await expect(page.getByTitle('Click to edit frame')).toHaveText('3');
  await expect(box).toBeEditable();
  await page.keyboard.press(']');
  await expect(bar.getByTestId('text-asks-label')).toContainText(
    "Frames 2 to 3: press a label's number",
  );
  await page.keyboard.press('2');
  await expect(box).toBeFocused();
  await expect(box).toHaveAttribute('placeholder', 'Blood: details (optional)');
  await page.keyboard.type('Heavy');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Control+s');
  await expect(page.getByRole('button', { name: 'Save' })).toBeEnabled();
  await expect
    .poll(async () => {
      const rows = (await (
        await request.get(`/api/annotations?sample_id=${sample.id}`, { headers })
      ).json()) as {
        frame_number: number;
        geometry: { text?: string; frame_end?: number };
      }[];
      return rows
        .map((a) => [a.frame_number, a.geometry.frame_end ?? null, a.geometry.text ?? null])
        .sort((a, b) => Number(a[0]) - Number(b[0]));
    })
    .toEqual([
      [0, null, 'Dissecting the plane'],
      [1, null, null],
      [2, 3, 'Heavy'],
    ]);

  await page.reload();
  await expect(page.getByTestId('annotation-canvas')).toBeVisible();
  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await page.getByTitle('Click to edit frame').click();
  await page.locator('input:focus').fill('0');
  await page.locator('input:focus').press('Enter');
  await expect(bar.getByRole('textbox')).toHaveValue('Dissecting the plane');
  await cleanup(request, user, project.org.slug);
});
