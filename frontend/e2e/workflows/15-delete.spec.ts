// Workflow 15: deleting. A manager deletes a sample and a dataset, the owner deletes the
// workspace and then the organization. Each delete asks for the name in capitals and the
// password; what is deleted goes with everything in it (annotations, files, models), and nothing
// else is touched. An annotator cannot delete.
import { test, expect, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import {
  Steps,
  addLabel,
  aiSegment,
  annotations,
  answerStatusPrompt,
  api,
  assign,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  drawBoxOnVideo,
  goTo,
  openEditor,
  sam2Models,
  save,
  send,
  team,
  train,
  untilReady,
  uploadOne,
  videoPoint,
  wsUrl,
  type Person,
} from './helpers';
import { squareAt, twoObjects } from './media';

const SIZE = { width: 640, height: 360 };
const square = (f: number) => squareAt(f, 12, 25);

/** The files kept for a dataset in the test stack's backend (its stream folder and its upload),
 *  or null when the container cannot be read from here. */
function storedFiles(datasetId: string): number | null {
  const box = process.env.E2E_BACKEND_CONTAINER ?? 'e2e-backend-1';
  const r = spawnSync(
    'docker',
    [
      'exec',
      box,
      'sh',
      '-c',
      `ls -d /app/hls/${datasetId} 2>/dev/null; ls /app/uploads | grep "^${datasetId}" ; true`,
    ],
    { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } },
  );
  if (r.error || r.status !== 0) return null;
  return r.stdout.split('\n').filter(Boolean).length;
}

/** The files of a trained model in the test stack's AI service, read only, or null when the
 *  container cannot be read from here. */
function modelFiles(modelId: string): number | null {
  const box = process.env.E2E_SAM2_CONTAINER ?? 'e2e-sam2-1';
  const r = spawnSync(
    'docker',
    ['exec', box, 'sh', '-c', `ls /app/finetuned | grep "^${modelId}" ; true`],
    {
      encoding: 'utf8',
      env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    },
  );
  if (r.error || r.status !== 0) return null;
  return r.stdout.split('\n').filter(Boolean).length;
}

/** Fills a delete dialog: the name typed in capitals, the password, then the button. */
async function confirmDelete(
  page: Page,
  title: string,
  name: string,
  password: string,
  button: string,
) {
  const d = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title }) });
  await expect(d).toBeVisible();
  const go = d.getByRole('button', { name: button, exact: true });
  const nameBox = d.getByLabel(/in capital letters to confirm$/);
  await nameBox.fill(name.toLowerCase());
  await d.getByLabel('Your password').fill(password);
  await expect(go).toBeDisabled();
  await nameBox.fill(name.toUpperCase());
  await expect(go).toBeEnabled();
  await go.click();
  await expect(d).toHaveCount(0, { timeout: 60_000 });
}

test('a sample, a dataset, the workspace and the organization deleted, with what is in them', async ({
  browser,
}) => {
  const s = new Steps('15-delete', 8);
  const t = await team(browser, 'Delete Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  const owner: Person = t.owner;
  const slug = t.org.slug;
  const ws = await createWorkspace(mia, slug, 'Laparoscopy', 'video');
  await addLabel(mia, slug, ws, 'Grasper', 'shape');
  const dsA = await createDataset(mia, slug, ws, 'Case A');
  await uploadOne(mia, slug, ws, dsA, twoObjects('two-objects', 12, 25));
  const dsB = await createDataset(mia, slug, ws, 'Case B');
  await uploadOne(mia, slug, ws, dsB, twoObjects('two-objects', 12, 25));
  await untilReady(mia, dsA);
  await untilReady(mia, dsB);
  const keep = await createSample(mia, slug, ws, dsA, { name: 'Keep' });
  const remove = await createSample(mia, slug, ws, dsA, { name: 'Remove' });
  const inB = await createSample(mia, slug, ws, dsB, { name: 'Whole' });
  for (const [ds, name] of [
    [dsA, 'Keep'],
    [dsA, 'Remove'],
    [dsB, 'Whole'],
  ] as const)
    await assign(mia, slug, ws, ds, name, anna, 'annotator');

  const A = anna.page;
  await openEditor(A, keep);
  await answerStatusPrompt(A, 'Start Working');
  for (const f of [0, 40]) {
    await goTo(A, f);
    const q = square(f);
    await aiSegment(A, '1', await videoPoint(A, q.x + q.width / 2, q.y + q.height / 2, SIZE));
  }
  await save(A);
  for (const id of [remove, inB]) {
    await openEditor(A, id);
    await answerStatusPrompt(A, 'Start Working');
    const q = square(0);
    await drawBoxOnVideo(A, '1', { x: q.x, y: q.y }, { x: q.x + q.width, y: q.y + q.height }, SIZE);
    await save(A);
  }
  const trained = await train(mia, slug, ws, 'sam2', { label: 'Grasper', name: 'Grasper small' });
  const model = (await sam2Models(mia, ws)).find((m) => m.name === 'Grasper small')!;
  const files = { A: storedFiles(dsA), B: storedFiles(dsB), model: modelFiles(model.model_id) };
  s.note(`stored files: ${JSON.stringify(files)}; model ${trained.message}`);
  s.step(
    `set up: 2 datasets with a video each, Anna's work on 3 samples (2 outlines, 1 box, 1 box), a SAM2 Small trained on Grasper (${trained.seconds} s)`,
  );

  // An annotator cannot delete.
  const refused = await send(anna, 'DELETE', `/api/samples/${remove}`, { password: anna.password });
  expect(refused.status()).toBe(403);
  await A.goto(`${wsUrl(slug, ws)}/ds/${dsA}`);
  await expect(A.getByRole('row').filter({ hasText: 'Remove' }).first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(A.getByRole('button', { name: 'Delete sample' })).toHaveCount(0);
  await expect(A.getByRole('button', { name: /^Delete$/ })).toHaveCount(0);
  s.step('Anna, an annotator, has no delete buttons, and the server refuses her delete (403)');

  // A sample.
  const M = mia.page;
  await M.goto(`${wsUrl(slug, ws)}/ds/${dsA}`);
  await M.getByRole('row')
    .filter({ hasText: 'Remove' })
    .getByRole('button', { name: 'Delete sample' })
    .click();
  // A wrong password first: nothing is deleted.
  const d = M.getByRole('dialog').filter({
    has: M.getByRole('heading', { name: 'Delete Sample' }),
  });
  await d.getByLabel(/in capital letters to confirm$/).fill('REMOVE');
  await d.getByLabel('Your password').fill(`${mia.password}x`);
  await d.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(d.getByText(/password/i).last()).toBeVisible();
  expect((await send(mia, 'GET', `/api/samples/${remove}`)).status()).toBe(200);
  await d.getByLabel('Your password').fill('');
  await confirmDelete(M, 'Delete Sample', 'Remove', mia.password, 'Delete');
  expect((await send(mia, 'GET', `/api/samples/${remove}`)).status()).toBe(404);
  expect([403, 404]).toContain(
    (await send(anna, 'GET', `/api/annotations?sample_id=${remove}`)).status(),
  );
  expect((await annotations(anna, keep)).length).toBe(2);
  await A.goto('/assignments');
  await expect(A.getByText('Keep').first()).toBeVisible({ timeout: 30_000 });
  await expect(A.getByText('Remove', { exact: true })).toHaveCount(0);
  s.step(
    'the manager deleted "Remove": the name in lower case keeps the button grey, a wrong password deletes nothing; with both right it is gone with its annotations; "Keep" still has its 2 outlines; Anna\'s assignments no longer list it',
  );

  // A dataset.
  await M.goto(`${wsUrl(slug, ws)}/ds/${dsB}`);
  await M.getByTitle(/^Delete this dataset/).click();
  await confirmDelete(M, 'Delete Dataset', 'Case B', mia.password, 'Delete dataset');
  await expect(M).not.toHaveURL(new RegExp(dsB), { timeout: 30_000 });
  expect((await send(mia, 'GET', `/api/datasets/${dsB}`)).status()).toBe(404);
  expect((await send(mia, 'GET', `/api/samples/${inB}`)).status()).toBe(404);
  expect((await send(mia, 'GET', `/api/media/${dsB}/hls/master.m3u8`)).status()).toBe(404);
  const afterB = storedFiles(dsB);
  if (files.B !== null) expect(afterB).toBe(0);
  expect(storedFiles(dsA)).toBe(files.A);
  s.step(
    `"Case B" deleted the same way: the dataset, its sample and its stream are gone (stored files ${files.B ?? '?'} then ${afterB ?? 'not checked'}); "Case A" keeps its ${files.A ?? '?'} files`,
  );

  const st = await api<{ samples: { name: string }[] }>(
    mia,
    'GET',
    `/api/samples/statistics?organization_id=${t.org.id}`,
  );
  expect(st.samples.map((x) => x.name)).toEqual(['Keep']);
  s.step('the statistics now list only "Keep"');

  // The workspace: owners and admins only.
  await M.goto(wsUrl(slug, ws));
  await expect(M.getByText('Case A').first()).toBeVisible({ timeout: 30_000 });
  await expect(M.getByRole('button', { name: /Delete this workspace/ })).toHaveCount(0);
  const O = owner.page;
  await O.goto(wsUrl(slug, ws));
  await O.getByRole('button', { name: /Delete this workspace/ }).click();
  await confirmDelete(O, 'Delete Workspace', 'Laparoscopy', owner.password, 'Delete workspace');
  expect((await send(owner, 'GET', `/api/workspaces/${ws}`)).status()).toBe(404);
  expect((await send(owner, 'GET', `/api/datasets/${dsA}`)).status()).toBe(404);
  expect([403, 404]).toContain(
    (
      await send(
        owner,
        'GET',
        `/api/ai/finetune/models/${model.model_id}/download?workspace_id=${ws}`,
      )
    ).status(),
  );
  const afterA = storedFiles(dsA);
  if (files.A !== null) expect(afterA).toBe(0);
  const modelAfter = modelFiles(model.model_id);
  if (files.model !== null) {
    expect(files.model).toBeGreaterThan(0);
    expect(modelAfter).toBe(0);
  }
  s.step(
    `the manager has no "Delete this workspace"; the owner deleted it: its dataset, files (${afterA ?? 'not checked'} left) and the trained model are gone (its files ${files.model ?? '?'} then ${modelAfter ?? 'not checked'})`,
  );

  // The organization.
  await O.goto(`/org/${slug}/settings`);
  await O.getByRole('tab', { name: /General/ })
    .click()
    .catch(() => O.getByRole('button', { name: /General/ }).click());
  await O.getByRole('button', { name: 'Delete organization' }).click();
  const od = O.getByRole('dialog').filter({
    has: O.getByRole('heading', { name: 'Delete organization' }),
  });
  const orgName = (await api<{ name: string }>(owner, 'GET', `/api/organizations/${slug}`)).name;
  await od.getByLabel(/in capital letters to confirm$/).fill(orgName.toUpperCase());
  await od.getByLabel('Your password').fill(owner.password);
  await od.getByRole('button', { name: 'Delete forever' }).click();
  await expect(od).toHaveCount(0, { timeout: 60_000 });
  expect((await send(owner, 'GET', `/api/organizations/${slug}`)).status()).toBe(404);
  for (const p of [mia, anna]) {
    const orgs = await api<{ slug: string }[]>(p, 'GET', '/api/organizations');
    expect(orgs.map((o) => o.slug)).not.toContain(slug);
  }
  await A.goto('/');
  await expect(A.getByText('Delete Lab')).toHaveCount(0);
  s.step(
    'the owner deleted the organization with its name in capitals and the password: it is gone for Mia and Anna too',
  );
  s.step('done');
  await closeAll(t);
});
