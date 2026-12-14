// Workflow 3: a manager uploads videos and scans one at a time from the dataset page: a 1080p
// video with sound, the same at 720p and 10 fps, a phone video filmed upright, a 60 fps video,
// a NIfTI scan and a zip of DICOM slices. Each becomes ready with the right size, rate and
// frame count, opens in the editor, and the video quality can be changed afterwards.
import { test, expect } from '@playwright/test';
import {
  Steps,
  api,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  frameNow,
  openEditor,
  answerStatusPrompt,
  send,
  team,
  untilReady,
  uploadOne,
  wsUrl,
  type DatasetRow,
} from './helpers';
import { TINY_CT, dicomSeries, probe, video, zip } from './media';

test('videos and scans uploaded one at a time', async ({ browser }) => {
  const s = new Steps('03-upload-one-by-one', 9);
  const media = {
    surgery: video('surgery-1080p', {
      width: 1920,
      height: 1080,
      fps: 30,
      seconds: 12,
      sound: true,
    }),
    phone: video('phone-upright', {
      width: 1280,
      height: 720,
      fps: 30,
      seconds: 6,
      sound: true,
      rotate: 90,
    }),
    fast: video('fast-60fps', { width: 1280, height: 720, fps: 60, seconds: 6 }),
    dicom: zip(
      'dicom-series.zip',
      dicomSeries('dicom-series', { slices: 24 }).map((p, i) => ({
        path: p,
        name: `series/slice${i + 1}.dcm`,
      })),
    ),
  };
  const frames = probe(media.surgery).frames;
  s.step(
    `test media made: 1080p 30 fps with sound (${frames} frames), upright phone video, 60 fps, 24 DICOM slices`,
  );

  const t = await team(browser, 'Upload Lab', { 'Mia Manager': 'Manager' });
  const mia = t.people.mia;
  const vws = await createWorkspace(mia, t.org.slug, 'Videos', 'video');
  const cws = await createWorkspace(mia, t.org.slug, 'Scans', 'ct');
  s.step('a manager with a video workspace and a CT workspace');

  const d1 = await createDataset(mia, t.org.slug, vws, 'Case 1');
  await uploadOne(mia, t.org.slug, vws, d1, media.surgery);
  const d2 = await createDataset(mia, t.org.slug, vws, 'Case 1 small');
  await uploadOne(mia, t.org.slug, vws, d2, media.surgery, { quality: /^Reduce to 720p/, fps: 10 });
  const d3 = await createDataset(mia, t.org.slug, vws, 'Phone');
  await uploadOne(mia, t.org.slug, vws, d3, media.phone);
  const d4 = await createDataset(mia, t.org.slug, vws, 'Fast');
  await uploadOne(mia, t.org.slug, vws, d4, media.fast);
  s.step('4 videos uploaded from their dataset pages, one with 720p and 10 fps chosen');

  const c1 = await createDataset(mia, t.org.slug, cws, 'Liver NIfTI');
  await uploadOne(mia, t.org.slug, cws, c1, TINY_CT, {}, true);
  const c2 = await createDataset(mia, t.org.slug, cws, 'DICOM zip');
  await uploadOne(mia, t.org.slug, cws, c2, media.dicom, {}, true);
  s.step('2 scans uploaded: a NIfTI file and a zip of DICOM slices');

  const r: Record<string, DatasetRow> = {};
  for (const [k, id] of Object.entries({ d1, d2, d3, d4, c1, c2 })) {
    r[k] = await untilReady(mia, id);
    s.note(
      `${r[k].name}: ${r[k].media_kind}, ${r[k].frame_count} frames at ${r[k].fps} fps, ${r[k].width}x${r[k].height}, ` +
        `${r[k].stream_quality ?? '-'}, sound ${r[k].has_sound}, warning ${r[k].video_warning ?? '-'}`,
    );
  }
  expect([
    r.d1!.frame_count,
    r.d1!.fps,
    r.d1!.width,
    r.d1!.height,
    r.d1!.stream_quality,
    r.d1!.has_sound,
  ]).toEqual([frames, 30, 1920, 1080, '1080p', true]);
  expect([r.d2!.frame_count, r.d2!.fps, r.d2!.stream_quality, r.d2!.has_sound]).toEqual([
    frames / 3,
    10,
    '720p',
    true,
  ]);
  expect(r.d3!.height!).toBeGreaterThan(r.d3!.width!);
  expect(r.d3!.has_sound).toBe(true);
  expect([r.d4!.fps, r.d4!.frame_count]).toEqual([60, 360]);
  expect([r.c1!.media_kind, r.c1!.frame_count]).toEqual(['ct', 40]);
  expect([r.c2!.media_kind, r.c2!.frame_count]).toEqual(['ct', 24]);
  for (const d of Object.values(r)) expect(d.video_warning ?? null).toBeNull();
  s.step(
    'all 6 ready with the right sizes, rates, frame and slice counts; the phone video stands upright; no warnings',
  );

  for (const id of [d1, d2, d3, d4, c1, c2]) {
    const th = await send(mia, 'GET', `/api/media/${id}/thumbnail`);
    expect(th.status(), `thumbnail of ${id}`).toBe(200);
  }
  await mia.page.goto(wsUrl(t.org.slug, vws));
  for (const n of ['Case 1', 'Case 1 small', 'Phone', 'Fast'])
    await expect(mia.page.getByText(n, { exact: true }).first()).toBeVisible();
  await s.shot(mia.page, 'video-datasets');
  s.step('every dataset has a thumbnail and is listed on its workspace page');

  // Each opens in the editor, on its last frame or slice.
  for (const [k, id, ws] of [
    ['d1', d1, vws],
    ['d2', d2, vws],
    ['d3', d3, vws],
    ['d4', d4, vws],
    ['c1', c1, cws],
    ['c2', c2, cws],
  ] as const) {
    const sample = await createSample(mia, t.org.slug, ws, id, { name: 'All' });
    const scan = k.startsWith('c');
    await openEditor(mia.page, sample, scan);
    await answerStatusPrompt(mia.page);
    await mia.page.keyboard.press('End');
    const last = (r[k]!.frame_count ?? 0) - 1;
    await expect.poll(() => frameNow(mia.page)).toBe(scan ? last + 1 : last);
    await expect(mia.page.getByText(/could not|failed to load/i)).toHaveCount(0);
    if (k === 'd3') await s.shot(mia.page, 'phone-in-editor');
  }
  s.step('each opens in the editor and End reaches its last frame (slices numbered from 1)');

  // A new resolution for Case 1, after upload: 720p.
  await mia.page.goto(`${wsUrl(t.org.slug, vws)}/ds/${d1}`);
  await mia.page.getByRole('button', { name: 'Video quality' }).click();
  const q = mia.page.getByRole('dialog').filter({ hasText: 'Video quality' });
  await q.getByLabel(/^Reduce to 720p/).check();
  await q.getByRole('button', { name: 'Apply' }).click();
  await expect(q).toHaveCount(0);
  await expect
    .poll(async () => (await api<DatasetRow>(mia, 'GET', `/api/datasets/${d1}`)).video_status, {
      timeout: 60_000,
    })
    .not.toBe('ready');
  const after = await untilReady(mia, d1);
  expect([
    after.stream_quality,
    after.frame_count,
    after.width,
    after.height,
    after.has_sound,
  ]).toEqual(['720p', frames, 1920, 1080, true]);
  s.step(
    'Case 1 changed to 720p streaming afterwards: same frames, same annotation size, sound kept',
  );

  // A file that is not a video is refused before anything is sent.
  const d5 = await createDataset(mia, t.org.slug, vws, 'Wrong file');
  await mia.page.goto(`${wsUrl(t.org.slug, vws)}/ds/${d5}`);
  await mia.page.getByLabel('Video file').setInputFiles(TINY_CT);
  await expect(
    mia.page.getByRole('alert').filter({ hasText: 'is a CT scan: this is a video workspace' }),
  ).toBeVisible();
  expect((await api<DatasetRow>(mia, 'GET', `/api/datasets/${d5}`)).video_status).toBe('pending');
  s.step('a scan picked for a video dataset is refused, nothing sent');

  await closeAll(t);
});
