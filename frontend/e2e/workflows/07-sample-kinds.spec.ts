// Workflow 07: every kind of sample. One video gets a sample of a frame range, one at a reduced
// frame rate, one of random frames and one of evenly spaced frames. On each, an annotator steps
// through its frames, draws a box, tags an event over three of its frames and writes a text; what
// is stored is on the sample's own frames, and Insights measures the events as the sample's
// frames stand for the video.
import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import {
  Steps,
  addLabel,
  annotations,
  answerStatusPrompt,
  assign,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  downloadFrom,
  drawBoxOnVideo,
  frameNow,
  goTo,
  labels,
  openEditor,
  samples,
  save,
  team,
  untilReady,
  uploadOne,
  wsUrl,
  type SampleChoice,
} from './helpers';
import { squareAt, twoObjects } from './media';

const SIZE = { width: 640, height: 360 };
const FPS = 25;
const FRAMES = 300;

/** The frames a sample shows, in order. */
function framesOf(
  kind: string,
  row: { keyframes?: { frames?: number[] } | null },
  c: SampleChoice,
) {
  if (row.keyframes?.frames?.length) return [...row.keyframes.frames].sort((a, b) => a - b);
  if (kind === 'range')
    return Array.from({ length: c.end! - c.start! + 1 }, (_, i) => c.start! + i);
  if (kind === 'reduced')
    return Array.from({ length: Math.ceil(FRAMES / (FPS / c.fps!)) }, (_, i) => i * (FPS / c.fps!));
  return Array.from({ length: FRAMES }, (_, i) => i);
}

/** Annotates on a sample's own frames with the keys. A sample of random or evenly spaced frames
 *  shows the whole video with its frames marked: Home and End go to the video's ends, and A/D
 *  step between its frames. The other samples show only their frames, stepped with Q/E. */
async function annotateOn(page: Page, frames: number[], text: string, sampled: boolean) {
  const step = sampled ? 'd' : 'e';
  const last = sampled ? FRAMES - 1 : frames[frames.length - 1];
  await page.keyboard.press('Home');
  await expect.poll(() => frameNow(page)).toBe(sampled ? 0 : frames[0]);
  if ((await frameNow(page)) !== frames[0]) await page.keyboard.press(step);
  await expect.poll(() => frameNow(page)).toBe(frames[0]);
  await page.keyboard.press(step);
  await page.keyboard.press(step);
  await expect.poll(() => frameNow(page)).toBe(frames[2]);
  // A drag while the frame just stepped to is loading draws nothing, by design: wait for it, as
  // goTo does.
  await expect
    .poll(() => page.evaluate(() => document.querySelector('video')!.seeking))
    .toBe(false);
  await expect(page.getByText(/^Loading (frame|slice)/)).toHaveCount(0, { timeout: 30_000 });
  await page.waitForTimeout(400);
  const q = squareAt(frames[2]!, 12, FPS);
  await drawBoxOnVideo(
    page,
    '1',
    { x: q.x, y: q.y },
    { x: q.x + q.width, y: q.y + q.height },
    SIZE,
  );
  // The event: [ on its 4th frame, two steps, and the label key.
  await page.getByRole('button', { name: 'Events', exact: true }).click();
  await goTo(page, frames[3]!);
  await page.keyboard.press('[');
  await page.keyboard.press(step);
  await page.keyboard.press(step);
  await expect.poll(() => frameNow(page)).toBe(frames[5]);
  await expect(page.getByText(/^Loading (frame|slice)/)).toHaveCount(0);
  await page.waitForTimeout(300);
  await page.keyboard.press('1');
  await expect(page.getByText(/^Tagged 3 frames/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await goTo(page, frames[6]!);
  const bar = page.getByRole('region', { name: 'Text' });
  await bar.getByRole('textbox').click();
  await page.keyboard.type(text);
  await page.keyboard.press('Tab');
  await save(page);
  await page.getByRole('button', { name: 'Shapes', exact: true }).click();
  await page.keyboard.press('End');
  await expect.poll(() => frameNow(page)).toBe(last);
  return last;
}

test('a box, an event and a text on each kind of sample land on its own frames @editor', async ({
  browser,
}) => {
  const s = new Steps('07-sample-kinds', 7);
  const t = await team(browser, 'Kinds Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  const slug = t.org.slug;
  const ws = await createWorkspace(mia, slug, 'Laparoscopy', 'video');
  await addLabel(mia, slug, ws, 'Grasper', 'shape');
  await addLabel(mia, slug, ws, 'Bleeding', 'event');
  const L = Object.fromEntries((await labels(mia, ws)).map((l) => [l.name, l.id]));
  const ds = await createDataset(mia, slug, ws, 'Case 7');
  await uploadOne(mia, slug, ws, ds, twoObjects('two-objects', 12, FPS));
  await untilReady(mia, ds);
  const kinds: [string, SampleChoice][] = [
    ['range', { name: 'Frames 50 to 149', kind: 'range', start: 50, end: 149 }],
    ['reduced', { name: '5 fps', kind: 'reduced', fps: 5 }],
    ['random', { name: 'Random 10%', kind: 'random', percent: 10 }],
    ['even', { name: 'Even 10%', kind: 'even', percent: 10 }],
  ];
  const ids: Record<string, string> = {};
  for (const [k, c] of kinds) {
    ids[k] = await createSample(mia, slug, ws, ds, c);
    await assign(mia, slug, ws, ds, c.name, anna, 'annotator');
  }
  const rows = await samples(mia, ds);
  const frames: Record<string, number[]> = {};
  for (const [k, c] of kinds)
    frames[k] = framesOf(
      k,
      rows.find((r) => r.id === ids[k])!,
      c,
    );
  s.note(
    Object.entries(frames)
      .map(([k, f]) => `${k}: ${f.length} frames, first ${f.slice(0, 8).join(',')}`)
      .join(' | '),
  );
  expect(frames.reduced!.slice(0, 3)).toEqual([0, 5, 10]);
  expect(frames.random!.length).toBe(30);
  expect(frames.even!.length).toBe(30);
  s.step(
    'a manager made 4 samples of one 300-frame video: frames 50 to 149, 5 fps, 30 random frames, 30 evenly spaced frames',
  );

  for (const [k, c] of kinds) {
    const A = anna.page;
    await openEditor(A, ids[k]!);
    await answerStatusPrompt(A, 'Start Working');
    const f = frames[k]!;
    const sampled = k === 'random' || k === 'even';
    const end = await annotateOn(A, f, `Note on ${c.name}`, sampled);
    const got = await annotations(anna, ids[k]!);
    const box = got.find((a) => a.annotation_type === 'bounding_box');
    const tags = got.filter((a) => a.annotation_type === 'tag');
    const txt = got.find((a) => a.annotation_type === 'text');
    // A continuous sample stores the event as one span; a frame-by-frame sample stores one mark
    // on each of its frames.
    const span = tags.length === 1 && tags[0]!.geometry.frame_start != null;
    const tagged = tags
      .flatMap((a) =>
        a.geometry.frame_start != null
          ? Array.from(
              { length: a.geometry.frame_end! - a.geometry.frame_start + 1 },
              (_, i) => a.geometry.frame_start! + i,
            )
          : [a.frame_number],
      )
      .sort((x, y) => x - y);
    s.note(
      `${k}: box ${box?.frame_number}, event ${span ? 'span' : 'marks'} on ${tagged.join(',')}, text ${txt?.frame_number}`,
    );
    expect([box?.frame_number, tagged, txt?.frame_number]).toEqual([f[2], f.slice(3, 6), f[6]]);
    expect(tags.every((a) => a.label_id === L.Bleeding)).toBe(true);
    expect(span).toBe(k === 'range');
    s.step(
      `${c.name}: Home then ${sampled ? 'D' : 'E'} twice reach its 3rd frame (${f[2]}); the box, the event over its frames ${f[3]} to ${f[5]} (${span ? 'one span' : 'one mark per frame'}) and the text on ${f[6]} are stored there; End goes to ${end}${sampled ? ', the end of the video, which this sample shows whole with its frames marked' : ', its last frame'}`,
    );
  }

  // Insights: each event as the sample's frames stand for the video.
  const M = mia.page;
  await M.goto(`${wsUrl(slug, ws)}/insights/event`);
  await expect(M.getByRole('button', { name: 'Events (CSV)' })).toBeVisible({ timeout: 60_000 });
  const csvFile = await downloadFrom(
    M,
    () => M.getByRole('button', { name: 'Events (CSV)' }).click(),
    '07-sample-kinds',
  );
  const lines = readFileSync(csvFile, 'utf8')
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/);
  const cols = lines[0]!.split(',');
  const ev = lines
    .slice(1)
    .map((l) =>
      Object.fromEntries(l.split(',').map((v, i) => [cols[i]!, v.replace(/^"|"$/g, '')])),
    );
  s.note(`Events CSV: ${JSON.stringify(ev)}`);
  const secs = (name: string) => Number(ev.find((r) => r.sample === name)?.seconds);
  expect(secs('Frames 50 to 149')).toBeCloseTo(3 / FPS, 2);
  expect(secs('5 fps')).toBeCloseTo(3 / 5, 2);
  // On random and evenly spaced frames too, each tagged frame lasts until the next frame of the
  // sample: the event on its 4th to 6th frames ends at its 7th.
  for (const k of ['random', 'even'] as const) {
    const f = frames[k]!;
    expect(secs(k === 'random' ? 'Random 10%' : 'Even 10%')).toBeCloseTo((f[6]! - f[3]!) / FPS, 2);
  }
  expect(secs('Even 10%')).toBeCloseTo(30 / FPS, 2);
  s.step(
    `Insights reads every sample: the event lasts ${secs('Frames 50 to 149')} s on the frame range (3 frames), ${secs('5 fps')} s at 5 fps (3 frames each standing for 0.2 s), ${secs('Random 10%')} s and ${secs('Even 10%')} s on the random and evenly spaced frames (each tagged frame until the next one)`,
  );
  await closeAll(t);
});
