import { test, expect } from '@playwright/test';
import {
  seedProject,
  applyAuth,
  auth,
  cleanup,
  jsonOk,
  postWithRetry,
  putWithRetry,
  registerUser,
  type Created,
} from './helpers';
import { freshUser } from './shared-user';

/**
 * The review workflow in a real browser.
 *
 * The final set has unit and API tests, but only a browser can show that a
 * reviewer's editor renders another annotator's work, attributes it to them by
 * name, and builds the final set from it in the Final tab. A unit test can
 * pass while this is broken on screen.
 *
 * A second person is needed here, so these specs register one rather than
 * sharing the suite's user. That is safe because the suite runs with rate
 * limiting off; see the note in playwright.config.ts.
 */

test.describe('review', () => {
  test('a reviewer sees the annotator by name and builds the final set from their work', async ({
    page,
    request,
  }) => {
    const reviewer = await freshUser(page.request);
    const project = await seedProject(request, reviewer, { labels: ['Suture'] });
    const annotator = await registerUser(request, 'annotator');

    await jsonOk(
      await postWithRetry(
        request,
        `/api/organizations/${project.org.slug}/members`,
        { email: annotator.email, role: 'annotator' },
        auth(reviewer),
      ),
      'add member',
    );

    const sample = await jsonOk<Created>(
      await postWithRetry(
        request,
        `/api/samples?dataset_id=${project.dataset.id}`,
        { name: 'Review Sample' },
        auth(reviewer),
      ),
      'create sample',
    );

    // Assignments decide who sees whose layer; they are what give the
    // reviewer's view more than one annotator.
    await jsonOk(
      await putWithRetry(
        request,
        `/api/samples/${sample.id}/assignments`,
        { annotator_ids: [annotator.id], reviewer_ids: [reviewer.id] },
        auth(reviewer),
      ),
      'assign people',
    );

    const drawn = await postWithRetry(
      request,
      '/api/annotations',
      {
        sample_id: sample.id,
        label_id: project.labels[0]!.id,
        frame_number: 0,
        annotation_type: 'point',
        geometry: { points: [[100, 100]] },
      },
      auth(annotator),
    );
    expect(drawn.ok(), await drawn.text()).toBeTruthy();
    const annotationId = ((await drawn.json()) as Created).id;
    expect(annotationId).toBeTruthy();

    await applyAuth(page, reviewer);
    await page.goto(`/editor/${sample.id}`);
    await expect(page.getByTestId('annotation-canvas')).toBeVisible();

    // The annotator's work is attributed to them by name, not shown as
    // "Other".
    await expect(page.getByText('annotator Person').first()).toBeVisible({ timeout: 15_000 });

    // Review happens in the final set, so the annotator's shapes have no
    // Accept or Reject buttons. These checks fail if such a button appears.
    await expect(page.getByRole('button', { name: /^reject$/i })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^accept$/i })).toHaveCount(0);

    await page.getByRole('button', { name: 'Final', exact: true }).click();
    // With one annotator assigned, their shapes are included automatically.
    await expect(page.getByText(/Annotator Person \(1\)/i)).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Build the final set' }).click();
    await expect(page.getByText(/In the final set: 1 shape/)).toBeVisible({ timeout: 15_000 });

    // The server has the same result, so this was a real round trip and not
    // only local state.
    const final = (await (
      await request.get(`/api/samples/${sample.id}/final`, { headers: auth(reviewer) })
    ).json()) as { built: boolean; final_shapes: number; holder_id: string | null };
    expect(final.built).toBe(true);
    expect(final.final_shapes).toBe(1);
    expect(final.holder_id).toBe(reviewer.id);

    // And the annotator's own annotation is untouched beside it.
    const still = await request.get(`/api/annotations/${annotationId}`, {
      headers: auth(reviewer),
    });
    expect(still.ok()).toBeTruthy();
    expect(((await still.json()) as { is_final: boolean }).is_final).toBe(false);

    // The build uses the workspace's rule; giving this sample another one asks first.
    const rule = page.getByRole('combobox', { name: 'Rule for this sample' });
    await rule.selectOption('union');
    const ask = page.getByRole('dialog');
    await expect(ask).toContainText(
      `The workspace's rule is "Majority". This sample will be built by "Union" instead.`,
    );
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(rule).toHaveValue('');
    await rule.selectOption('union');
    await page.getByRole('dialog').getByRole('button', { name: 'Change the rule' }).click();
    await expect(
      page.getByText('Built by "Majority". The rule is now "Union": build it again to use it.'),
    ).toBeVisible({ timeout: 15_000 });

    // The workspace's rule is set in a tab of its own on the Labels page.
    await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/labels`);
    await page.getByRole('tab', { name: 'Final set at review' }).click();
    await expect(page.getByRole('combobox', { name: 'How the final set is built' })).toHaveValue(
      'majority',
    );

    await cleanup(request, reviewer, project.org.slug);
  });

  test('an annotator sees no colleague and no review controls', async ({ page, request }) => {
    // Blind annotation from the annotator's side. Nobody else's layer is
    // visible, which is also what lets the reviewer controls assume that
    // anything you can see is yours to judge.
    const owner = await freshUser(page.request);
    const project = await seedProject(request, owner, { labels: ['Suture'] });
    const annotator = await registerUser(request, 'blind');

    await jsonOk(
      await postWithRetry(
        request,
        `/api/organizations/${project.org.slug}/members`,
        { email: annotator.email, role: 'annotator' },
        auth(owner),
      ),
      'add member',
    );
    const sample = await jsonOk<Created>(
      await postWithRetry(
        request,
        `/api/samples?dataset_id=${project.dataset.id}`,
        { name: 'Blind Sample' },
        auth(owner),
      ),
      'create sample',
    );
    await jsonOk(
      await putWithRetry(
        request,
        `/api/samples/${sample.id}/assignments`,
        { annotator_ids: [annotator.id], reviewer_ids: [] },
        auth(owner),
      ),
      'assign people',
    );

    // The owner leaves an annotation of their own on the same sample.
    await jsonOk(
      await postWithRetry(
        request,
        '/api/annotations',
        {
          sample_id: sample.id,
          label_id: project.labels[0]!.id,
          frame_number: 0,
          annotation_type: 'point',
          geometry: { points: [[50, 50]] },
        },
        auth(owner),
      ),
      'draw a shape',
    );

    await applyAuth(page, annotator);
    await page.goto(`/editor/${sample.id}`);
    await expect(page.getByTestId('annotation-canvas')).toBeVisible();

    await expect(page.getByRole('button', { name: /^reject$/i })).toHaveCount(0);
    await expect(page.getByText(/Rejected|Corrected/)).toHaveCount(0);

    await cleanup(request, owner, project.org.slug);
  });

  test('a sample under review is read-only for its annotator, and says so', async ({
    page,
    request,
  }) => {
    // Once a sample is sent to review, the server refuses its annotators'
    // writes. The editor has to show this up front: an annotator who could
    // keep drawing would only find out at Save that none of it can be kept.
    const owner = await freshUser(page.request);
    const project = await seedProject(request, owner, { labels: ['Suture'] });
    const annotator = await registerUser(request, 'locked');

    await jsonOk(
      await postWithRetry(
        request,
        `/api/organizations/${project.org.slug}/members`,
        { email: annotator.email, role: 'annotator' },
        auth(owner),
      ),
      'add member',
    );
    const sample = await jsonOk<Created>(
      await postWithRetry(
        request,
        `/api/samples?dataset_id=${project.dataset.id}`,
        { name: 'Locked Sample' },
        auth(owner),
      ),
      'create sample',
    );
    await jsonOk(
      await putWithRetry(
        request,
        `/api/samples/${sample.id}/assignments`,
        { annotator_ids: [annotator.id], reviewer_ids: [] },
        auth(owner),
      ),
      'assign people',
    );
    // The annotator marks their own work complete (a sample is completed when
    // its annotators are); the owner then starts the review.
    for (const [who, status] of [
      [owner, 'in_progress'],
      [annotator, 'completed'],
      [owner, 'review'],
    ] as const) {
      const moved = await putWithRetry(
        request,
        `/api/samples/${sample.id}/status`,
        { status },
        auth(who),
      );
      expect(moved.ok(), await moved.text()).toBeTruthy();
    }

    // The server enforces the rule: a write from the annotator is refused.
    const refused = await request.post('/api/annotations', {
      headers: auth(annotator),
      data: {
        sample_id: sample.id,
        label_id: project.labels[0]!.id,
        frame_number: 0,
        annotation_type: 'point',
        geometry: { points: [[50, 50]] },
      },
    });
    expect(refused.status()).toBe(409);

    await applyAuth(page, annotator);
    await page.goto(`/editor/${sample.id}`);
    const canvas = page.getByTestId('annotation-canvas');
    await expect(canvas).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'read-only for you' })).toBeVisible();

    // The editor enforces it too: a click with a drawing tool draws nothing
    // and shows why. (Checking only the banner would still pass if the lock
    // were removed.)
    await page.getByTitle('Point (4)').click();
    await page.getByRole('button', { name: /Suture/ }).click();
    await canvas.click({ position: { x: 200, y: 110 } });
    await expect(
      page.getByText('This sample is read-only while it is under review.'),
    ).toBeVisible();
    await expect(page.getByTestId('frame-object-count')).toHaveText('0');

    await cleanup(request, owner, project.org.slug);
  });
});
