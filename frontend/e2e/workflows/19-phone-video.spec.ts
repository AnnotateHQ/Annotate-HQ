// Workflow 19: a video as phones record it. HEVC in a .MOV with a portrait rotation tag, pictures
// a few ms off their regular times, frames dropped in two places and a last picture that comes
// late, with sound. Five white flash pictures each have a beep at the same moment. After upload
// the video stands upright with all its pictures and keeps its sound with no warning; in the
// sound kept, each beep is on its flash picture's frame; in the editor each flash frame shows the
// flash and the sound plays in step.
import { test, expect, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  OUT,
  Steps,
  answerStatusPrompt,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  goTo,
  openEditor,
  send,
  team,
  untilReady,
  uploadOne,
} from './helpers';
import { beepTimes, phoneVideo } from './media';

/** How bright the picture shown is: the mean of a grid of points, 0 to 255. */
const brightness = (page: Page) =>
  page.evaluate(() => {
    const v = document.querySelector('video')!;
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(v, 0, 0);
    let sum = 0;
    let n = 0;
    for (let i = 1; i < 10; i++)
      for (let j = 1; j < 10; j++) {
        const d = ctx.getImageData(
          Math.floor((c.width * i) / 10),
          Math.floor((c.height * j) / 10),
          1,
          1,
        ).data;
        sum += (d[0]! + d[1]! + d[2]!) / 3;
        n += 1;
      }
    return sum / n;
  });

/** How far the sound is from the pictures while both play, in ms: median and largest. */
async function inStep(p: Page, n = 10) {
  const gaps: number[] = [];
  for (let i = 0; i < n; i++) {
    const m = await p.evaluate(() => {
      const v = document.querySelector('video')!;
      const a = document.querySelector<HTMLAudioElement>('audio[data-testid="video-sound"]')!;
      return { v: v.currentTime, a: a.currentTime, vp: v.paused, ap: a.paused };
    });
    expect([m.vp, m.ap], 'pictures and sound playing').toEqual([false, false]);
    gaps.push(Math.abs(m.a - m.v) * 1000);
    await p.waitForTimeout(250);
  }
  gaps.sort((x, y) => x - y);
  return { median: Math.round(gaps[Math.floor(n / 2)]!), max: Math.round(gaps[n - 1]!) };
}

test('a phone video with uneven frame times keeps its pictures and its sound in step @editor', async ({
  browser,
}) => {
  test.setTimeout(30 * 60_000);
  const s = new Steps('19-phone-video', 6);
  const phone = phoneVideo('phone-like');
  const t = await team(browser, 'Phone Lab', { 'Mia Manager': 'Manager' });
  const mia = t.people.mia;
  const M = mia.page;
  const ws = await createWorkspace(mia, t.org.slug, 'Phones', 'video');
  const ds = await createDataset(mia, t.org.slug, ws, 'Theatre phone');
  await uploadOne(mia, t.org.slug, ws, ds, phone.path);
  const row = await untilReady(mia, ds, 20);
  s.step(
    `a phone-like video uploaded (HEVC .MOV, portrait tag, ${phone.pictures} pictures a few ms off their times, 3 dropped in two places, the last 0.12 s late, sound): processed`,
  );

  s.note(
    `stored: ${row.frame_count} frames at ${row.fps} fps, ${row.width}x${row.height}, sound ${row.has_sound}, warning ${JSON.stringify(row.video_warning ?? null)}`,
  );
  expect(row.frame_count).toBe(phone.pictures);
  expect(row.height!).toBeGreaterThan(row.width!);
  expect(row.has_sound).toBe(true);
  // Three pictures are missing, so the frames come at 29.67 a second on average: the app keeps
  // every picture and says so. Nothing about the sound.
  expect(row.video_warning ?? '').toMatch(
    /^Variable frame rate \(about 29\.67 fps on average, 30 in its header\)/,
  );
  expect(row.video_warning ?? '').not.toMatch(/sound/i);
  s.step(
    `stored: all ${row.frame_count} pictures, upright (${row.width}x${row.height}), at ${row.fps} fps with the variable frame rate note, sound kept with no sound warning`,
  );

  // The sound kept: each beep on the frame of its flash.
  const r = await send(mia, 'GET', `/api/media/${ds}/sound`);
  expect(r.status()).toBe(200);
  const kept = join(OUT, '19-phone-video', 'kept-sound.m4a');
  writeFileSync(kept, await r.body());
  const beeps = beepTimes(kept);
  expect(beeps).toHaveLength(phone.flashes.length);
  const offsets = phone.flashes.map((k, i) => Math.round((beeps[i]! - k / row.fps!) * 1000));
  s.note(
    `flash frames ${phone.flashes.join(', ')}; beeps at ${beeps.map((b) => b.toFixed(3)).join(', ')} s; off their frame by ${offsets.join(', ')} ms`,
  );
  for (const o of offsets) expect(Math.abs(o)).toBeLessThanOrEqual(45);
  s.step(
    `the sound kept: each of the 5 beeps is on its flash picture's frame (off by ${Math.min(...offsets)} to ${Math.max(...offsets)} ms)`,
  );

  // In the editor: each flash frame shows the flash, the frames beside it do not.
  const sample = await createSample(mia, t.org.slug, ws, ds, { name: 'Whole' });
  await openEditor(M, sample);
  await answerStatusPrompt(M);
  const seen: string[] = [];
  for (const k of phone.flashes) {
    for (const f of [k - 1, k, k + 1]) {
      await goTo(M, f);
      let b = 0;
      await expect
        .poll(
          async () => {
            b = await brightness(M);
            return f === k ? b > 220 : b < 200;
          },
          { timeout: 5000 },
        )
        .toBe(true);
      seen.push(`${f}:${Math.round(b)}`);
    }
  }
  s.note(`frame:brightness ${seen.join(' ')}`);
  s.step(
    'in the editor each flash frame shows the white flash, and the frames before and after it do not',
  );

  // Played, the sound is in step, also after the dropped frames.
  await expect(M.getByRole('button', { name: 'Mute' })).toBeVisible();
  await expect(M.getByText('No sound', { exact: true })).toHaveCount(0);
  const steps: string[] = [];
  for (const from of [30, 300, 480]) {
    await goTo(M, from);
    await M.keyboard.press('Space');
    await M.waitForTimeout(500);
    const g = await inStep(M);
    await M.keyboard.press('Space');
    steps.push(`from ${from}: ${g.median} ms (at most ${g.max})`);
    expect(g.median).toBeLessThanOrEqual(40);
  }
  s.note(steps.join('; '));
  s.step(
    `played from frames 30, 300 and 480: the sound is in step with the pictures (${steps.join('; ')})`,
  );
  s.step('done');
  await closeAll(t);
});
