// Workflow 14: sound. Videos are uploaded with their sound kept, unticked, at a lower frame rate
// and with no sound at all; an annotator plays the one with sound in step with the pictures, at
// another speed, muted and after a reload; the video at a lower frame rate and a 5 fps sample play
// in real time with their sound; videos without sound have no sound control; clips of a video with
// sound and of a silent one joined into a dataset keep the sound where it was.
import { test, expect, type Page } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  OUT,
  Steps,
  addLabel,
  answerStatusPrompt,
  api,
  assign,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  openEditor,
  save,
  send,
  tagStretch,
  team,
  untilReady,
  uploadOne,
  tickOneOfEach,
  workspaceAction,
  wsUrl,
  type DatasetRow,
} from './helpers';
import { video } from './media';

interface Media {
  v: number;
  vPaused: boolean;
  a: number | null;
  aPaused: boolean | null;
  aRate: number | null;
  muted: boolean | null;
  volume: number | null;
  ready: number | null;
}
const media = (p: Page) =>
  p.evaluate((): Media => {
    const v = document.querySelector('video')!;
    const a = document.querySelector<HTMLAudioElement>('audio[data-testid="video-sound"]');
    return {
      v: v.currentTime,
      vPaused: v.paused,
      a: a ? a.currentTime : null,
      aPaused: a ? a.paused : null,
      aRate: a ? a.playbackRate : null,
      muted: a ? a.muted : null,
      volume: a ? a.volume : null,
      ready: a ? a.readyState : null,
    };
  });
/** How far the sound is from the pictures while both play, in ms: median and largest. */
async function inStep(p: Page, n = 8) {
  const gaps: number[] = [];
  for (let i = 0; i < n; i++) {
    const m = await media(p);
    expect(m.vPaused, 'pictures playing').toBe(false);
    expect(m.aPaused, 'sound playing').toBe(false);
    gaps.push(Math.abs(m.a! - m.v) * 1000);
    await p.waitForTimeout(250);
  }
  gaps.sort((x, y) => x - y);
  return { median: Math.round(gaps[Math.floor(n / 2)]!), max: Math.round(gaps[n - 1]!) };
}
const muteButton = (p: Page) => p.getByRole('button', { name: 'Mute' });

/** On a sample at a reduced frame rate, the pictures stay on each kept frame
 *  (at its middle, (frame + 0.5) / fps) until the next is due, while the sound
 *  plays on: how far the sound is ahead of the picture, in ms, and how many
 *  seconds of video passed per second of wall time. */
async function keptInStep(p: Page, n = 12) {
  const ahead: number[] = [];
  const first = await media(p);
  const t0 = Date.now();
  let last = first;
  for (let i = 0; i < n; i++) {
    await p.waitForTimeout(250);
    last = await media(p);
    expect(last.aPaused, 'sound playing').toBe(false);
    ahead.push((last.a! - last.v) * 1000);
  }
  ahead.sort((x, y) => x - y);
  return {
    min: Math.round(ahead[0]!),
    median: Math.round(ahead[Math.floor(n / 2)]!),
    max: Math.round(ahead[n - 1]!),
    pace: (last.a! - first.a!) / ((Date.now() - t0) / 1000),
    moved: last.v - first.v,
  };
}

test('sound kept at upload, played in step, muted, and joined from clips @editor', async ({
  browser,
}) => {
  const s = new Steps('14-sound', 11);
  const t = await team(browser, 'Sound Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  const slug = t.org.slug;
  const ws = await createWorkspace(mia, slug, 'Laparoscopy', 'video');
  await addLabel(mia, slug, ws, 'Smoke', 'event');
  const beeps = video('beeps-20s', { width: 640, height: 360, fps: 25, seconds: 20, sound: true });
  const silentFile = video('silent-10s', { width: 640, height: 360, fps: 25, seconds: 10 });

  const kept = await createDataset(mia, slug, ws, 'With sound');
  await uploadOne(mia, slug, ws, kept, beeps);
  const unticked = await createDataset(mia, slug, ws, 'Sound unticked');
  await uploadOne(mia, slug, ws, unticked, beeps, { keepSound: false });
  // At a lower frame rate the sound is kept too.
  const lower = await createDataset(mia, slug, ws, 'Lower rate');
  const M = mia.page;
  await M.goto(`${wsUrl(slug, ws)}/ds/${lower}`);
  await M.getByLabel('Video file').setInputFiles(beeps);
  const d = M.getByRole('dialog');
  await expect(d.getByLabel('Keep the sound')).toBeChecked({ timeout: 30_000 });
  await d.getByLabel('Frame rate').selectOption('10');
  await expect(d.getByLabel('Keep the sound')).toBeEnabled();
  await expect(d.getByLabel('Keep the sound')).toBeChecked();
  await d.getByRole('button', { name: 'Upload' }).click();
  await expect(d).toHaveCount(0);
  await expect
    .poll(async () => (await api<DatasetRow>(mia, 'GET', `/api/datasets/${lower}`)).video_status, {
      timeout: 5 * 60_000,
    })
    .toMatch(/^(processing|ready)$/);
  const silent = await createDataset(mia, slug, ws, 'Silent');
  await uploadOne(mia, slug, ws, silent, silentFile);
  s.step(
    'uploaded: a video with a beep each second (sound kept), the same with the box unticked, the same at 10 fps (box still ticked), and a video with no sound',
  );

  const ds: Record<string, DatasetRow> = {};
  for (const [k, id] of Object.entries({ kept, unticked, lower, silent }))
    ds[k] = await untilReady(mia, id);
  expect(Object.fromEntries(Object.entries(ds).map(([k, v]) => [k, v.has_sound]))).toEqual({
    kept: true,
    unticked: false,
    lower: true,
    silent: false,
  });
  expect([ds.lower!.fps, ds.lower!.frame_count]).toEqual([10, 200]);
  mkdirSync(join(OUT, '14-sound'), { recursive: true });
  const durs: string[] = [];
  for (const [k, id] of [
    ['kept', kept],
    ['lower', lower],
  ] as const) {
    const snd = await send(mia, 'GET', `/api/media/${id}/sound`);
    expect(snd.status()).toBe(200);
    expect(snd.headers()['content-type']).toBe('audio/mp4');
    const m4a = join(OUT, '14-sound', `served-${k}.m4a`);
    writeFileSync(m4a, await snd.body());
    const dur = Number(
      execFileSync('ffprobe', [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'csv=p=0',
        m4a,
      ]).toString(),
    );
    expect(dur).toBeCloseTo(20, 0);
    durs.push(`${k} ${dur.toFixed(1)} s`);
  }
  for (const id of [unticked, silent])
    expect((await send(mia, 'GET', `/api/media/${id}/sound`)).status()).toBe(404);
  s.step(
    `stored: sound on the first and on the 10 fps one (AAC served: ${durs.join(', ')}); the unticked and the silent ones have none`,
  );

  const whole = await createSample(mia, slug, ws, kept, { name: 'Whole' });
  const slow = await createSample(mia, slug, ws, kept, { name: '5 fps', kind: 'reduced', fps: 5 });
  const others: string[] = [];
  for (const id of [unticked, lower, silent])
    others.push(await createSample(mia, slug, ws, id, { name: 'Whole' }));
  for (const [id, name] of [
    [kept, 'Whole'],
    [kept, '5 fps'],
    [unticked, 'Whole'],
    [lower, 'Whole'],
    [silent, 'Whole'],
  ] as const)
    await assign(mia, slug, ws, id, name, anna, 'annotator');

  // Anna plays the video with sound.
  const A = anna.page;
  const soundRequests: string[] = [];
  A.on('request', (r) => {
    if (/\/api\/media\/[^/]+\/sound$/.test(new URL(r.url()).pathname)) soundRequests.push(r.url());
  });
  await openEditor(A, whole);
  await answerStatusPrompt(A, 'Start Working');
  await expect(muteButton(A)).toBeVisible();
  await expect(A.getByRole('slider', { name: 'Volume' })).toHaveValue('1');
  await expect
    .poll(async () => (await media(A)).ready ?? 0, { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  expect(soundRequests).toHaveLength(1);
  await A.keyboard.press('Space');
  await A.waitForTimeout(1500);
  const at1 = await inStep(A);
  s.step(
    `Anna opened it: Mute and Volume shown, one sound request; Space plays the sound with the pictures (apart by ${at1.median} ms, at most ${at1.max} ms)`,
  );
  expect(at1.median).toBeLessThan(40);
  expect(at1.max).toBeLessThan(120);

  await A.getByRole('combobox', { name: 'Speed:' }).selectOption({ label: '2x' });
  await A.waitForTimeout(1200);
  const at2 = await inStep(A, 6);
  expect((await media(A)).aRate).toBe(2);
  expect(at2.median).toBeLessThan(60);
  await A.getByRole('combobox', { name: 'Speed:' }).selectOption({ label: '1x' });
  await A.locator('body')
    .click({ position: { x: 5, y: 5 } })
    .catch(() => {});
  await A.keyboard.press('Space');
  await A.waitForTimeout(500);
  let m = await media(A);
  expect([m.vPaused, m.aPaused]).toEqual([true, true]);
  s.step(`at 2x the sound follows (rate 2, apart by ${at2.median} ms); Space pauses both`);

  await muteButton(A).click();
  await expect(muteButton(A)).toHaveAttribute('aria-pressed', 'true');
  expect((await media(A)).muted).toBe(true);
  await A.reload();
  await expect(A.getByTestId('annotation-canvas')).toBeVisible({ timeout: 60_000 });
  await answerStatusPrompt(A);
  await expect(muteButton(A)).toHaveAttribute('aria-pressed', 'true');
  expect((await media(A)).muted).toBe(true);
  await muteButton(A).click();
  m = await media(A);
  expect([m.muted, m.volume]).toEqual([false, 1]);
  s.step(
    'Mute mutes it, it stays muted after a reload, and unmuting gives the sound back at full volume',
  );

  // Tags for the clips, on the video with sound and on the silent one.
  await A.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(A, 50, 49, '1', 99);
  await save(A);
  await openEditor(A, others[2]!);
  await answerStatusPrompt(A, 'Start Working');
  await expect(muteButton(A)).toHaveCount(0);
  await A.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(A, 25, 49, '1', 74);
  await save(A);

  // The 5 fps sample plays in real time, one picture each 0.2 s, with the sound.
  await openEditor(A, slow);
  await answerStatusPrompt(A);
  await expect(muteButton(A)).toBeVisible();
  await expect
    .poll(async () => (await media(A)).ready ?? 0, { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  await A.keyboard.press('Space');
  await A.waitForTimeout(1000);
  const k1 = await keptInStep(A);
  s.note(`5 fps sample at 1x: ${JSON.stringify(k1)}`);
  expect(k1.pace).toBeGreaterThan(0.85);
  expect(k1.pace).toBeLessThan(1.15);
  expect(k1.moved).toBeGreaterThan(2.4);
  expect(k1.min).toBeGreaterThan(-60);
  expect(k1.max).toBeLessThan(300);
  await A.getByRole('combobox', { name: 'Speed:' }).selectOption({ label: '2x' });
  await A.waitForTimeout(800);
  const k2 = await keptInStep(A, 8);
  s.note(`5 fps sample at 2x: ${JSON.stringify(k2)}`);
  expect(k2.pace).toBeGreaterThan(1.7);
  expect(k2.pace).toBeLessThan(2.3);
  expect(k2.min).toBeGreaterThan(-60);
  expect(k2.max).toBeLessThan(450);
  await A.getByRole('combobox', { name: 'Speed:' }).selectOption({ label: '1x' });
  await A.locator('body')
    .click({ position: { x: 5, y: 5 } })
    .catch(() => {});
  await A.keyboard.press('Space');
  await A.waitForTimeout(500);
  expect((await media(A)).aPaused).toBe(true);
  s.step(
    `the 5 fps sample plays in real time with its sound: ${k1.pace.toFixed(2)} s of video per second at 1x, ${k2.pace.toFixed(2)} at 2x; the sound ${k1.min} to ${k1.max} ms ahead of the picture on screen (each picture stands for 200 ms); Space stops both`,
  );

  // The video brought down to 10 fps at upload plays as a video, with its sound.
  await openEditor(A, others[1]!);
  await answerStatusPrompt(A);
  await expect(muteButton(A)).toBeVisible();
  await expect
    .poll(async () => (await media(A)).ready ?? 0, { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  const l0 = await media(A);
  const lt0 = Date.now();
  await A.keyboard.press('Space');
  await A.waitForTimeout(1500);
  const atL = await inStep(A);
  const l1 = await media(A);
  const lpace = (l1.v - l0.v) / ((Date.now() - lt0) / 1000);
  await A.keyboard.press('Space');
  expect(atL.median).toBeLessThan(40);
  expect(atL.max).toBeLessThan(120);
  expect(lpace).toBeGreaterThan(0.85);
  expect(lpace).toBeLessThan(1.15);
  s.step(
    `the 10 fps video plays in real time (${lpace.toFixed(2)} s per second) with its sound in step (apart by ${atL.median} ms, at most ${atL.max} ms)`,
  );

  // The videos without sound do not ask for any.
  const before2 = soundRequests.length;
  for (const id of [others[0]!, others[2]!]) {
    await openEditor(A, id);
    await answerStatusPrompt(A);
    await expect(muteButton(A)).toHaveCount(0);
    expect((await media(A)).a).toBeNull();
  }
  expect(soundRequests.length).toBe(before2);
  s.step('the unticked and the silent videos: no sound control and no sound request');

  // One dataset of the Smoke clips from both videos.
  await M.goto(wsUrl(slug, ws));
  await workspaceAction(M, 'Create clips');
  const cd = M.getByRole('dialog');
  await tickOneOfEach(cd);
  await cd.getByLabel('One new dataset of all the clips').check();
  await cd.getByLabel('Name').fill('Smoke joined');
  await cd.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(cd.getByText(/Dataset Smoke joined created from 2 clips of 2 videos/)).toBeVisible({
    timeout: 60_000,
  });
  await cd.getByRole('link', { name: 'Open dataset' }).click();
  await expect(M).toHaveURL(/\/ds\//);
  const joinedId = M.url().split('/ds/')[1]!.split(/[?#]/)[0]!;
  await untilReady(mia, joinedId);
  type Joined = DatasetRow & {
    made_from?: { parts: { dataset_name: string; at: number; frames: number }[] };
  };
  const joined = await api<Joined>(mia, 'GET', `/api/datasets/${joinedId}`);
  expect([joined.frame_count, joined.has_sound]).toEqual([100, true]);
  const jm4a = join(OUT, '14-sound', 'joined.m4a');
  writeFileSync(jm4a, await (await send(mia, 'GET', `/api/media/${joinedId}/sound`)).body());
  // The level of each clip's part of the joined sound.
  const level = (from: number, seconds: number) => {
    const r = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-ss',
        String(from),
        '-t',
        String(seconds),
        '-i',
        jm4a,
        '-af',
        'volumedetect',
        '-f',
        'null',
        '-',
      ],
      { encoding: 'utf8' },
    );
    return Number(/mean_volume: (-?[\d.]+|-inf) dB/.exec(r.stderr)?.[1] ?? '-inf');
  };
  const parts = joined.made_from!.parts.map((p) => ({
    name: p.dataset_name,
    db: level(p.at / 25 + 0.1, p.frames / 25 - 0.2),
  }));
  s.note(
    `joined parts: ${JSON.stringify(joined.made_from!.parts)}; levels ${JSON.stringify(parts)}`,
  );
  expect(parts.find((p) => p.name === 'With sound')!.db).toBeGreaterThan(-50);
  const quiet = parts.find((p) => p.name === 'Silent')!.db;
  expect(Number.isNaN(quiet) || quiet < -80).toBe(true);
  s.step(
    `the Smoke clips of both videos joined into one dataset: 100 frames with sound, the beeps where the clip with sound is (${parts.map((p) => `${p.name} ${p.db} dB`).join(', ')})`,
  );

  const js = await createSample(mia, slug, ws, joinedId, { name: 'Joined' });
  await assign(mia, slug, ws, joinedId, 'Joined', anna, 'annotator');
  await openEditor(A, js);
  await answerStatusPrompt(A);
  await expect(muteButton(A)).toBeVisible();
  await A.keyboard.press('Space');
  await A.waitForTimeout(1200);
  const atJ = await inStep(A, 6);
  await A.keyboard.press('Space');
  expect(atJ.median).toBeLessThan(40);
  s.step(`Anna plays the joined sample: the sound is in step (apart by ${atJ.median} ms)`);
  s.step('done');
  await closeAll(t);
});
