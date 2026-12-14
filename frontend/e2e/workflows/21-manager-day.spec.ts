// Workflow 21: a manager's day with the pages changed on 11 Dec, by clicks. The organization's
// settings tabs; the workspace header (the Workspace actions menu and Upload; Labels, AI Models
// and Insights are in the sidebar only), in a wide and a narrow window; what an annotator sees; renaming a dataset (and
// that an annotator cannot); the "No sound" sign and its reason; the timeline when the workspace
// has no label of the kind shown; and the line of a sample of clips on the dataset page.
import { test, expect, type Page } from '@playwright/test';
import {
  Steps,
  addLabel,
  answerStatusPrompt,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  openEditor,
  send,
  tagStretch,
  team,
  untilReady,
  uploadOne,
  wsUrl,
} from './helpers';
import { video } from './media';

/** The texts drawn on canvases since the last call, kept by a hook added before the page loads. */
const drawn = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __drawn?: string[] };
    const out = [...(w.__drawn ?? [])];
    w.__drawn = [];
    return out;
  });
/** Picks what the timeline shows, and returns the texts it then draws. */
async function timelineShows(page: Page, item: string): Promise<string[]> {
  await page.getByTitle('Filter which labels appear on timeline').click();
  const pick = page.getByRole('button', { name: item, exact: true });
  await expect(pick).toBeVisible();
  // Only what is drawn once the choice is made.
  await page.waitForTimeout(300);
  await drawn(page);
  await pick.click();
  await page.waitForTimeout(800);
  return drawn(page);
}
/** The header's links and buttons, left to right. */
const headerItems = (page: Page) =>
  page
    .getByRole('main')
    .locator('a, button')
    .evaluateAll((els) =>
      els
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return r.top < 260 && r.width > 0;
        })
        .map((e) => (e.textContent ?? '').trim() || e.getAttribute('aria-label') || '')
        .filter(Boolean),
    );

test("a manager's day: settings, workspace header, rename, sound sign, timeline, clips line @editor", async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  const s = new Steps('21-manager-day', 9);
  const quiet = video('quiet-25', { width: 640, height: 360, fps: 25, seconds: 12 });
  const loud = video('loud-25', { width: 640, height: 360, fps: 25, seconds: 12, sound: true });
  const t = await team(browser, 'Day Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  const M = mia.page;
  const slug = t.org.slug;

  // The organization's settings: General comes before Roles.
  await M.goto(`/org/${slug}/settings`);
  await expect(M.getByRole('tab').first()).toBeVisible();
  const tabs = (await M.getByRole('tab').allInnerTexts()).map((x) => x.trim());
  expect(tabs).toEqual(['Members', 'General', 'Roles']);
  s.step(`the organization's settings tabs: ${tabs.join(', ')}`);

  // The workspace header.
  const ws = await createWorkspace(mia, slug, 'Theatre', 'video');
  await M.goto(wsUrl(slug, ws));
  const pages = M.getByTestId('workspace-pages');
  await expect(M.getByRole('main').getByRole('button', { name: 'Upload videos' })).toBeVisible();
  const items = await headerItems(M);
  const order = ['Workspace actions', 'Upload videos'];
  expect(items.filter((x) => order.includes(x))).toEqual(order);
  // The workspace's pages are in the sidebar, not again in the header.
  for (const x of ['Labels', 'AI Models', 'Insights'])
    expect(items, `no ${x} in the header`).not.toContain(x);
  // Datasets come from uploads: no New dataset, and Upload is the dark main button.
  expect(
    items.some((x) => /new dataset/i.test(x)),
    'no New dataset',
  ).toBe(false);
  const upload = M.getByRole('main').getByRole('button', { name: 'Upload videos' });
  await expect(upload).toHaveClass(/btn-primary/);
  const uploadColour = await upload.evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(uploadColour, 'Upload videos is filled').not.toMatch(
    /^rgba?\(255, 255, 255|rgba\(0, 0, 0, 0\)/,
  );
  for (const [link, path, heading] of [
    ['Labels', '/labels', /Labels/],
    ['AI Models', '/models', /Models/],
    ['Insights', '/insights', /Insights/],
  ] as const) {
    await pages.getByRole('link', { name: link }).click();
    await expect(M).toHaveURL(new RegExp(`${path}(/|$)`));
    await expect(M.getByRole('heading', { name: heading }).first()).toBeVisible();
    await M.goBack();
    await expect(M.getByRole('main').getByRole('button', { name: 'Upload videos' })).toBeVisible();
  }
  s.step(
    `the workspace header, left to right: ${order.join(', ')}; no New dataset, no Labels, AI Models or Insights; Upload videos is the dark button (${uploadColour}); the sidebar's Labels, AI Models and Insights each open their page`,
  );

  // The Workspace actions menu, in a wide window and a narrow one: inside the window.
  const sizes: string[] = [];
  for (const width of [1440, 820, 600]) {
    await M.setViewportSize({ width, height: 900 });
    let sidebar = '';
    if (width < 768) {
      // A narrow window as it opens: the sidebar, if open, lies over the page until closed.
      await M.reload();
      await expect(M.getByRole('button', { name: 'Workspace actions' })).toBeVisible();
      const over = M.getByRole('button', { name: 'Close sidebar' });
      sidebar = (await over.isVisible())
        ? ', sidebar open over the page on load'
        : ', sidebar closed on load';
      if (await over.isVisible()) await over.click({ position: { x: width - 10, y: 450 } });
      await expect(over).toBeHidden();
    }
    await M.getByRole('button', { name: 'Workspace actions' }).click();
    const menu = M.getByRole('menu');
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    const menuItems = (await menu.getByRole('menuitem').allInnerTexts()).map((x) => x.trim());
    expect(menuItems).toEqual(['Create clips']);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    const wide = await M.evaluate(() => document.documentElement.scrollWidth);
    sizes.push(
      `${width} px: menu ${Math.round(box.x)} to ${Math.round(box.x + box.width)}, page ${wide} px wide${sidebar}`,
    );
    expect(wide).toBeLessThanOrEqual(width);
    await M.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  }
  await M.setViewportSize({ width: 1440, height: 900 });
  await M.getByRole('button', { name: 'Workspace actions' }).click();
  await M.getByRole('menuitem', { name: 'Create clips' }).click();
  await expect(M.getByRole('dialog').getByRole('heading', { name: 'Create clips' })).toBeVisible();
  await M.keyboard.press('Escape');
  await expect(M.getByRole('dialog')).toHaveCount(0);
  s.step(
    `Workspace actions holds Create clips, which opens its window; the menu stays inside the window at every width (${sizes.join('; ')})`,
  );

  // What the annotator sees.
  const A = anna.page;
  await A.goto(wsUrl(slug, ws));
  const annaPages = A.getByTestId('workspace-pages');
  await expect(annaPages.getByRole('link', { name: 'Insights' })).toBeVisible();
  for (const x of ['Labels', 'AI Models', 'Insights'])
    await expect(annaPages.getByRole('link', { name: x }), `Anna sees ${x}`).toBeVisible();
  const annaItems = await headerItems(A);
  for (const x of ['Workspace actions', 'Upload videos', 'Labels', 'AI Models', 'Insights'])
    expect(annaItems, `Anna does not see ${x} in the header`).not.toContain(x);
  s.step(
    'Anna, an annotator, has Labels, AI Models and Insights in the sidebar, and nothing in the header: no Workspace actions or upload',
  );

  // Renaming a dataset.
  await addLabel(mia, slug, ws, 'Grasper', 'shape');
  const ds = await createDataset(mia, slug, ws, 'Case 1');
  await uploadOne(mia, slug, ws, ds, quiet);
  const ds2 = await createDataset(mia, slug, ws, 'Case 2');
  await uploadOne(mia, slug, ws, ds2, loud, { keepSound: false });
  await untilReady(mia, ds);
  await untilReady(mia, ds2);
  await M.goto(`${wsUrl(slug, ws)}/ds/${ds}`);
  await M.getByRole('button', { name: 'Rename dataset' }).click();
  const field = M.getByLabel('Dataset name');
  await field.fill('Case 1 left side');
  await field.press('Escape');
  await expect(M.getByRole('heading', { name: 'Case 1', exact: true })).toBeVisible();
  await M.getByRole('button', { name: 'Rename dataset' }).click();
  await field.fill('   ');
  await expect(M.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await field.fill('Case 1 left side');
  await field.press('Enter');
  await expect(M.getByText('Dataset renamed')).toBeVisible();
  await expect(M.getByRole('heading', { name: 'Case 1 left side' })).toBeVisible();
  await M.reload();
  await expect(M.getByRole('heading', { name: 'Case 1 left side' })).toBeVisible();
  await expect(
    M.getByRole('navigation').getByText('Case 1 left side', { exact: true }).first(),
  ).toBeVisible();
  await M.goto(wsUrl(slug, ws));
  await expect(M.getByRole('main').getByText('Case 1 left side', { exact: true })).toBeVisible();
  await A.goto(`${wsUrl(slug, ws)}/ds/${ds}`);
  await expect(A.getByRole('heading', { name: 'Case 1 left side' })).toBeVisible();
  await expect(A.getByRole('button', { name: 'Rename dataset' })).toHaveCount(0);
  const refused = await send(anna, 'PATCH', `/api/datasets/${ds}`, { name: 'Mine' });
  expect(refused.status()).toBe(403);
  s.step(
    `Mia renamed "Case 1" to "Case 1 left side" (Escape kept the old name, a blank name cannot be saved): "Dataset renamed", and the new name on the page, the path and the workspace list; Anna has no Rename, and the server refused her (${refused.status()})`,
  );

  // The sound sign.
  const whole = await createSample(mia, slug, ws, ds, { name: 'Whole' });
  const whole2 = await createSample(mia, slug, ws, ds2, { name: 'Whole' });
  await mia.context.addInitScript(() => {
    const w = window as unknown as { __drawn?: string[] };
    w.__drawn = [];
    type Fill = CanvasRenderingContext2D['fillText'];
    const proto = CanvasRenderingContext2D.prototype;
    const fill = Object.getOwnPropertyDescriptor(proto, 'fillText')!.value as Fill;
    proto.fillText = function (this: CanvasRenderingContext2D, ...args: Parameters<Fill>) {
      w.__drawn!.push(String(args[0]));
      Reflect.apply(fill, this, args);
    };
  });
  const signs: string[] = [];
  for (const [id, why] of [
    [whole, 'No sound: this video has no sound track.'],
    [whole2, 'No sound: it was not kept at upload.'],
  ] as const) {
    await openEditor(M, id);
    await answerStatusPrompt(M);
    const sign = M.getByText('No sound', { exact: true });
    await expect(sign).toBeVisible();
    await expect(sign.locator('xpath=ancestor-or-self::*[@title][1]')).toHaveAttribute(
      'title',
      why,
    );
    signs.push(why);
  }
  s.step(`the editor shows "No sound", with the reason on hover: "${signs.join('" and "')}"`);

  // The timeline when the workspace has no label of the kind shown.
  await openEditor(M, whole);
  await answerStatusPrompt(M);
  const shown: string[] = [];
  for (const [item, empty] of [
    ['All Events', 'No events defined in the workspace'],
    ['All Text', 'No text labels defined in the workspace'],
    ['All Shapes', null],
    ['All Labels', null],
  ] as const) {
    const texts = await timelineShows(M, item);
    const said = texts.filter((x) => /defined in the workspace/.test(x));
    shown.push(`${item}: ${said[0] ?? 'nothing'}`);
    await s.shot(M, `timeline-${item.replace(' ', '-').toLowerCase()}`);
    if (empty) expect(said).toContain(empty);
    else expect(said).toEqual([]);
  }
  await addLabel(mia, slug, ws, 'Smoke', 'event');
  await openEditor(M, whole);
  await answerStatusPrompt(M);
  const after = (await timelineShows(M, 'All Events')).filter((x) =>
    /defined in the workspace/.test(x),
  );
  expect(after).toEqual([]);
  s.step(
    `with only a shape label, the timeline says so (${shown.join('; ')}); once Smoke exists, All Events says nothing`,
  );

  // The line of a sample of clips on the dataset page.
  await M.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(M, 10, 39, '1', 49);
  await tagStretch(M, 100, 49, '1', 149);
  await M.getByRole('button', { name: 'Create clips', exact: true }).click();
  const d = M.getByRole('dialog').filter({ has: M.getByRole('heading', { name: 'Create clips' }) });
  await d.getByLabel('Name').fill('Smoke clips');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByRole('link', { name: 'Open it' })).toBeVisible();
  await d.getByRole('button', { name: 'Close', exact: true }).last().click();
  await M.goto(`${wsUrl(slug, ws)}/ds/${ds}`);
  const count = M.getByRole('row')
    .filter({ hasText: 'Smoke clips' })
    .getByText('2 clips', { exact: true });
  await expect(count).toBeVisible();
  await expect(count).toHaveAttribute('title', 'Smoke: 2 clips, 90 frames');
  const line = (await count.evaluate((e) => e.parentElement!.textContent ?? '')).trim();
  expect(line).toMatch(/^2 clips·25 fps(·.+)?$/);
  expect(line).not.toContain('frames');
  s.step(
    `Smoke tagged on 10 to 49 and 100 to 149, Create clips: the sample's line reads "${line}", with "Smoke: 2 clips, 90 frames" on hover`,
  );
  s.step('done');
  await closeAll(t);
});
