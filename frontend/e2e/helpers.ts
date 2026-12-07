import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type APIRequestContext, type APIResponse, type Page } from '@playwright/test';
import { SESSION_HINT_KEY } from '../src/lib/sessionHint';

/**
 * Shared E2E scaffolding: seed a project through the API, then drive the real
 * UI. The login itself is created once per run by global-setup and reused (see
 * shared-user.ts); each spec still builds its own org/workspace/dataset so the
 * specs stay isolated from one another.
 */

export interface SeededUser {
  email: string;
  password: string;
  id: string;
  accessToken: string;
}

/** A record the server has just created, by the id the specs use. */
export interface Created {
  id: string;
}

export interface SeededProject {
  org: { id: string; slug: string };
  workspace: { id: string };
  labels: { id: string; name: string }[];
  dataset: { id: string };
}

/** The short video fixture, for the specs that need real video metadata. */
export const TINY_MP4 = fileURLToPath(new URL('./fixtures/tiny.mp4', import.meta.url));

/** A suffix that keeps names unique: specs run in parallel, and two that start
 *  in the same millisecond would otherwise make the same slug. */
export function uniqueStamp(): string {
  return `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Send a request again while it answers 429.
 *
 * The backend rate-limits per IP by design, and a whole suite comes from one
 * address. The intended setup runs the backend with
 * ANNOTATEHQ_RATE_LIMIT_ENABLED=false (see playwright.config.ts); this keeps
 * the suite going if someone forgets.
 */
async function retryOn429(send: () => Promise<APIResponse>, what: string): Promise<APIResponse> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const res = await send();
    if (res.status() !== 429) return res;
    await new Promise((r) => setTimeout(r, 7_000));
  }
  throw new Error(`${what}: still rate limited after retries`);
}

/** POST that waits out a 429 instead of failing the run (see retryOn429). */
export function postWithRetry(
  req: APIRequestContext,
  url: string,
  data: unknown,
  headers: Record<string, string> = {},
): Promise<APIResponse> {
  return retryOn429(() => req.post(url, { data, headers }), url);
}

/** PUT that waits out a 429 instead of failing the run (see retryOn429). */
export function putWithRetry(
  req: APIRequestContext,
  url: string,
  data: unknown,
  headers: Record<string, string> = {},
): Promise<APIResponse> {
  return retryOn429(() => req.put(url, { data, headers }), url);
}

/** The JSON body of a response that must have succeeded, as the type the spec expects. */
export async function jsonOk<T>(res: APIResponse, what: string): Promise<T> {
  expect(res.ok(), `${what} -> ${res.status()} ${await res.text()}`).toBeTruthy();
  return (await res.json()) as T;
}

/**
 * Sign the page's browser context in as `user` before the app loads, and
 * return a fresh access token for API calls (the one issued at global setup
 * expires after 15 minutes, and a long run outlasts it).
 *
 * The refresh token is an HttpOnly cookie, so no token goes into localStorage:
 * a login through the context's own request client stores the cookie in the
 * context's cookie jar, and the app's startup turns it into a session on the
 * first paint. Every call deliberately signs in again. Refresh tokens are
 * single-use and replaced on each refresh, so one stored at setup would work
 * for the first spec that started with it and be refused for every spec
 * after.
 *
 * A sign-in through the app also leaves a non-secret flag in localStorage
 * saying a session is worth resuming (its key comes from lib/sessionHint.ts).
 * Without it, the app goes straight to the login page at startup rather than
 * asking the server about a cookie it cannot see, so the helper sets the same
 * flag under the same key a real sign-in does.
 */
export async function applyAuth(page: Page, user: SeededUser): Promise<string> {
  const res = await postWithRetry(page.request, '/api/auth/login', {
    email: user.email,
    password: user.password,
  });
  expect(res.ok(), `login as ${user.email} -> ${res.status()} ${await res.text()}`).toBeTruthy();
  await page.addInitScript((key) => localStorage.setItem(key, '1'), SESSION_HINT_KEY);
  return ((await res.json()) as { access_token: string }).access_token;
}

export function auth(user: SeededUser) {
  return { Authorization: `Bearer ${user.accessToken}` };
}

/** Register and sign in another person, for the specs that need a second one
 *  beside the suite's shared user. */
export async function registerUser(
  req: APIRequestContext,
  label: string,
  { password = 'Colleague!passw0rd1', fullName = `${label} Person` } = {},
): Promise<SeededUser> {
  const email = `${label}-${uniqueStamp()}@example.com`;
  const registered = await jsonOk<Created>(
    await postWithRetry(req, '/api/auth/register', { email, password, full_name: fullName }),
    `register ${email}`,
  );
  const tokens = await jsonOk<{ access_token: string }>(
    await postWithRetry(req, '/api/auth/login', { email, password }),
    `login as ${email}`,
  );
  return { email, password, id: registered.id, accessToken: tokens.access_token };
}

export async function seedProject(
  req: APIRequestContext,
  user: SeededUser,
  opts: { labels?: string[] } = {},
): Promise<SeededProject> {
  const stamp = uniqueStamp();
  const headers = auth(user);
  const org = await jsonOk<SeededProject['org']>(
    await postWithRetry(
      req,
      '/api/organizations',
      { name: `E2E Org ${stamp}`, slug: `e2e-${stamp}` },
      headers,
    ),
    `create org e2e-${stamp}`,
  );
  const workspace = await jsonOk<Created>(
    await postWithRetry(
      req,
      `/api/workspaces?organization_id=${org.id}`,
      { name: 'E2E WS', slug: `e2e-ws-${stamp}` },
      headers,
    ),
    `create workspace in org ${org.id} (${org.slug})`,
  );
  const labels: SeededProject['labels'] = [];
  for (const name of opts.labels ?? ['E2E Label']) {
    labels.push(
      await jsonOk<SeededProject['labels'][number]>(
        await postWithRetry(
          req,
          '/api/labels',
          { workspace_id: workspace.id, name, color: '#ef4444' },
          headers,
        ),
        `create label ${name} in ws ${workspace.id}`,
      ),
    );
  }
  const dataset = await jsonOk<Created>(
    await postWithRetry(
      req,
      `/api/datasets?workspace_id=${workspace.id}`,
      { name: 'E2E Dataset' },
      headers,
    ),
    `create dataset in ws ${workspace.id}`,
  );
  return { org, workspace, labels, dataset };
}

/**
 * Upload the tiny fixture clip and wait for HLS processing. Only the specs that
 * need real video metadata (fps, frame count, keyframes) take this time; the
 * drawing specs run against a dataset with no video at all.
 */
export async function uploadFixtureVideo(
  req: APIRequestContext,
  user: SeededUser,
  datasetId: string,
  videoPath: string = TINY_MP4,
) {
  const res = await req.post(`/api/media/${datasetId}/upload`, {
    headers: auth(user),
    multipart: {
      file: { name: 'tiny.mp4', mimeType: 'video/mp4', buffer: readFileSync(videoPath) },
      stream_quality: '720p',
    },
  });
  expect(res.ok(), `upload -> ${res.status()} ${await res.text()}`).toBeTruthy();

  type VideoState = {
    video_status: string;
    video_error?: string;
    fps?: number;
    frame_count?: number;
  };
  let dataset: VideoState = { video_status: 'pending' };
  await expect
    .poll(
      async () => {
        const r = await req.get(`/api/datasets/${datasetId}`, { headers: auth(user) });
        dataset = (await r.json()) as VideoState;
        return dataset.video_status;
      },
      { timeout: 120_000, intervals: [1000] },
    )
    .toBe('ready');
  return dataset;
}

/** Delete the org (cascades workspaces/datasets/samples) so runs leave nothing
 *  behind, waiting out a rate limit. */
export async function cleanup(req: APIRequestContext, user: SeededUser, orgSlug: string) {
  await retryOn429(
    () =>
      req.delete(`/api/organizations/${orgSlug}`, {
        headers: auth(user),
        data: { password: user.password },
      }),
    `delete org ${orgSlug}`,
  );
}

/** Activate a drawing tool: the toolbar opens a label popover, and picking the
 *  label is what actually switches the tool. */
export async function pickTool(page: Page, toolTitle: string, labelName: string) {
  await page.getByTitle(toolTitle).click();
  await page.getByRole('button', { name: new RegExp(labelName) }).click();
}
