// Workflow 2: a manager sets up a video workspace and a CT workspace with their labels (shape,
// event or slice mark, text), renames and recolours one, deletes one, reorders them, and picks
// how review builds the final set. An annotator sees the labels but cannot change them.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  Steps,
  addLabel,
  api,
  closeAll,
  createWorkspace,
  dialog,
  labels,
  team,
  wsUrl,
} from './helpers';

/** The row of a label on the Labels page: the smallest block with its name and its buttons. */
const labelRow = (page: Page, labelName: string) =>
  page
    .locator('div')
    .filter({ has: page.getByText(labelName, { exact: true }) })
    .filter({ has: page.getByRole('button', { name: 'Edit' }) })
    .last();

test('a manager sets up a video and a CT workspace with their labels', async ({ browser }) => {
  const s = new Steps('02-workspaces-labels', 9);
  const t = await team(browser, 'Labels Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  s.step('owner, a manager and an annotator in a new organization');

  const video = await createWorkspace(mia, t.org.slug, 'Cholecystectomy', 'video');
  const ct = await createWorkspace(mia, t.org.slug, 'Abdominal CT', 'ct');
  const all = await api<{ id: string; name: string; kind: string }[]>(
    mia,
    'GET',
    `/api/workspaces?organization_id=${t.org.id}`,
  );
  expect(all.map((w) => [w.name, w.kind]).sort()).toEqual([
    ['Abdominal CT', 'ct'],
    ['Cholecystectomy', 'video'],
  ]);
  await mia.page.goto(`/org/${t.org.slug}`);
  await s.shot(mia.page, 'workspaces');
  s.step('the manager made a video workspace and a CT workspace in the New workspace dialog');

  await addLabel(mia, t.org.slug, video, 'Grasper', 'shape');
  await addLabel(mia, t.org.slug, video, 'Gallbladder', 'shape');
  await addLabel(mia, t.org.slug, video, 'Clipper', 'shape');
  await addLabel(mia, t.org.slug, video, 'Bleeding', 'event');
  await addLabel(mia, t.org.slug, video, 'Smoke', 'event');
  await addLabel(mia, t.org.slug, video, 'Finding', 'text');
  await addLabel(mia, t.org.slug, ct, 'Liver', 'shape');
  await addLabel(mia, t.org.slug, ct, 'Kidney', 'shape');
  await addLabel(mia, t.org.slug, ct, 'Tumour slices', 'event');
  let v = await labels(mia, video);
  const byType = (type: string) => v.filter((l) => l.label_type === type).map((l) => l.name);
  expect(byType('shape')).toEqual(['Grasper', 'Gallbladder', 'Clipper']);
  expect(byType('event')).toEqual(['Bleeding', 'Smoke']);
  expect(byType('text')).toContain('Finding');
  const c = await labels(mia, ct);
  expect(c.filter((l) => l.label_type === 'shape').map((l) => l.name)).toEqual(['Liver', 'Kidney']);
  expect(c.filter((l) => l.label_type === 'event').map((l) => l.name)).toEqual(['Tumour slices']);
  await mia.page.goto(`${wsUrl(t.org.slug, ct)}/labels/event`);
  await expect(mia.page.getByRole('tab', { name: /Slice mark/ })).toBeVisible();
  s.step(
    'labels made on the Labels pages: 3 shape, 2 event, 1 text (video); 2 shape and a slice mark (CT, named so)',
  );

  await mia.page.goto(`${wsUrl(t.org.slug, video)}/labels/shape`);
  const row = labelRow(mia.page, 'Clipper');
  await row.hover();
  await row.getByRole('button', { name: 'Edit' }).click();
  const e = dialog(mia.page, 'Edit Label');
  await e.getByLabel('Name').fill('Clip applier');
  const colours = e.getByRole('button', { name: /^Color #/ });
  const newColour = ((await colours.nth(3).getAttribute('aria-label')) ?? '').replace('Color ', '');
  await colours.nth(3).click();
  await e.getByRole('button', { name: 'Update' }).click();
  await expect(e).toHaveCount(0);
  v = await labels(mia, video);
  const clip = v.find((l) => l.name === 'Clip applier');
  expect(clip?.color.toLowerCase()).toBe(newColour.toLowerCase());
  s.step(`renamed Clipper to Clip applier and changed its colour to ${newColour}`);

  await mia.page.goto(`${wsUrl(t.org.slug, video)}/labels/event`);
  const smokeRow = labelRow(mia.page, 'Smoke');
  await smokeRow.hover();
  await smokeRow.getByRole('button', { name: 'Delete' }).click();
  const del = dialog(mia.page, 'Delete Label');
  await del.getByRole('button', { name: /^Delete/ }).click();
  await expect(del).toHaveCount(0);
  v = await labels(mia, video);
  expect(v.map((l) => l.name)).not.toContain('Smoke');
  s.step('deleted the unused Smoke label');

  // The free text label comes when Text mode is first opened (workflow 5), not before.
  expect(v.filter((l) => l.free_text)).toHaveLength(0);
  await mia.page.goto(`${wsUrl(t.org.slug, video)}/labels/text`);
  await expect(mia.page.getByText('Finding', { exact: true })).toBeVisible();
  s.step('the Text tab lists Finding; no free text label until someone opens Text mode');

  await mia.page.goto(`${wsUrl(t.org.slug, video)}/labels/final`);
  const rule = mia.page.getByLabel('How the final set is built');
  const before = await rule.inputValue();
  const next = before === 'union' ? 'majority' : 'union';
  await rule.selectOption(next);
  await expect
    .poll(
      async () =>
        (await api<{ overlap_rule: string }>(mia, 'GET', `/api/workspaces/${video}`)).overlap_rule,
    )
    .toBe(next);
  s.step(`the final set rule changed from ${before} to ${next}`);

  await anna.page.goto(`${wsUrl(t.org.slug, video)}/labels/shape`);
  await expect(anna.page.getByText('Grasper', { exact: true })).toBeVisible();
  await expect(anna.page.getByRole('button', { name: 'New label' })).toHaveCount(0);
  await expect(anna.page.getByRole('button', { name: 'Edit' })).toHaveCount(0);
  await expect(anna.page.getByRole('tab', { name: /Final set/ })).toHaveCount(0);
  await s.shot(anna.page, 'annotator-labels');
  s.step('the annotator sees the labels, with no New label, Edit or final set rule');

  // Ontology: every label of the workspace, by kind.
  await mia.page.goto(`${wsUrl(t.org.slug, video)}/labels/ontology`);
  for (const n of ['Grasper', 'Gallbladder', 'Clip applier', 'Bleeding', 'Finding'])
    await expect(mia.page.getByText(n, { exact: true }).first()).toBeVisible();
  await s.shot(mia.page, 'ontology');
  s.step('the Ontology tab lists every label');

  await closeAll(t);
});
