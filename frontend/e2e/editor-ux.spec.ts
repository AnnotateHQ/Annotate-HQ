import { test, expect } from '@playwright/test';
import {
  seedProject,
  applyAuth,
  auth,
  cleanup,
  jsonOk,
  pickTool,
  postWithRetry,
  type Created,
} from './helpers';
import { freshUser } from './shared-user';

/**
 * Editor behaviour that only a real browser can check:
 *  - Escape closes the editor's dialogs, as it closes every dashboard dialog.
 *  - "Back to dataset" goes to the sample's dataset, not to the previous page
 *    in the browser history, which may be unrelated or even deleted.
 *  - Double-clicking the video resets the zoom, except while a polygon is
 *    being drawn.
 *  - The unsaved-changes prompt appears, and both answers work.
 */

test.describe('editor UX guarantees', () => {
  test('Escape closes every editor dialog', async ({ page, request }) => {
    const user = await freshUser(page.request);
    const project = await seedProject(request, user);
    const sample = await jsonOk<Created>(
      await postWithRetry(
        request,
        `/api/samples?dataset_id=${project.dataset.id}`,
        { name: 'Esc Sample' },
        auth(user),
      ),
      'create sample',
    );
    await applyAuth(page, user);

    await page.goto(`/editor/${sample.id}`);
    await expect(page.getByTestId('annotation-canvas')).toBeVisible();

    // Match the dialog heading, not any text: the toolbar has an "Ontology"
    // button that stays visible and would hide the fact that the dialog
    // closed.
    const dialogs: [string, string][] = [
      ['Sample details and status', 'Sample Details'],
      ['View ontology (label descriptions)', 'Ontology'],
      ['Keyboard shortcuts (F1)', 'Keyboard Shortcuts'],
    ];
    for (const [buttonTitle, heading] of dialogs) {
      const title = page.getByRole('heading', { name: heading, exact: true });
      await page.getByTitle(buttonTitle).click();
      await expect(title).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(title).toBeHidden();
    }

    await cleanup(request, user, project.org.slug);
  });

  test("back arrow returns to this sample's dataset, not browser history", async ({
    page,
    request,
  }) => {
    const user = await freshUser(page.request);
    const project = await seedProject(request, user);
    const sample = await jsonOk<Created>(
      await postWithRetry(
        request,
        `/api/samples?dataset_id=${project.dataset.id}`,
        { name: 'Back Sample' },
        auth(user),
      ),
      'create sample',
    );
    await applyAuth(page, user);

    // Arrive from an unrelated page, so the browser history and the correct
    // destination differ.
    await page.goto('/assignments');
    await expect(page.getByRole('heading', { name: /My Assignments/i })).toBeVisible();
    await page.goto(`/editor/${sample.id}`);
    await expect(page.getByTestId('annotation-canvas')).toBeVisible();

    // Until the editor has looked up the dataset's organization, the arrow
    // deliberately falls back to the browser history; a click before that is
    // outside the scope of this test.
    await expect(page.getByTitle('Back to dataset')).toHaveAttribute(
      'data-href',
      `/org/${project.org.slug}/ws/${project.workspace.id}/ds/${project.dataset.id}`,
    );
    await page.getByTitle('Back to dataset').click();
    await expect(page).toHaveURL(
      new RegExp(`/org/${project.org.slug}/ws/${project.workspace.id}/ds/${project.dataset.id}$`),
    );

    await cleanup(request, user, project.org.slug);
  });

  test('double-clicking the video resets zoom, but never mid-polygon', async ({
    page,
    request,
  }) => {
    const user = await freshUser(page.request);
    const project = await seedProject(request, user, { labels: ['Zoom Label'] });
    const sample = await jsonOk<Created>(
      await postWithRetry(
        request,
        `/api/samples?dataset_id=${project.dataset.id}`,
        { name: 'Zoom Sample' },
        auth(user),
      ),
      'create sample',
    );
    await applyAuth(page, user);

    await page.goto(`/editor/${sample.id}`);
    const canvas = page.getByTestId('annotation-canvas');
    await expect(canvas).toBeVisible();

    const zoomLabel = () => page.getByTestId('zoom-level').innerText();

    // Zoom in twice, then double-click to get the whole frame back.
    await page.getByTitle('Zoom In').click();
    await page.getByTitle('Zoom In').click();
    await expect.poll(zoomLabel).not.toBe('100%');
    await canvas.dblclick({ position: { x: 300, y: 220 } });
    await expect.poll(zoomLabel).toBe('100%');

    // While a polygon is being drawn, a double-click must finish the shape
    // rather than reset the view: losing the zoom while placing vertices
    // would be disruptive.
    await page.getByTitle('Zoom In').click();
    await expect.poll(zoomLabel).not.toBe('100%');
    const zoomed = await zoomLabel();
    await pickTool(page, 'Polygon (1)', 'Zoom Label');
    await canvas.click({ position: { x: 160, y: 160 } });
    await canvas.click({ position: { x: 260, y: 160 } });
    await canvas.dblclick({ position: { x: 210, y: 250 } });
    // Two animation frames let a reset of the view render before the zoom is read again.
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    await expect(page.getByTestId('zoom-level')).toHaveText(zoomed);

    await cleanup(request, user, project.org.slug);
  });

  test('unsaved work blocks in-app navigation until confirmed', async ({ page, request }) => {
    const user = await freshUser(page.request);
    const project = await seedProject(request, user, { labels: ['Blocker Label'] });
    const sample = await jsonOk<Created>(
      await postWithRetry(
        request,
        `/api/samples?dataset_id=${project.dataset.id}`,
        { name: 'Blocker Sample' },
        auth(user),
      ),
      'create sample',
    );
    await applyAuth(page, user);

    // Enter the editor the way a user does (from the dataset page), so the
    // navigation under test is a real in-app route change.
    await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/ds/${project.dataset.id}`);
    await page
      .getByRole('button', { name: /Annotate/ })
      .first()
      .click();
    await expect(page).toHaveURL(new RegExp(`/editor/${sample.id}$`));
    const canvas = page.getByTestId('annotation-canvas');
    await expect(canvas).toBeVisible();

    // Give the editor unsaved changes with one point, and check that the
    // point was drawn. Otherwise a silent drawing failure would make the
    // prompt assertions pass for the wrong reason.
    await pickTool(page, 'Point (4)', 'Blocker Label');
    await canvas.click({ position: { x: 220, y: 160 } });
    await expect(page.getByText(/Objects on frame/)).toBeVisible();
    await expect(
      page
        .locator('aside')
        .getByText(/Blocker Label/)
        .first(),
    ).toBeVisible();

    // One persistent handler, not `once`: React StrictMode runs the blocker
    // effect twice in dev, so a single navigation attempt can raise two
    // prompts, and an unhandled second one would hang the click.
    let answer: 'dismiss' | 'accept' = 'dismiss';
    const prompts: string[] = [];
    page.on('dialog', async (d) => {
      prompts.push(d.message());
      await (answer === 'accept' ? d.accept() : d.dismiss());
    });

    // First attempt: decline the prompt and stay on the page. The prompt is
    // raised from a React effect after the click resolves, so poll rather
    // than read once. (Wait until the arrow's target is known, as in the test
    // above.)
    await expect(page.getByTitle('Back to dataset')).toHaveAttribute('data-href', /\/ds\//);
    await page.getByTitle('Back to dataset').click();
    await expect.poll(() => prompts.join(' ')).toMatch(/unsaved/i);
    await expect(page).toHaveURL(new RegExp(`/editor/${sample.id}$`));

    // Second attempt: accept and leave.
    answer = 'accept';
    await page.getByTitle('Back to dataset').click();
    await expect(page).toHaveURL(new RegExp(`/ds/${project.dataset.id}$`));

    await cleanup(request, user, project.org.slug);
  });
});
