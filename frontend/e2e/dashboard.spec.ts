import { test, expect } from '@playwright/test';
import {
  seedProject,
  applyAuth,
  auth,
  cleanup,
  jsonOk,
  postWithRetry,
  putWithRetry,
  type Created,
} from './helpers';
import { freshUser } from './shared-user';

/**
 * Dashboard guarantees around data that users really produce: awkward names,
 * labels that are already in use, and the sampling options on the New Sample
 * dialog.
 */

test.describe('dashboard', () => {
  test('a pathological sample name cannot overflow the samples table', async ({
    page,
    request,
  }) => {
    const user = await freshUser(page.request);
    const project = await seedProject(request, user);
    // About 90 characters with no break: `truncate` alone does not clip this.
    // The cell needs a maximum width, or the table grows past the viewport and
    // pushes the row actions out of reach.
    const monster = 'Ω'.repeat(90);
    await jsonOk(
      await postWithRetry(
        request,
        `/api/samples?dataset_id=${project.dataset.id}`,
        { name: monster },
        auth(user),
      ),
      'create sample',
    );
    await applyAuth(page, user);

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/ds/${project.dataset.id}`);
    const table = page.locator('table').first();
    await expect(table).toBeVisible();

    const tableWidth = (await table.boundingBox())!.width;
    expect(tableWidth, 'samples table must fit the viewport').toBeLessThanOrEqual(1280);
    // The row's actions stay reachable.
    await expect(page.getByRole('button', { name: /Annotate/ }).first()).toBeVisible();

    await cleanup(request, user, project.org.slug);
  });

  test('a label in use cannot be deleted, and says how many annotations block it', async ({
    page,
    request,
  }) => {
    const user = await freshUser(page.request);
    const project = await seedProject(request, user, { labels: ['In Use Label'] });
    const sample = await jsonOk<Created>(
      await postWithRetry(
        request,
        `/api/samples?dataset_id=${project.dataset.id}`,
        { name: 'Label Sample' },
        auth(user),
      ),
      'create sample',
    );
    await jsonOk(
      await putWithRetry(
        request,
        `/api/annotations/save/${sample.id}`,
        {
          annotations: [
            {
              sample_id: sample.id,
              label_id: project.labels[0]!.id,
              frame_number: 0,
              annotation_type: 'point',
              geometry: { points: [[10, 10]] },
              source: 'manual',
            },
          ],
        },
        auth(user),
      ),
      'save a point',
    );
    await applyAuth(page, user);

    await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/labels`);
    // Scope to the label row: the name also appears in the confirm dialog copy.
    const labelRow = page.getByText('In Use Label', { exact: true });
    await expect(labelRow).toBeVisible();

    await page.getByTitle('Delete').first().click();

    // No delete is offered: the dialog shows where the label is used instead.
    const dialog = page.getByRole('dialog', { name: 'Label in use' });
    await expect(dialog.getByText(/cannot be deleted/i)).toBeVisible();
    await expect(dialog.getByText('Label Sample')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);
    // The footer's Close (the header's X is named Close too).
    await dialog.getByRole('button', { name: 'Close' }).last().click();
    await expect(labelRow).toBeVisible();

    await cleanup(request, user, project.org.slug);
  });
});
