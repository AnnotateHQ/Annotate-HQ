// Workflow 16: a folder of many videos uploaded at once on a server with its request limits on,
// as in production. The server takes 30 uploads a minute from one person, so part of the folder
// is refused (429). Those files wait their turn and are sent again; every video is uploaded and
// processed, none fails and none stays pending. A stack with the limits off fails this workflow:
// it checks that the server did refuse some uploads.
import { test, expect, type Response } from '@playwright/test';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Steps, allReady, closeAll, createWorkspace, team, wsUrl } from './helpers';
import { MEDIA, video } from './media';

const COUNT = 60;

test('a folder of 60 videos uploaded at once, with the request limits on', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const s = new Steps('16-upload-limit', 5);
  const folder = join(MEDIA, 'limit-folder');
  mkdirSync(folder, { recursive: true });
  const one = video('limit-one', { width: 320, height: 180, fps: 25, seconds: 2, sound: true });
  const names = Array.from({ length: COUNT }, (_, i) => `case${String(i + 1).padStart(2, '0')}`);
  for (const n of names) copyFileSync(one, join(folder, `${n}.mp4`));
  s.step(`a folder of ${COUNT} short videos with sound`);

  const t = await team(browser, 'Limit Lab', { 'Mia Manager': 'Manager' });
  const mia = t.people.mia;
  const page = mia.page;
  const ws = await createWorkspace(mia, t.org.slug, 'Videos', 'video');
  const statuses: number[] = [];
  const onResponse = (r: Response) => {
    if (r.request().method() === 'POST' && /\/api\/media\/[^/]+\/upload$/.test(r.url()))
      statuses.push(r.status());
  };
  page.on('response', onResponse);
  s.step('a manager with a video workspace');

  await page.goto(wsUrl(t.org.slug, ws));
  await page.getByRole('button', { name: 'Upload videos' }).click();
  const up = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('heading', { name: 'Upload videos' }) });
  await up.getByLabel('Folder').setInputFiles(folder);
  await up.getByRole('button', { name: `Upload ${COUNT} videos` }).click();
  await expect(up).toHaveCount(0);
  // Refused files say so on their cards while they wait, never "upload failed".
  await expect
    .poll(() => statuses.filter((x) => x === 429).length, { timeout: 5 * 60_000 })
    .toBeGreaterThan(0);
  await expect(page.getByText('waiting to upload').first()).toBeVisible();
  await s.shot(page, 'waiting');
  await expect(page.getByText('upload failed')).toHaveCount(0);
  s.note(
    `after the first refusal: ${statuses.filter((x) => x < 300).length} uploaded, ${statuses.filter((x) => x === 429).length} refused`,
  );
  s.step('the server refuses part of the folder (429); those cards say waiting to upload');

  await expect
    .poll(() => statuses.filter((x) => x < 300).length, { timeout: 10 * 60_000, intervals: [5000] })
    .toBe(COUNT);
  const other = statuses.filter((x) => x >= 300 && x !== 429);
  expect(other, 'no upload failed for another reason').toEqual([]);
  s.note(
    `uploads: ${COUNT} accepted, ${statuses.filter((x) => x === 429).length} refused and sent again`,
  );
  s.step(`every refused file was sent again: ${COUNT} uploads accepted, none failed`);

  const ready = await allReady(mia, ws, COUNT, 20);
  expect(Object.keys(ready).sort()).toEqual(names);
  expect(Object.values(ready).every((d) => d.has_sound && d.frame_count === 50)).toBe(true);
  await page.reload();
  await expect(page.getByText('upload failed')).toHaveCount(0);
  await expect(page.getByText('waiting to upload')).toHaveCount(0);
  await expect(page.getByText(/^pending$/)).toHaveCount(0);
  await s.shot(page, 'all-ready');
  s.step(`all ${COUNT} videos processed, 50 frames each with their sound; none pending or failed`);

  page.off('response', onResponse);
  await closeAll(t);
});
