// Shared steps of the workflow suite: people who sign up and sign in through the pages, the
// organization and workspace pages, and the editor. Checks against the API use each person's
// own token, as the pages do.
import {
  expect,
  type APIResponse,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { CODE_BAND, CODE_BITS } from './media';

export const OUT = fileURLToPath(new URL('../../test-results/workflows/', import.meta.url));
mkdirSync(OUT, { recursive: true });

// ── Progress ──

/** Steps of one workflow, printed as done/total and written to its log. */
export class Steps {
  private done = 0;
  private readonly log: string;
  constructor(
    readonly name: string,
    readonly total: number,
  ) {
    mkdirSync(join(OUT, name), { recursive: true });
    this.log = join(OUT, name, 'run.log');
    writeFileSync(this.log, `${new Date().toISOString()} ${name}\n`);
  }
  step(m: string) {
    this.done += 1;
    const line = `[${name(this.name)} ${this.done}/${this.total}] ${m}`;
    process.stdout.write(`${line}\n`);
    appendFileSync(this.log, `${line}\n`);
  }
  note(m: string) {
    process.stdout.write(`    ${m}\n`);
    appendFileSync(this.log, `    ${m}\n`);
  }
  /** A picture of the page, in the workflow's folder. */
  shot(p: Page, label: string) {
    return p
      .screenshot({
        path: join(OUT, this.name, `${String(this.done).padStart(2, '0')}-${label}.png`),
        timeout: 10_000,
      })
      .catch(() => {});
  }
}
const name = (n: string) => n.replace(/^\d+-/, '');

let seq = 0;
/** A short value unique to this run, for names, slugs and email addresses. */
export function unique(): string {
  seq += 1;
  return `${Date.now().toString(36)}${seq}${randomBytes(2).toString('hex')}`;
}

// ── Pace ──

// The server takes up to 300 requests a minute from one person on its general budget (video
// segments, thumbnails, signing in, uploads, reprocessing and exports have budgets of their
// own). A person working needs far fewer; these workflows move much faster than a person. So
// each person's general requests are counted here, from their windows and from the checks made
// with their token, and a page load waits while that person sent more than PACE in the last
// minute.
const PACE = 200;
const OWN_BUDGET = [
  /^\/api\/media\/[^/]+\/hls\//,
  /^\/api\/media\/[^/]+\/thumbnail/,
  /^\/api\/auth\/(login|register|refresh|me\/password)/,
  /\/upload$/,
  /\/reprocess$/,
  /^\/api\/exports\/(?!sample\/)/,
];
const sentAt = new Map<string, number[]>();
function counted(method: string, url: string): boolean {
  const path = new URL(url, 'http://x').pathname;
  if (!path.startsWith('/api/')) return false;
  if (method === 'OPTIONS') return false;
  return !OWN_BUDGET.some((r) => r.test(path));
}
function noteSent(who: string, method: string, url: string) {
  if (!counted(method, url)) return;
  const list = sentAt.get(who) ?? [];
  list.push(Date.now());
  sentAt.set(who, list);
}
async function pace(page: Page, who: string) {
  for (;;) {
    const now = Date.now();
    const recent = (sentAt.get(who) ?? []).filter((t) => now - t < 60_000);
    sentAt.set(who, recent);
    if (recent.length <= PACE) return;
    await page.waitForTimeout(recent[recent.length - PACE - 1]! + 60_000 - now + 100);
  }
}
/** Counts the person's requests from this window, and paces its page loads. */
function watch(context: BrowserContext, who: string) {
  context.on('request', (r) => noteSent(who, r.method(), r.url()));
  const paced = (page: Page) => {
    const goto = page.goto.bind(page);
    const reload = page.reload.bind(page);
    page.goto = async (...args: Parameters<Page['goto']>) => {
      await pace(page, who);
      return goto(...args);
    };
    page.reload = async (...args: Parameters<Page['reload']>) => {
      await pace(page, who);
      return reload(...args);
    };
  };
  context.on('page', paced);
  for (const page of context.pages()) paced(page);
}

// ── People ──

export interface Person {
  fullName: string;
  email: string;
  password: string;
  id: string;
  context: BrowserContext;
  page: Page;
  token: string;
}

async function login(page: Page, email: string, password: string): Promise<string> {
  const r = await page.request.post('/api/auth/login', { data: { email, password } });
  expect(r.ok(), `login ${email} -> ${r.status()}`).toBeTruthy();
  return ((await r.json()) as { access_token: string }).access_token;
}

/** Signs in on the sign-in page, in this person's own browser window. */
async function signInPage(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/\/login/, { timeout: 30_000 });
}

/**
 * A new person: signs up on the sign-up page and then signs in, in a browser window of their
 * own. The password is made here and never written anywhere.
 */
export async function signUp(browser: Browser, fullName: string): Promise<Person> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const email = `${fullName.toLowerCase().replace(/[^a-z]+/g, '.')}.${unique()}@example.com`;
  watch(context, email);
  const page = await context.newPage();
  const password = `Wf-${randomBytes(9).toString('base64url')}a1!`;
  await page.goto('/register');
  await page.getByLabel('Full name').fill(fullName);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  // Signed in at once; the sign-in page only when the server asks for it.
  await expect(page).not.toHaveURL(/\/register/, { timeout: 30_000 });
  if (/\/login/.test(page.url())) await signInPage(page, email, password);
  const token = await login(page, email, password);
  const me = (await (
    await page.request.get('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } })
  ).json()) as { id: string };
  return { fullName, email, password, id: me.id, context, page, token };
}

/** The same person in a second browser window (a second device), signed in on the page. */
export async function secondWindow(browser: Browser, p: Person): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  watch(context, p.email);
  const page = await context.newPage();
  await signInPage(page, p.email, p.password);
  return page;
}

/** A call to the API as this person, signing in again when the token has expired. */
export async function api<T = unknown>(
  p: Person,
  method: string,
  path: string,
  data?: unknown,
): Promise<T> {
  const r = await send(p, method, path, data);
  const text = await r.text();
  expect(r.ok(), `${method} ${path} -> ${r.status()} ${text.slice(0, 300)}`).toBeTruthy();
  return (text ? JSON.parse(text) : null) as T;
}
export async function send(
  p: Person,
  method: string,
  path: string,
  data?: unknown,
): Promise<APIResponse> {
  const go = () => {
    noteSent(p.email, method, path);
    return p.page.request.fetch(path, {
      method,
      data,
      headers: { Authorization: `Bearer ${p.token}` },
    });
  };
  let r = await go();
  if (r.status() === 401) {
    p.token = await login(p.page, p.email, p.password);
    r = await go();
  }
  return r;
}

// ── Pages ──

/** The open dialog with this title. */
export const dialog = (page: Page, title: string | RegExp): Locator =>
  page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title }) });

export async function createOrganization(
  owner: Person,
  orgName: string,
): Promise<{ id: string; slug: string }> {
  const page = owner.page;
  await page.goto('/');
  const create = page.getByRole('button', { name: /^(New organization|Create an organization)$/ });
  await create.first().click();
  const d = dialog(page, 'New Organization');
  await d.getByLabel('Organization name').fill(orgName);
  const slug = await d.getByLabel('Slug').inputValue();
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d).toHaveCount(0);
  const org = await api<{ id: string; slug: string }>(owner, 'GET', `/api/organizations/${slug}`);
  return { id: org.id, slug: org.slug };
}

export type OrgRole = 'Admin' | 'Manager' | 'Annotator';

/** Adds an account to the organization on its Members page, as `by`. */
export async function addMember(by: Person, slug: string, who: Person, role: OrgRole) {
  const page = by.page;
  if (!page.url().endsWith(`/org/${slug}/settings`)) await page.goto(`/org/${slug}/settings`);
  await page.getByRole('button', { name: 'Add member' }).first().click();
  const d = dialog(page, 'Add Member');
  await d.getByLabel('Email address').fill(who.email);
  await d.getByLabel('Role').selectOption({ label: role });
  if (role !== 'Annotator') await d.getByLabel('Your own password').fill(by.password);
  await d.getByRole('button', { name: 'Add member' }).click();
  await expect(d).toHaveCount(0);
  await expect(page.getByRole('cell', { name: new RegExp(who.fullName) }).first()).toBeVisible();
}

/** Changes a member's role on the Members page, confirming with `by`'s password when asked. */
export async function changeRole(by: Person, slug: string, who: Person, role: OrgRole | 'Owner') {
  const page = by.page;
  if (!page.url().endsWith(`/org/${slug}/settings`)) await page.goto(`/org/${slug}/settings`);
  await page.getByLabel(`Role of ${who.fullName}`).selectOption({ label: role });
  const confirm = page.getByRole('dialog').filter({ has: page.getByLabel('Your password') });
  if (await confirm.isVisible({ timeout: 2000 }).catch(() => false)) {
    await confirm.getByLabel('Your password').fill(by.password);
    await confirm.getByRole('button', { name: 'Change role' }).click();
    await expect(confirm).toHaveCount(0);
  }
  await expect(page.getByLabel(`Role of ${who.fullName}`)).toHaveValue(role.toLowerCase());
}

export async function removeMember(by: Person, slug: string, who: Person) {
  const page = by.page;
  if (!page.url().endsWith(`/org/${slug}/settings`)) await page.goto(`/org/${slug}/settings`);
  const row = page.getByRole('row').filter({ hasText: who.email });
  await row.getByRole('button', { name: 'Remove member' }).click();
  const d = dialog(page, 'Remove Member');
  await d.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(d).toHaveCount(0);
  await expect(page.getByRole('row').filter({ hasText: who.email })).toHaveCount(0);
}

/** A workspace made on the organization's page; returns its id. */
export async function createWorkspace(
  by: Person,
  slug: string,
  wsName: string,
  kind: 'video' | 'ct',
): Promise<string> {
  const page = by.page;
  await page.goto(`/org/${slug}`);
  await page
    .getByRole('button', { name: /New workspace/ })
    .first()
    .click();
  const d = dialog(page, 'New workspace');
  await d.getByRole('radio', { name: kind === 'ct' ? /DICOM or NIfTI/ : /Videos/ }).click();
  await d.getByLabel('Workspace name').fill(wsName);
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d).toHaveCount(0);
  const list = await api<{ id: string; name: string }[]>(
    by,
    'GET',
    `/api/workspaces?organization_slug=${slug}`,
  ).catch(() => [] as { id: string; name: string }[]);
  let ws = list.find((w) => w.name === wsName);
  if (!ws) {
    const org = await api<{ id: string }>(by, 'GET', `/api/organizations/${slug}`);
    ws = (
      await api<{ id: string; name: string }[]>(
        by,
        'GET',
        `/api/workspaces?organization_id=${org.id}`,
      )
    ).find((w) => w.name === wsName);
  }
  expect(ws, `workspace ${wsName}`).toBeTruthy();
  return ws!.id;
}

// ── Editor ──

export async function openEditor(page: Page, sampleId: string, scan = false) {
  await page.goto(`/editor/${sampleId}`);
  await expect(page.getByTestId(scan ? 'scan-axial' : 'annotation-canvas')).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByText('Loading saved annotations')).toHaveCount(0, { timeout: 60_000 });
  await expect(page.getByText(/^Loading (frame|slice)/)).toHaveCount(0, { timeout: 60_000 });
  await page.waitForTimeout(800);
}
/** The question asked when a sample opens, if any; answered with `button`. */
export async function answerStatusPrompt(
  page: Page,
  button = 'Keep Current',
): Promise<string | null> {
  const d = page.getByRole('dialog').filter({ hasText: 'Change Sample Status' });
  if (!(await d.isVisible({ timeout: 4000 }).catch(() => false))) return null;
  const text = (await d.innerText()).replace(/\n+/g, ' / ');
  const wanted = d.getByRole('button', { name: button, exact: true });
  if (button !== 'Keep Current' && (await wanted.isVisible())) {
    // The prompt closes as the change starts, before the server has it: wait for its answer.
    // When someone else changed the status first, the page sends nothing and says so.
    const changed = page
      .waitForResponse(
        (r) => /\/api\/samples\/[^/]+\/status$/.test(r.url()) && r.request().method() === 'PUT',
        { timeout: 60_000 },
      )
      .then((r) => (r.ok() ? 'changed' : `refused (${r.status()})`))
      .catch(() => 'no answer');
    const unchanged = page
      .getByText(/so (its status was not changed|there is nothing to start)/)
      .first()
      .waitFor({ timeout: 60_000 })
      .then(() => 'unchanged')
      .catch(() => 'no answer');
    await wanted.click();
    expect(['changed', 'unchanged']).toContain(await Promise.race([changed, unchanged]));
  } else {
    await d.getByRole('button', { name: 'Keep Current', exact: true }).click();
  }
  await expect(d).toHaveCount(0);
  return text;
}
/**
 * A button of the Sample window (Mark Complete, Approve, ...). A question that follows (approve
 * with open issues, send back) is answered with its button of the same name. Returns the text
 * of the window or the question after the press.
 */
export async function sampleAction(page: Page, button: string): Promise<string> {
  await page.getByRole('button', { name: 'Sample details and status' }).click();
  const d = page.getByRole('dialog').last();
  await expect(d).toBeVisible();
  await d.getByRole('button', { name: button, exact: true }).click();
  await page.waitForTimeout(1200);
  const ask = page.getByRole('dialog').last();
  const text = (await ask.innerText().catch(() => '')).replace(/\n+/g, ' / ');
  const yes = ask.getByRole('button', { name: new RegExp(`^${button}`) });
  if (
    (await ask.isVisible().catch(() => false)) &&
    (await yes.count()) > 0 &&
    !(await d
      .getByRole('button', { name: button, exact: true })
      .isVisible()
      .catch(() => false))
  ) {
    await yes.last().click();
    await page.waitForTimeout(1200);
  }
  for (let i = 0; i < 2; i++)
    if (
      await page
        .getByRole('dialog')
        .last()
        .isVisible()
        .catch(() => false)
    )
      await page.keyboard.press('Escape');
  return text;
}
const counter = (page: Page) => page.getByTitle(/Click to edit (frame|slice)/);
export async function frameNow(page: Page): Promise<number> {
  return Number((await counter(page).innerText()).trim());
}
/**
 * The number carried by the picture the editor shows (a video made by codedVideo), read from
 * its video element; null before a picture is there.
 */
export async function shownFrame(page: Page): Promise<number | null> {
  return page.evaluate(
    ({ bits, band }) => {
      const v = document.querySelector('video');
      if (!v || !v.videoWidth) return null;
      const c = document.createElement('canvas');
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(v, 0, 0);
      const y = Math.floor((c.height * band) / 2);
      let n = 0;
      for (let i = 0; i < bits; i++) {
        const x = Math.floor(((i + 0.5) * c.width) / bits);
        n = n * 2 + (ctx.getImageData(x, y, 1, 1).data[0]! > 128 ? 1 : 0);
      }
      return n;
    },
    { bits: CODE_BITS, band: CODE_BAND },
  );
}
/** Types a frame (or slice) number into the counter. */
export async function goTo(page: Page, n: number) {
  await page.keyboard.press('Escape');
  await counter(page).click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type(String(n));
  await page.keyboard.press('Enter');
  await expect(counter(page)).toHaveText(String(n));
  await expect(page.getByText(/^Loading (frame|slice)/)).toHaveCount(0, { timeout: 30_000 });
  await page.waitForTimeout(400);
}
/** Ctrl+S, waiting for the save itself. */
export async function save(page: Page) {
  await expect(page.getByText('Unsaved').first()).toBeVisible({ timeout: 15_000 });
  const done = page.waitForResponse(
    (r) => /\/api\/annotations/.test(r.url()) && r.request().method() !== 'GET',
    { timeout: 30_000 },
  );
  await page.keyboard.press('Control+s');
  await done.catch(() => {});
  await expect(page.getByText('Unsaved')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByText(/^Saving/)).toHaveCount(0, { timeout: 30_000 });
  await page.waitForTimeout(400);
}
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

// ── API reads ──

export interface Annotation {
  id: string;
  sample_id: string;
  label_id: string;
  frame_number: number;
  annotation_type: string;
  created_by_id: string;
  source: string;
  is_final?: boolean;
  geometry: Record<string, unknown> & {
    points?: number[][];
    frame_start?: number;
    frame_end?: number;
    text?: string;
  };
}
export const annotations = (p: Person, sampleId: string) =>
  api<Annotation[]>(p, 'GET', `/api/annotations?sample_id=${sampleId}`);

export interface DatasetRow {
  id: string;
  name: string;
  video_status: string;
  video_error?: string | null;
  video_warning?: string | null;
  fps: number | null;
  source_fps?: number | null;
  frame_count: number | null;
  width: number | null;
  height: number | null;
  media_kind: string;
  has_sound?: boolean;
  stream_quality?: string | null;
}

/** Waits for a dataset's video or scan to be ready (or fails with its error). */
export async function untilReady(p: Person, datasetId: string, minutes = 10): Promise<DatasetRow> {
  let d: DatasetRow | undefined;
  await expect
    .poll(
      async () => {
        d = await api<DatasetRow>(p, 'GET', `/api/datasets/${datasetId}`);
        return d.video_status === 'error' ? `error: ${d.video_error}` : d.video_status;
      },
      { timeout: minutes * 60_000, intervals: [2000] },
    )
    .toBe('ready');
  return d!;
}

// ── Workspace pages ──

export type LabelKind = 'shape' | 'event' | 'text';
export const wsUrl = (slug: string, wsId: string) => `/org/${slug}/ws/${wsId}`;

/** Picks an item of the workspace page's "Workspace actions" menu. */
export async function workspaceAction(page: Page, item: string) {
  await page.getByRole('button', { name: 'Workspace actions' }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

/** A label made on the Labels page. */
export async function addLabel(
  by: Person,
  slug: string,
  wsId: string,
  labelName: string,
  kind: LabelKind,
  color?: string,
) {
  const page = by.page;
  await page.goto(`${wsUrl(slug, wsId)}/labels/${kind}`);
  await page.getByRole('button', { name: 'New label' }).click();
  const d = dialog(page, 'New Label');
  await d.getByLabel('Name').fill(labelName);
  await d.getByLabel('Type').selectOption(kind);
  if (color) await d.getByRole('button', { name: `Color ${color}` }).click();
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d).toHaveCount(0);
  await expect(page.getByText(labelName, { exact: true }).first()).toBeVisible();
}

export interface LabelRow {
  id: string;
  name: string;
  color: string;
  label_type: string;
  free_text?: boolean;
  position?: number;
}
export const labels = (p: Person, wsId: string) =>
  api<LabelRow[]>(p, 'GET', `/api/labels?workspace_id=${wsId}`);

/**
 * An empty dataset, ready for uploadOne; returns its id. The workspace page has no button for
 * this (datasets come from uploads), so it is made through the API, and the workspace page then
 * shows it.
 */
export async function createDataset(
  by: Person,
  slug: string,
  wsId: string,
  dsName: string,
): Promise<string> {
  const ds = await api<DatasetRow>(by, 'POST', `/api/datasets?workspace_id=${wsId}`, {
    name: dsName,
  });
  const page = by.page;
  await page.goto(wsUrl(slug, wsId));
  await expect(page.getByRole('main').getByRole('link', { name: dsName }).first()).toBeVisible();
  return ds.id;
}

export interface UploadChoices {
  /** Frame rate to bring the video down to; the original when absent. */
  fps?: number;
  /** A quality radio label, such as "720p at most"; the original when absent. */
  quality?: string | RegExp;
  keepSound?: boolean;
}

/**
 * Picks a file on the dataset page and uploads it with the choices given, waiting until it is
 * sent in full (a page load before that cancels it). A scan has no choices.
 */
export async function uploadOne(
  by: Person,
  slug: string,
  wsId: string,
  dsId: string,
  file: string,
  choices: UploadChoices = {},
  scan = false,
) {
  const page = by.page;
  await page.goto(`${wsUrl(slug, wsId)}/ds/${dsId}`);
  await page.getByLabel(scan ? 'Scan file' : 'Video file').setInputFiles(file);
  if (!scan) {
    const d = page.getByRole('dialog');
    await expect(d.getByRole('button', { name: 'Upload' })).toBeVisible({ timeout: 30_000 });
    if (choices.quality) await d.getByLabel(choices.quality).check();
    if (choices.fps) await d.getByLabel('Frame rate').selectOption(String(choices.fps));
    if (choices.keepSound === false) await d.getByLabel('Keep the sound').uncheck();
    await d.getByRole('button', { name: 'Upload' }).click();
    await expect(d).toHaveCount(0);
  }
  await expect
    .poll(async () => (await api<DatasetRow>(by, 'GET', `/api/datasets/${dsId}`)).video_status, {
      timeout: 10 * 60_000,
      intervals: [500],
    })
    .toMatch(/^(processing|ready)$/);
}

export interface SampleChoice {
  name: string;
  kind?: 'whole' | 'range' | 'reduced' | 'random' | 'even';
  /** Frames (or slices) as shown, for a range. */
  start?: number;
  end?: number;
  fps?: number;
  percent?: number;
}

/** A sample made with the New sample dialog of the dataset page; returns its id. */
export async function createSample(
  by: Person,
  slug: string,
  wsId: string,
  dsId: string,
  c: SampleChoice,
): Promise<string> {
  const page = by.page;
  const url = `${wsUrl(slug, wsId)}/ds/${dsId}`;
  if (!page.url().endsWith(url)) await page.goto(url);
  await page.getByRole('button', { name: 'New sample' }).click();
  const d = page.getByRole('dialog');
  await d.getByLabel('Sample name').fill(c.name);
  const kind = c.kind ?? 'whole';
  if (kind === 'range') {
    await d.getByRole('button', { name: /^(Frame range|Slice range)$/ }).click();
    if (c.start !== undefined) await d.getByLabel(/^Start (frame|slice)$/).fill(String(c.start));
    if (c.end !== undefined) await d.getByLabel(/^End (frame|slice)$/).fill(String(c.end));
  } else if (kind === 'reduced') {
    await d.getByRole('button', { name: 'Reduce fps' }).click();
    await d.getByLabel('Frames per second').fill(String(c.fps ?? 5));
  } else if (kind === 'random' || kind === 'even') {
    await d.getByRole('button', { name: 'Sampled' }).click();
    await d.getByRole('button', { name: kind === 'random' ? 'Random' : 'Evenly spaced' }).click();
    await d.getByLabel(/^Percent of/).fill(String(c.percent ?? 10));
  }
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d).toHaveCount(0);
  const list = await api<{ id: string; name: string }[]>(
    by,
    'GET',
    `/api/samples?dataset_id=${dsId}`,
  );
  const s = list.find((x) => x.name === c.name);
  expect(s, `sample ${c.name}`).toBeTruthy();
  return s!.id;
}

/** "Mia Manager" gives "mia". */
type FirstName<S extends string> = S extends `${infer F} ${string}` ? Lowercase<F> : Lowercase<S>;
export interface Team<K extends string = string> {
  owner: Person;
  org: { id: string; slug: string };
  people: Record<K, Person>;
}
/**
 * An owner with an organization and the people given (full name to role), signed up and added
 * through the pages, as in workflow 1.
 */
export async function team<P extends Record<string, OrgRole>>(
  browser: Browser,
  orgLabel: string,
  people: P,
): Promise<Team<FirstName<keyof P & string>>> {
  const owner = await signUp(browser, 'Olivia Owner');
  const org = await createOrganization(owner, `${orgLabel} ${unique()}`);
  const out: Record<string, Person> = {};
  for (const [fullName, role] of Object.entries(people)) {
    const p = await signUp(browser, fullName);
    await addMember(owner, org.slug, p, role);
    out[fullName.split(' ')[0]!.toLowerCase()] = p;
  }
  return { owner, org, people: out };
}
export async function closeAll(t: Team) {
  for (const p of [t.owner, ...Object.values(t.people)]) await p.context.close().catch(() => {});
}

/** Adds a member to a sample as annotator or reviewer, in the samples table of its dataset page. */
export async function assign(
  by: Person,
  slug: string,
  wsId: string,
  dsId: string,
  sampleName: string,
  who: Person,
  as: 'annotator' | 'reviewer',
) {
  const page = by.page;
  const url = `${wsUrl(slug, wsId)}/ds/${dsId}`;
  if (!page.url().endsWith(url)) await page.goto(url);
  const row = page.getByRole('row').filter({ hasText: sampleName });
  await row.getByLabel(`Add ${as}`).selectOption({ label: who.fullName });
  await expect(row.getByRole('button', { name: `Remove ${who.fullName}` })).toBeVisible();
}

// ── AI in the editor ──

/** The size of a video file, in its own pixels. */
export interface Size {
  width: number;
  height: number;
}
/**
 * A point on screen, from a point of the video file's own pixels. The picture on screen may be a
 * stream of another size, so the point is placed by its share of the file's width and height.
 */
export async function videoPoint(page: Page, x: number, y: number, size: Size) {
  const b = await page.evaluate(
    () => document.querySelector('video')!.getBoundingClientRect().toJSON() as DOMRect,
  );
  return { x: b.x + (x / size.width) * b.width, y: b.y + (y / size.height) * b.height };
}
/**
 * Shapes are stored in a space 720 pixels high whatever the video's size
 * (backend/src/services/annotation_space.py): a box of the file's pixels in that space.
 */
export function inSpace<T extends { x: number; y: number; width: number; height: number }>(
  b: T,
  size: Size,
): T {
  const k = 720 / size.height;
  return { ...b, x: b.x * k, y: b.y * k, width: b.width * k, height: b.height * k };
}
/** The toasts on screen, as one line. */
export async function toasts(page: Page): Promise<string> {
  // Errors are in an alert region, the other toasts in a status region.
  const all = [
    ...(await page
      .getByRole('alert')
      .allInnerTexts()
      .catch(() => [])),
    ...(await page
      .getByRole('status')
      .allInnerTexts()
      .catch(() => [])),
  ];
  return all.join(' | ').replace(/\n+/g, ' ');
}
/**
 * AI Segment: the tool's key, the label's key, a click on the object, then W keeps the outline.
 * Returns the time the AI took.
 */
export async function aiSegment(
  page: Page,
  labelKey: string,
  pt: { x: number; y: number },
): Promise<number> {
  await page.keyboard.press('Escape');
  await page.keyboard.press('3');
  await page.keyboard.press(labelKey);
  await expect(page.getByText('AI Segment (SAM2)').first()).toBeVisible();
  const t = Date.now();
  const answer = page.waitForResponse(
    (r) => r.url().includes('/api/ai/segment/point') && r.request().method() === 'POST',
    { timeout: 240_000 },
  );
  await page.mouse.click(pt.x, pt.y);
  const r = await answer;
  expect(r.status(), `AI Segment: ${(await r.text()).slice(0, 200)}`).toBe(200);
  await expect(page.getByText(/Starting AI…|Segmenting…/)).toBeHidden({ timeout: 60_000 });
  await page.keyboard.press('w');
  await page.waitForTimeout(500);
  return Date.now() - t;
}
/** A box drawn with the Rectangle tool and a label key, between two video pixels. */
export async function drawBoxOnVideo(
  page: Page,
  labelKey: string,
  a: { x: number; y: number },
  b: { x: number; y: number },
  size: Size,
) {
  await page.keyboard.press('Escape');
  await page.keyboard.press('2');
  await page.keyboard.press(labelKey);
  await drag(page, await videoPoint(page, a.x, a.y, size), await videoPoint(page, b.x, b.y, size));
  await page.keyboard.press('Escape');
}
export const LOCK_ICON = 'Locked until your Track run ends';
export const TRACKED_LOCKED = 'Tracked labels are locked until it ends';

export interface TrackRun {
  id: string;
  status: string;
  created_by_id: string;
  label_ids: string[] | null;
  frames_total: number;
  error?: string | null;
}
export interface TrackedObject {
  id: string;
  label_id: string;
  created_by_id?: string;
  start_frame: number;
  last_frame?: number | null;
}
export const tracking = (p: Person, sampleId: string) =>
  api<{ runs: TrackRun[]; objects: TrackedObject[] }>(
    p,
    'GET',
    `/api/tracking/samples/${sampleId}`,
  );

/** Waits until a workspace has `count` datasets, all ready; returns them by name. */
export async function allReady(
  p: Person,
  wsId: string,
  count: number,
  minutes = 15,
): Promise<Record<string, DatasetRow>> {
  let rows: DatasetRow[] = [];
  await expect
    .poll(
      async () => {
        rows = await api<DatasetRow[]>(p, 'GET', `/api/datasets?workspace_id=${wsId}`);
        const bad = rows.find((d) => d.video_status === 'error');
        if (bad) return `error in ${bad.name}: ${bad.video_error}`;
        return `${rows.filter((d) => d.video_status === 'ready').length}/${rows.length} of ${count}`;
      },
      { timeout: minutes * 60_000, intervals: [3000] },
    )
    .toBe(`${count}/${count} of ${count}`);
  return Object.fromEntries(rows.map((d) => [d.name, d]));
}

/** The Issues tab of the editor's side panel. */
export async function issuesTab(page: Page) {
  await page
    .getByRole('button', { name: /^Issues/ })
    .first()
    .click();
  await page.waitForTimeout(500);
}
export async function newIssue(page: Page, text: string) {
  await issuesTab(page);
  await page.getByRole('button', { name: 'New issue' }).click();
  await page.getByLabel('Issue description').fill(text);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByText(text)).toBeVisible();
}
export async function replyToIssue(page: Page, issue: string, text: string) {
  await issuesTab(page);
  await page.getByText(issue, { exact: true }).click();
  await page.getByLabel('Add comment').fill(text);
  await page.getByLabel('Send comment').click();
  await expect(page.getByText(text)).toBeVisible();
}
export const sampleStatus = async (p: Person, sampleId: string) =>
  (await api<{ status: string }>(p, 'GET', `/api/samples/${sampleId}`)).status;

/**
 * Tags a stretch in Events (or Slice marks) mode: [ on `from`, E `steps` times, the label's key.
 * `end` is the frame E reaches (on a sample at a reduced rate E skips frames). Keys are refused
 * while a frame loads, so the last frame is waited for.
 */
export async function tagStretch(
  page: Page,
  from: number,
  steps: number,
  key: string,
  end: number,
) {
  await goTo(page, from);
  await page.keyboard.press('[');
  for (let i = 0; i < steps; i++) await page.keyboard.press('e');
  await expect.poll(() => frameNow(page)).toBe(end);
  await expect(page.getByText(/^Loading (frame|slice)/)).toHaveCount(0);
  await page.waitForTimeout(300);
  await page.keyboard.press(key);
}
export interface SampleRow {
  id: string;
  name: string;
  sample_type: string;
  keyframes?: { clips?: number[][]; frames?: number[]; event?: string } | null;
}
export const samples = (p: Person, dsId: string) =>
  api<SampleRow[]>(p, 'GET', `/api/samples?dataset_id=${dsId}`);

/** Waits for the download a click starts and saves it in the workflow's folder; returns its path. */
export async function downloadFrom(
  page: Page,
  click: () => Promise<unknown>,
  folder: string,
): Promise<string> {
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 5 * 60_000 }), click()]);
  mkdirSync(join(OUT, folder), { recursive: true });
  const path = join(OUT, folder, dl.suggestedFilename());
  await dl.saveAs(path);
  return path;
}

/** The names of the files in a ZIP. */
export const unzipList = (zip: string): string[] =>
  execFileSync('python', [
    '-I',
    '-c',
    'import sys,zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))',
    zip,
  ])
    .toString()
    .trim()
    .split(/\r?\n/);
/** One file of a ZIP, as bytes. */
export const unzipBytes = (zip: string, name: string): Buffer =>
  execFileSync(
    'python',
    [
      '-I',
      '-c',
      'import sys,zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))',
      zip,
      name,
    ],
    { maxBuffer: 1 << 30 },
  );
/** One text file of a ZIP. */
export const unzipRead = (zip: string, name: string): string =>
  unzipBytes(zip, name).toString('utf8');

// ── Models ──

/** The epochs every training in the workflows runs: enough to see that it works. */
export const EPOCHS = 2;
export interface Job {
  status: string;
  epoch?: number;
  epochs?: number;
  message?: string;
}
export interface Sam2Model {
  model_id: string;
  name: string;
  uploaded?: boolean;
  label_name?: string | null;
  model_size?: string | null;
  created_at?: number;
}
export interface Detector {
  model_id: string;
  name: string;
  model_size: string;
  classes: { label_id: string | null; label_name: string | null }[];
  epochs_run?: number;
  uploaded?: boolean;
}
export interface Choice {
  all: string | null;
  labels: Record<string, string | null>;
  sizes?: Record<string, string>;
}

export const sam2Models = async (p: Person, ws: string) =>
  (await api<{ models: Sam2Model[] }>(p, 'GET', `/api/ai/finetune/models?workspace_id=${ws}`))
    .models;
export const detectors = async (p: Person, ws: string) =>
  (await api<{ models: Detector[] }>(p, 'GET', `/api/ai/detector/models?workspace_id=${ws}`))
    .models;
export const sam2Choice = (p: Person, ws: string) =>
  api<Choice>(p, 'GET', `/api/ai/finetune/choice?workspace_id=${ws}`);
export const detectorChoice = (p: Person, ws: string) =>
  api<Choice>(p, 'GET', `/api/ai/detector/choice?workspace_id=${ws}`);

/** Trains from the Models page at the smallest size. The form has no epoch count, so the start
 *  request the form sends is given 2 epochs on its way out; everything else is the form's own. */
export async function train(
  by: Person,
  slug: string,
  ws: string,
  kind: 'sam2' | 'yolo',
  o: { label?: string; labels?: string[]; name: string; oneIn?: number },
) {
  const P = by.page;
  await P.goto(`${wsUrl(slug, ws)}/models/shapes/train`);
  const form = P.getByRole('region', { name: 'Train a model' });
  await expect(form).toBeVisible({ timeout: 30_000 });
  await form.getByLabel('What to train').selectOption(kind);
  if (kind === 'sam2') {
    await form.getByLabel('Label', { exact: true }).selectOption({ label: o.label! });
    await form.getByLabel('Model size').selectOption('small');
  } else {
    const group = form.getByRole('group', { name: 'Labels to find' });
    for (const l of o.labels!) await group.getByRole('checkbox', { name: l }).check();
    await form.getByLabel('Detector size').selectOption('tiny');
  }
  await form.getByLabel('Train on').selectOption('all');
  if (o.oneIn) {
    await form.getByLabel(/^(Frames|Slices)$/).selectOption('step');
    await form.getByRole('spinbutton', { name: /^One (frame|slice) in$/ }).fill(String(o.oneIn));
  }
  await form.getByLabel(kind === 'sam2' ? 'Model name' : 'Detector name').fill(o.name);
  const path = kind === 'sam2' ? '/api/ai/finetune/start' : '/api/ai/detector/start';
  await P.route(`**${path}`, async (r) => {
    const body = r.request().postDataJSON() as Record<string, unknown>;
    body.epochs = EPOCHS;
    await r.continue({ postData: JSON.stringify(body) });
  });
  const start = form.getByRole('button', { name: 'Start training' });
  await expect(start).toBeEnabled({ timeout: 120_000 });
  await P.waitForTimeout(1000);
  const plan = (await form.innerText()).replace(/\n+/g, ' / ');
  const answered = P.waitForResponse(
    (r) => r.url().endsWith(path) && r.request().method() === 'POST',
    { timeout: 20 * 60_000 },
  );
  const t0 = Date.now();
  await start.click();
  const res = await answered;
  expect(res.status(), (await res.text()).slice(0, 300)).toBeLessThan(300);
  const { job_id } = (await res.json()) as { job_id: string };
  await P.unroute(`**${path}`);
  const statusPath = `/api/ai/${kind === 'sam2' ? 'finetune' : 'detector'}/status/${job_id}?workspace_id=${ws}`;
  let job: Job = { status: 'queued' };
  let epochs = 0;
  await expect
    .poll(
      async () => {
        job = await api<Job>(by, 'GET', statusPath);
        epochs = job.epochs ?? epochs;
        return job.status;
      },
      { timeout: 30 * 60_000, intervals: [3000] },
    )
    .toMatch(/^(done|error|cancelled)$/);
  expect(job.status, job.message).toBe('done');
  return {
    plan,
    epochs,
    message: job.message ?? '',
    seconds: Math.round((Date.now() - t0) / 1000),
  };
}

// ── Create clips from the workspace page ──

/** The row of a sample in the workspace Create clips dialog, by "dataset / sample". */
export function rowOf(d: Locator, label: string): Locator {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const [ds, name] = label.split(' / ') as [string, string];
  return d
    .getByRole('group', { name: 'Samples' })
    .locator('label')
    .filter({
      has: d.page().locator('span.block.truncate', {
        hasText: new RegExp(`^\\s*${esc(ds)}\\s*/\\s*${esc(name)}\\s*$`),
      }),
    });
}
/**
 * The workspace Create clips dialog opens with nothing ticked and nothing to create. "All
 * videos" (or "All scans") then ticks one sample of each; returns those ticked.
 */
export async function tickOneOfEach(d: Locator, scan = false): Promise<string[]> {
  await expect(d.getByRole('group', { name: 'Samples' })).toBeVisible();
  expect(await ticked(d)).toEqual([]);
  await expect(d.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
  await expect(d.getByText(/^In \d+ of \d+ (videos|scans)/)).toHaveCount(0);
  await d.getByRole('button', { name: scan ? 'All scans' : 'All videos', exact: true }).click();
  return ticked(d);
}
/** Unticks every sample of the dialog, then ticks these, by "dataset / sample". */
export async function tickOnly(d: Locator, rows: string[]) {
  await d.getByRole('button', { name: 'None', exact: true }).click();
  for (const r of rows) await rowOf(d, r).getByRole('checkbox').check();
  expect(await ticked(d)).toEqual(rows);
}
/** The samples ticked in the workspace Create clips dialog, as "dataset / sample". */
export async function ticked(d: Locator): Promise<string[]> {
  const out: string[] = [];
  for (const row of await d.getByRole('group', { name: 'Samples' }).locator('label').all())
    if (await row.getByRole('checkbox').isChecked())
      out.push((await row.locator('span.block.truncate').innerText()).replace(/\s+/g, ' ').trim());
  return out;
}
