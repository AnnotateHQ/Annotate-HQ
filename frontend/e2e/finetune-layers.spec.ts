import { test, expect, type APIRequestContext } from '@playwright/test';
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
  type SeededUser,
} from './helpers';
import { freshUser } from './shared-user';

/**
 * Which layer of annotations fine-tuning learns from, checked in a real
 * browser.
 *
 * By default, each sample contributes its final set if it has one, otherwise
 * the final set its rule would build from its annotators' layers (the
 * workspace's rule unless the sample has its own), otherwise your own shapes. The
 * Train window shows which one for each sample. A manager who is also
 * assigned to annotate a sample cannot see the other annotators' shapes on it
 * in the editor (blind annotation, as used when measuring agreement between
 * annotators), so training started from the editor uses only their own shapes
 * there. From the Models page they can train on any layer.
 * Nothing is trained (no AI service is needed); the tests check the list of
 * examples.
 */

const square = (x: number, y: number, side = 100) => [
  [x, y],
  [x + side, y],
  [x + side, y + side],
  [x, y + side],
];

async function draw(
  req: APIRequestContext,
  who: SeededUser,
  sampleId: string,
  labelId: string,
  x: number,
) {
  for (const frame of [0, 5]) {
    const r = await postWithRetry(
      req,
      '/api/annotations',
      {
        sample_id: sampleId,
        label_id: labelId,
        frame_number: frame,
        annotation_type: 'polygon',
        geometry: { points: square(x, 0) },
        group_id: 1,
      },
      auth(who),
    );
    expect(r.ok(), await r.text()).toBeTruthy();
  }
}

async function sample(req: APIRequestContext, owner: SeededUser, datasetId: string, name: string) {
  const r = await postWithRetry(req, `/api/samples?dataset_id=${datasetId}`, { name }, auth(owner));
  expect(r.ok(), await r.text()).toBeTruthy();
  return ((await r.json()) as Created).id;
}

test.describe('fine-tuning layers', () => {
  test('the Train a model dialog shows which layer each sample contributes', async ({
    page,
    request,
  }) => {
    const owner = await freshUser(page.request);
    const project = await seedProject(request, owner, { labels: ['Box'] });
    const label = project.labels[0]!;
    const [ann, ben] = [await registerUser(request, 'ann'), await registerUser(request, 'ben')];
    for (const who of [ann, ben]) {
      await jsonOk(
        await postWithRetry(
          request,
          `/api/organizations/${project.org.slug}/members`,
          { email: who.email, role: 'annotator' },
          auth(owner),
        ),
        'add member',
      );
    }

    // Reviewed: two annotators, then a final set built from them.
    const reviewed = await sample(request, owner, project.dataset.id, 'Reviewed');
    // Two annotators and no final set, so the sample contributes the final set
    // the workspace's rule (majority by default) would build from them.
    const shared = await sample(request, owner, project.dataset.id, 'Shared');
    // Drawn by the owner alone, so the sample contributes the owner's shapes.
    const alone = await sample(request, owner, project.dataset.id, 'Alone');
    for (const id of [reviewed, shared]) {
      const r = await putWithRetry(
        request,
        `/api/samples/${id}/assignments`,
        { annotator_ids: [ann.id, ben.id], reviewer_ids: [] },
        auth(owner),
      );
      expect(r.ok(), await r.text()).toBeTruthy();
      await draw(request, ann, id, label.id, 0);
      await draw(request, ben, id, label.id, 10);
    }
    await draw(request, owner, alone, label.id, 0);
    // Each annotator marks their own work complete; the owner starts the review.
    for (const [who, status] of [
      [owner, 'in_progress'],
      [ann, 'completed'],
      [ben, 'completed'],
      [owner, 'review'],
    ] as const) {
      const r = await putWithRetry(
        request,
        `/api/samples/${reviewed}/status`,
        { status },
        auth(who),
      );
      expect(r.ok(), await r.text()).toBeTruthy();
    }
    const built = await postWithRetry(
      request,
      `/api/samples/${reviewed}/final/build`,
      {},
      auth(owner),
    );
    expect(built.ok(), await built.text()).toBeTruthy();

    await applyAuth(page, owner);
    await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/models/shapes/train`);
    const dialog = page.getByRole('region', { name: 'Train a model' });
    const row = (name: string) => dialog.locator('label', { hasText: name });

    const trainOn = dialog.getByLabel('Train on');
    await expect(trainOn).toHaveValue('auto');
    await expect(trainOn.locator('option')).toHaveText([
      'Final set, else one computed by the workspace’s rule, else yours',
      'Final set only',
      'Every annotator’s shapes',
      'Your own annotations',
      'One person’s annotations',
    ]);
    await expect(row('Reviewed')).toContainText('final set · 2 ex.');
    await expect(row('Shared')).toContainText('majority of 2 layers · 2 ex.');
    await expect(row('Alone')).toContainText('your own · 2 ex.');

    // Export for training takes the same layer.
    await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/models/export`);
    const annotations = page.getByLabel('Annotations');
    await expect(annotations).toHaveValue('auto');
    await expect(annotations.locator('option')).toHaveText([
      'Final set, else one computed by the workspace’s rule, else yours',
      'Final set only',
      'Every annotator’s shapes',
      'Your own annotations',
    ]);
    const exportRow = (name: string) =>
      page.getByRole('group', { name: 'Samples' }).locator('label', { hasText: name });
    await expect(exportRow('Shared')).toContainText('majority of 2 layers · 2 frames');

    // With the workspace's rule set to union, the sample gives the union.
    const ruled = await request.patch(`/api/workspaces/${project.workspace.id}`, {
      data: { overlap_rule: 'union' },
      headers: auth(owner),
    });
    expect(ruled.ok(), await ruled.text()).toBeTruthy();
    await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/models/shapes/train`);
    await expect(row('Shared')).toContainText('union of 2 layers · 2 ex.');
    await expect(row('Reviewed')).toContainText('final set · 2 ex.');

    // Every layer: each annotator's version counts, so there are twice as
    // many examples.
    await dialog.getByLabel('Train on').selectOption('all');
    await expect(row('Reviewed')).toContainText('every layer · 4 ex.');

    // One person's layer: the list offers the people who drew shapes, and
    // only the chosen person's samples are listed.
    await dialog.getByLabel('Train on').selectOption('person');
    await dialog.getByLabel('Whose annotations').selectOption({ label: 'ann Person (4 shapes)' });
    await expect(row('Shared')).toContainText('ann Person · 2 ex.');
    await expect(row('Alone')).toHaveCount(0);

    await cleanup(request, owner, project.org.slug);
  });

  test('a manager annotating a sample trains on any layer from the Models page', async ({
    page,
    request,
  }) => {
    const owner = await freshUser(page.request);
    const project = await seedProject(request, owner, { labels: ['Box'] });
    const label = project.labels[0]!;
    const ann = await registerUser(request, 'ann');
    await jsonOk(
      await postWithRetry(
        request,
        `/api/organizations/${project.org.slug}/members`,
        { email: ann.email, role: 'annotator' },
        auth(owner),
      ),
      'add member',
    );
    const id = await sample(request, owner, project.dataset.id, 'Blind');
    // The owner is one of the sample's annotators, so in the editor they
    // cannot see the other annotator's shapes.
    const r = await putWithRetry(
      request,
      `/api/samples/${id}/assignments`,
      { annotator_ids: [ann.id, owner.id], reviewer_ids: [] },
      auth(owner),
    );
    expect(r.ok(), await r.text()).toBeTruthy();
    await draw(request, ann, id, label.id, 0);
    await draw(request, owner, id, label.id, 300);

    await applyAuth(page, owner);
    await page.goto(`/org/${project.org.slug}/ws/${project.workspace.id}/models/shapes/train`);
    const dialog = page.getByRole('region', { name: 'Train a model' });
    const row = dialog.locator('label', { hasText: 'Blind' });
    // From the Models page: every layer, including the other annotator's, and
    // that annotator's name in the list.
    await dialog.getByLabel('Train on').selectOption('all');
    await expect(row).toContainText('every layer · 4 ex.');
    await expect(row).not.toContainText('only your own');
    await dialog.getByLabel('Train on').selectOption('person');
    const who = dialog.getByLabel('Whose annotations');
    await expect(who.locator('option')).toHaveCount(2);
    await who.selectOption({ label: 'ann Person (2 shapes)' });
    await expect(row).toContainText('ann Person · 2 ex.');

    // A request for that one sample returns only the owner's own shapes.
    const editor = await request.get(
      `/api/ai/finetune/examples?workspace_id=${project.workspace.id}&label_id=${label.id}` +
        `&sample_id=${id}&source=all`,
      { headers: auth(owner) },
    );
    expect(editor.ok(), await editor.text()).toBeTruthy();
    const body = (await editor.json()) as {
      samples: { source: string }[];
      people: { name: string }[];
    };
    expect(body.samples.map((s) => s.source)).toEqual(['mine']);
    expect(body.people.map((p) => p.name)).not.toContain('ann Person');

    await cleanup(request, owner, project.org.slug);
  });
});
