import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  auth,
  jsonOk,
  postWithRetry,
  registerUser,
  uniqueStamp,
  type Created,
  type SeededUser,
} from './helpers';

/** The made-up CT the CT specs upload: 64 x 64 x 40 slices (make_tiny_ct.py). */
const TINY_CT = fileURLToPath(new URL('./fixtures/tiny-ct.nii.gz', import.meta.url));
export const TINY_CT_SLICES = 40;

export interface CtProject {
  org: { id: string; slug: string };
  workspace: { id: string };
  labels: { id: string; name: string; label_type: string }[];
  dataset: { id: string };
}

/** Creates a CT scans workspace with shape labels named after
 *  TotalSegmentator's structures, a slice-mark label and a dataset. The test
 *  scan is uploaded to the dataset unless `upload: false`. */
export async function seedCtProject(
  req: APIRequestContext,
  user: SeededUser,
  opts: { upload?: boolean } = {},
): Promise<CtProject> {
  const stamp = uniqueStamp();
  const headers = auth(user);
  const org = await jsonOk<CtProject['org']>(
    await postWithRetry(
      req,
      '/api/organizations',
      { name: `E2E CT ${stamp}`, slug: `e2e-ct-${stamp}` },
      headers,
    ),
    'create org',
  );
  const workspace = await jsonOk<Created>(
    await postWithRetry(
      req,
      `/api/workspaces?organization_id=${org.id}`,
      { name: 'E2E CT', slug: `e2e-ct-ws-${stamp}`, kind: 'ct' },
      headers,
    ),
    'create CT workspace',
  );
  const labels: CtProject['labels'] = [];
  // Made in this order, they are numbered Kidney 1, Liver 2, Spleen 3.
  for (const [name, label_type, color] of [
    ['Kidney', 'shape', '#22c55e'],
    ['Liver', 'shape', '#f97316'],
    ['Spleen', 'shape', '#a855f7'],
    ['Contrast', 'event', '#0ea5e9'],
  ] as const) {
    labels.push(
      await jsonOk<CtProject['labels'][number]>(
        await postWithRetry(
          req,
          '/api/labels',
          { workspace_id: workspace.id, name, color, label_type },
          headers,
        ),
        `create label ${name}`,
      ),
    );
  }
  const dataset = await jsonOk<Created>(
    await postWithRetry(
      req,
      `/api/datasets?workspace_id=${workspace.id}`,
      { name: 'E2E Abdomen' },
      headers,
    ),
    'create dataset',
  );
  if (opts.upload !== false) await uploadTinyCt(req, user, dataset.id);
  return { org, workspace, labels, dataset };
}

async function uploadTinyCt(req: APIRequestContext, user: SeededUser, datasetId: string) {
  const res = await req.post(`/api/media/${datasetId}/upload`, {
    headers: auth(user),
    multipart: {
      file: {
        name: 'tiny-ct.nii.gz',
        mimeType: 'application/gzip',
        buffer: readFileSync(TINY_CT),
      },
    },
  });
  expect(res.ok(), `upload -> ${res.status()} ${await res.text()}`).toBeTruthy();
  await expect
    .poll(
      async () => {
        const r = await req.get(`/api/datasets/${datasetId}`, { headers: auth(user) });
        const d = (await r.json()) as { video_status: string; video_error?: string | null };
        return `${d.video_status}${d.video_error ? `: ${d.video_error}` : ''}`;
      },
      { timeout: 120_000, intervals: [1000] },
    )
    .toBe('ready');
}

export async function newSample(
  req: APIRequestContext,
  user: SeededUser,
  datasetId: string,
  body: Record<string, unknown>,
): Promise<{ id: string; name: string }> {
  return jsonOk<{ id: string; name: string }>(
    await postWithRetry(req, `/api/samples?dataset_id=${datasetId}`, body, auth(user)),
    `create sample ${JSON.stringify(body)}`,
  );
}

/** Open a sample in the editor and wait for the scan to show. */
export async function openScan(page: Page, sampleId: string) {
  await page.goto(`/editor/${sampleId}`);
  await expect(page.getByTestId('scan-axial')).toBeVisible({ timeout: 30_000 });
  // The coronal view appears once the scan's voxels have loaded.
  await expect(page.getByTestId('scan-coronal')).toBeVisible();
  const keep = page.getByRole('button', { name: 'Keep Current' });
  if (await keep.isVisible().catch(() => false)) await keep.click();
  // Editing starts once the saved annotations are in.
  await expect(page.getByText('Loading saved annotations')).toHaveCount(0);
}

/** The slice number the counter shows (from 1). */
export async function slice(page: Page): Promise<number> {
  const text = await page.getByTitle('Click to edit slice').innerText();
  return Number(text.trim());
}

/** Checks that the editor still receives keys: E moves one slice forward and
 *  Q one back. Keys must keep working after a click in any control (for
 *  example after picking the brush size). */
export async function expectKeysWork(page: Page, why: string) {
  const before = await slice(page);
  const forward = before < TINY_CT_SLICES;
  await page.keyboard.press(forward ? 'e' : 'q');
  await expect
    .poll(() => slice(page), { message: `E/Q after ${why}` })
    .toBe(forward ? before + 1 : before - 1);
  await page.keyboard.press(forward ? 'q' : 'e');
  await expect.poll(() => slice(page)).toBe(before);
}

/** Checks that a CT page uses no video words (frame, fps, video), which do not
 *  apply to a scan, nor the other words in the `bad` pattern below, which the
 *  UI text avoids. It checks the text on screen and the titles, labels and
 *  placeholders of the controls. */
export async function expectScanWords(page: Page, where: string) {
  const found = await page.evaluate(() => {
    const texts = [document.body.innerText];
    for (const el of Array.from(
      document.querySelectorAll('[title], [aria-label], [placeholder]'),
    )) {
      if ((el as HTMLElement).closest('[data-words-ok]')) continue;
      texts.push(
        el.getAttribute('title') ?? '',
        el.getAttribute('aria-label') ?? '',
        el.getAttribute('placeholder') ?? '',
      );
    }
    const bad = /\b(frames?|fps|videos?|holds?|holding|held)\b/i;
    return texts
      .flatMap((t) => t.split('\n'))
      .map((t) => t.trim())
      .filter((t) => bad.test(t))
      .slice(0, 10);
  });
  expect(found, `video words or "hold" on ${where}`).toEqual([]);
}

/** The middle of a view, and a point offset from it in pixels. */
export async function viewPoint(page: Page, testId: string, dx = 0, dy = 0) {
  const box = (await page.getByTestId(testId).boundingBox())!;
  return { x: box.x + box.width / 2 + dx, y: box.y + box.height / 2 + dy };
}

/** A drag with the mouse button down, in small steps as a hand would move. */
export async function drag(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}

/** A saved shape, by the fields the CT specs check. */
interface SavedShape {
  frame_number: number;
  group_id: number;
  label_id: string;
  type: string;
}

/** The user's saved shapes on a sample, from the server. */
export async function savedShapes(
  req: APIRequestContext,
  user: SeededUser,
  sampleId: string,
): Promise<SavedShape[]> {
  const r = await req.get(`/api/annotations?sample_id=${sampleId}`, { headers: auth(user) });
  expect(r.ok(), `annotations -> ${r.status()}`).toBeTruthy();
  return (await r.json()) as SavedShape[];
}

/** Objects listed for the slice on screen (ObjectSidebar). */
export async function objectsHere(page: Page): Promise<number> {
  const count = page.getByTestId('frame-object-count');
  if (!(await count.isVisible().catch(() => false))) return 0;
  return Number((await count.innerText()).trim() || '0');
}

/** The title of the toolbar's active tool button. */
export async function activeTool(page: Page): Promise<string> {
  return page.evaluate(() => {
    const on = Array.from(document.querySelectorAll('button[title]')).find(
      (b) =>
        /\(\d\)$|Select \(Esc\)/.test(b.getAttribute('title') ?? '') &&
        b.getAttribute('aria-pressed') === 'true',
    );
    return on?.getAttribute('title') ?? '';
  });
}

/** Go to a slice (from 1) with the keys. */
export async function goToSlice(page: Page, n: number) {
  await page.keyboard.press('Home');
  for (let i = 1; i < n; i++) await page.keyboard.press('e');
  await expect.poll(() => slice(page)).toBe(n);
}

/** A second person, an annotator in the org (as review.spec.ts registers one). */
export async function registerAnnotator(
  req: APIRequestContext,
  orgSlug: string,
  owner: SeededUser,
): Promise<SeededUser> {
  const annotator = await registerUser(req, 'ct-annotator', { fullName: 'CT Annotator' });
  await jsonOk(
    await postWithRetry(
      req,
      `/api/organizations/${orgSlug}/members`,
      { email: annotator.email, role: 'annotator' },
      auth(owner),
    ),
    `add ${annotator.email} to ${orgSlug}`,
  );
  return annotator;
}

/** Whether the stack runs SAM2 (AI Segment, Track) or TotalSegmentator. The
 *  CI stack runs neither (no GPU, no models): those tests skip there. */
export async function serviceUp(
  req: APIRequestContext,
  user: SeededUser,
  which: 'sam2' | 'totalseg',
): Promise<boolean> {
  const url = which === 'sam2' ? '/api/ai/status' : '/api/segment/structures';
  const r = await req.get(url, { headers: auth(user) });
  return r.ok() && ((await r.json()) as { available?: boolean }).available === true;
}
