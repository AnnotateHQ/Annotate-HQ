// Workflow 4: a manager uploads several videos and scans at once with Upload videos and Upload
// scans: files picked together, a whole folder with one video left out, the same folder again
// (its names are already there), a NIfTI file with a DICOM zip, and a folder of two DICOM
// series. Each file becomes one dataset, named after it, with the choices made for the batch.
import { test, expect } from '@playwright/test';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Steps,
  allReady,
  closeAll,
  createSample,
  createWorkspace,
  frameNow,
  openEditor,
  answerStatusPrompt,
  team,
  wsUrl,
} from './helpers';
import { MEDIA, TINY_CT, dicomSeries, video, zip } from './media';

test('several videos and scans uploaded at once', async ({ browser }) => {
  const s = new Steps('04-upload-many', 8);
  const a = video('many-a', { width: 1280, height: 720, fps: 30, seconds: 6, sound: true });
  const b = video('many-b', { width: 1280, height: 720, fps: 25, seconds: 4 });
  const folder = join(MEDIA, 'many-folder');
  for (const d of ['case1', 'case2']) mkdirSync(join(folder, d), { recursive: true });
  copyFileSync(
    video('many-1080', { width: 1920, height: 1080, fps: 30, seconds: 8, sound: true }),
    join(folder, 'case1', 'video.mp4'),
  );
  copyFileSync(
    video('many-60', { width: 1280, height: 720, fps: 60, seconds: 5, sound: true }),
    join(folder, 'case2', 'video.mp4'),
  );
  copyFileSync(
    video('many-phone', { width: 1280, height: 720, fps: 30, seconds: 4, rotate: 90 }),
    join(folder, 'phone.mp4'),
  );
  writeFileSync(join(folder, 'notes.txt'), 'not a video\n');
  const notes = join(MEDIA, 'notes.txt');
  writeFileSync(notes, 'not a video\n');
  const ctFolder = join(MEDIA, 'many-ct');
  dicomSeries('many-ct/patientA', { slices: 24, seed: 2 });
  dicomSeries('many-ct/patientB', { slices: 16, seed: 3 });
  const dicomZip = zip(
    'many-series.zip',
    dicomSeries('many-zip', { slices: 20, seed: 4 }).map((p, i) => ({
      path: p,
      name: `s/${i + 1}.dcm`,
    })),
  );
  s.step(
    'test media made: 2 loose videos, a folder of 3 videos and a note, a NIfTI, a DICOM zip, a folder of 2 DICOM series',
  );

  const t = await team(browser, 'Batch Lab', { 'Mia Manager': 'Manager' });
  const mia = t.people.mia;
  const page = mia.page;
  const vws = await createWorkspace(mia, t.org.slug, 'Videos', 'video');
  const cws = await createWorkspace(mia, t.org.slug, 'Scans', 'ct');
  s.step('a manager with a video workspace and a CT workspace');

  const up = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('heading', { name: /^Upload (videos|scans)$/ }) });
  await page.goto(wsUrl(t.org.slug, vws));
  await page.getByRole('button', { name: 'Upload videos' }).click();
  await up.getByLabel('Video files').setInputFiles([a, b, notes]);
  for (const n of ['many-a', 'many-b'])
    await expect(up.getByLabel(n, { exact: true })).toBeChecked();
  await expect(up.getByText('1 file of another type left out')).toBeVisible();
  await up.getByRole('button', { name: 'Upload 2 videos' }).click();
  await expect(up).toHaveCount(0);
  let v = await allReady(mia, vws, 2);
  expect([
    v['many-a']!.fps,
    v['many-a']!.width,
    v['many-a']!.frame_count,
    v['many-a']!.has_sound,
  ]).toEqual([30, 1280, 180, true]);
  expect([v['many-b']!.fps, v['many-b']!.frame_count, v['many-b']!.has_sound]).toEqual([
    25,
    100,
    false,
  ]);
  s.step(
    '2 videos picked together (the note left out), uploaded at their own size and rate; the one with sound keeps it',
  );

  await page.getByRole('button', { name: 'Upload videos' }).click();
  await up.getByLabel('Folder').setInputFiles(folder);
  for (const n of ['case1/video', 'case2/video', 'phone'])
    await expect(up.getByLabel(n, { exact: true })).toBeChecked();
  await expect(up.getByText('1 file of another type left out')).toBeVisible();
  await up.getByLabel('phone', { exact: true }).uncheck();
  await up.getByLabel('720p at most').check();
  await up.getByLabel('Frame rate').selectOption('30');
  await expect(up.getByLabel('Keep the sound')).toBeChecked();
  await s.shot(page, 'folder-picked');
  await up.getByRole('button', { name: 'Upload 2 videos' }).click();
  await expect(up).toHaveCount(0);
  v = await allReady(mia, vws, 4);
  const c1 = v['case1/video']!,
    c2 = v['case2/video']!;
  s.note(
    `case1/video: ${c1.frame_count} frames at ${c1.fps} fps, ${c1.stream_quality}, sound ${c1.has_sound}`,
  );
  s.note(
    `case2/video: ${c2.frame_count} frames at ${c2.fps} fps (source ${c2.source_fps}), sound ${c2.has_sound}`,
  );
  expect([c1.fps, c1.frame_count, c1.stream_quality, c1.width, c1.has_sound]).toEqual([
    30,
    240,
    '720p',
    1920,
    true,
  ]);
  expect([c2.fps, c2.source_fps, c2.frame_count, c2.has_sound]).toEqual([30, 60, 150, true]);
  expect(v.phone).toBeUndefined();
  s.step(
    'a folder of 3 videos with phone left out, at 720p and 30 fps at most: the 1080p one streams at 720p with sound, the 60 fps one is at 30 fps, both with sound',
  );

  await page.getByRole('button', { name: 'Upload videos' }).click();
  await up.getByLabel('Folder').setInputFiles(folder);
  await expect(up.getByText('A dataset of this name is already here')).toHaveCount(2);
  await s.shot(page, 'folder-again');
  await up.getByRole('button', { name: 'Cancel' }).click();
  await expect(up).toHaveCount(0);
  s.step(
    'the same folder again: case1/video and case2/video say a dataset of this name is already here',
  );

  await page.goto(wsUrl(t.org.slug, cws));
  await page.getByRole('button', { name: 'Upload scans' }).click();
  await up.getByLabel('Scan files').setInputFiles([TINY_CT, dicomZip]);
  await expect(up.getByRole('checkbox')).toHaveCount(2);
  await expect(up.getByText('Resolution')).toHaveCount(0);
  await up.getByRole('button', { name: 'Upload 2 scans' }).click();
  await expect(up).toHaveCount(0);
  await allReady(mia, cws, 2);
  await page.getByRole('button', { name: 'Upload scans' }).click();
  await up.getByLabel('Folder').setInputFiles(ctFolder);
  await expect(up.getByText('24 DICOM files')).toBeVisible();
  await expect(up.getByText('16 DICOM files')).toBeVisible();
  await s.shot(page, 'dicom-folder');
  await up.getByRole('button', { name: 'Upload 2 scans' }).click();
  await expect(up).toHaveCount(0);
  const c = await allReady(mia, cws, 4);
  const slices = Object.fromEntries(Object.values(c).map((d) => [d.name, d.frame_count]));
  s.note(`scans: ${JSON.stringify(slices)}`);
  expect(Object.values(slices).sort((x, y) => x! - y!)).toEqual([16, 20, 24, 40]);
  expect(slices.patientA).toBe(24);
  expect(slices.patientB).toBe(16);
  s.step(
    'scans: a NIfTI and a DICOM zip picked together, then a folder of 2 DICOM series (zipped in the browser): 4 datasets, 40, 20, 24 and 16 slices',
  );

  await page.goto(wsUrl(t.org.slug, vws));
  for (const n of ['many-a', 'many-b', 'case1/video', 'case2/video'])
    await expect(page.getByText(n, { exact: true }).first()).toBeVisible();
  await page.goto(wsUrl(t.org.slug, cws));
  for (const n of ['patientA', 'patientB'])
    await expect(page.getByText(n, { exact: true }).first()).toBeVisible();
  await s.shot(page, 'scans-listed');
  s.step('all 8 datasets are listed on their workspace pages, named after their files and folders');

  for (const [ws, d, scan] of [
    [vws, c2, false],
    [cws, c.patientB!, true],
  ] as const) {
    const sample = await createSample(mia, t.org.slug, ws, d.id, { name: 'All' });
    await openEditor(page, sample, scan);
    await answerStatusPrompt(page);
    await page.keyboard.press('End');
    await expect.poll(() => frameNow(page)).toBe(scan ? d.frame_count! : d.frame_count! - 1);
  }
  s.step(
    'a batch video and a batch DICOM series open in the editor and reach their last frame and slice',
  );

  await closeAll(t);
});
