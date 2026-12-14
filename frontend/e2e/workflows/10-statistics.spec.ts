// Workflow 10: statistics. Two annotators and a reviewer work on a sample to approval; one
// annotator works alone on a second sample; a third sample has nobody. The figures must match
// what was done: statuses, who waits for whom, each person's time and annotations, the
// statistics ZIP, and the Insights counts and CSV files. An annotator sees only their own part.
import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import {
  Steps,
  addLabel,
  annotations,
  answerStatusPrompt,
  api,
  assign,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  downloadFrom,
  drawBoxOnVideo,
  goTo,
  openEditor,
  sampleAction,
  save,
  tagStretch,
  team,
  untilReady,
  unzipList,
  unzipRead,
  uploadOne,
  wsUrl,
  type Person,
} from './helpers';
import { squareAt, twoObjects } from './media';

const SIZE = { width: 640, height: 360 };
const square = (f: number) => squareAt(f, 12, 25);

interface Stats {
  samples: {
    id: string;
    name: string;
    status: string;
    annotation_counts: Record<string, number>;
  }[];
  time_logs: { sample_id: string; user_id: string; seconds: number }[];
  work: { sample_id: string; user_id: string; annotations: number }[];
}
const stats = (p: Person, orgId: string) =>
  api<Stats>(p, 'GET', `/api/samples/statistics?organization_id=${orgId}`);
const secondsOf = (st: Stats, sample: string, user: string) =>
  st.time_logs
    .filter((t) => t.sample_id === sample && t.user_id === user)
    .reduce((n, t) => n + t.seconds, 0);

/** Keeps the editor busy with small mouse moves, so its clock counts, for about this long. */
async function work(page: Page, seconds: number) {
  const c = (await page.getByTestId('annotation-canvas').boundingBox())!;
  const end = Date.now() + seconds * 1000;
  for (let i = 0; Date.now() < end; i++) {
    await page.mouse.move(
      c.x + c.width * (0.3 + 0.05 * (i % 5)),
      c.y + c.height * (0.3 + 0.04 * (i % 7)),
    );
    await page.waitForTimeout(1500);
  }
}
async function boxAt(page: Page, f: number) {
  const q = square(f);
  await goTo(page, f);
  await drawBoxOnVideo(
    page,
    '1',
    { x: q.x, y: q.y },
    { x: q.x + q.width, y: q.y + q.height },
    SIZE,
  );
}
/** Parses a small CSV (no quoted commas or new lines in the cells used here). */
function csv(text: string) {
  const [head, ...rows] = text
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/);
  const cols = head!.split(',');
  return rows.map((r) =>
    Object.fromEntries(r.split(',').map((v, i) => [cols[i]!, v.replace(/^"|"$/g, '')])),
  );
}

test('statistics match the work done, in the pages, the ZIP and Insights', async ({ browser }) => {
  const s = new Steps('10-statistics', 10);
  const t = await team(browser, 'Stats Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
    'Ben Annotator': 'Annotator',
    'Rita Reviewer': 'Annotator',
  });
  const { mia, anna, ben, rita } = t.people;
  const slug = t.org.slug;
  const ws = await createWorkspace(mia, slug, 'Laparoscopy', 'video');
  await addLabel(mia, slug, ws, 'Grasper', 'shape');
  await addLabel(mia, slug, ws, 'Bleeding', 'event');
  const ds = await createDataset(mia, slug, ws, 'Case 10');
  await uploadOne(mia, slug, ws, ds, twoObjects('two-objects', 12, 25));
  await untilReady(mia, ds);
  const both = await createSample(mia, slug, ws, ds, { name: 'Both' });
  const alone = await createSample(mia, slug, ws, ds, { name: 'Anna alone' });
  const nobody = await createSample(mia, slug, ws, ds, { name: 'Nobody' });
  for (const p of [anna, ben]) await assign(mia, slug, ws, ds, 'Both', p, 'annotator');
  await assign(mia, slug, ws, ds, 'Both', rita, 'reviewer');
  await assign(mia, slug, ws, ds, 'Anna alone', anna, 'annotator');
  s.step(
    'a manager made 3 samples: "Both" (Anna and Ben, Rita reviews), "Anna alone" and "Nobody"',
  );

  // Both annotators draw the same 2 boxes and the same event on "Both", and work a while.
  const busy: Record<string, number> = {};
  for (const [p, secs] of [
    [anna, 30],
    [ben, 15],
  ] as const) {
    const P = p.page;
    await openEditor(P, both);
    await answerStatusPrompt(P, 'Start Working');
    const t0 = Date.now();
    await boxAt(P, 0);
    await boxAt(P, 40);
    await P.getByRole('button', { name: 'Events', exact: true }).click();
    await tagStretch(P, 60, 9, '1', 69);
    await save(P);
    await work(P, secs);
    await sampleAction(P, 'Mark Complete');
    busy[p.fullName] = Math.round((Date.now() - t0) / 1000);
    await P.goto('/');
  }
  // Anna alone: a box, an event and a free text; she marks it complete, with no reviewer assigned.
  const A = anna.page;
  await openEditor(A, alone);
  await answerStatusPrompt(A, 'Start Working');
  await boxAt(A, 0);
  await A.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(A, 10, 9, '1', 19);
  await A.getByRole('button', { name: 'Text', exact: true }).click();
  const bar = A.getByRole('region', { name: 'Text' });
  await goTo(A, 100);
  await bar.getByRole('textbox').click();
  await A.keyboard.type('Calot triangle');
  await A.keyboard.press('Tab');
  await save(A);
  await work(A, 10);
  await sampleAction(A, 'Mark Complete');
  await A.goto('/');
  s.step(
    `Anna and Ben each drew 2 boxes and a Bleeding event on "Both" and marked complete (in the editor about ${busy['Anna Annotator']} s and ${busy['Ben Annotator']} s); Anna drew a box, an event and a text on "Anna alone" and marked it complete`,
  );

  const R = rita.page;
  await openEditor(R, both);
  await answerStatusPrompt(R, 'Start Review');
  await R.getByRole('button', { name: 'Final', exact: true }).click();
  await R.getByRole('button', { name: 'Build the final set' }).click();
  await expect(R.getByText(/^In the final set:/).first()).toBeVisible({ timeout: 5 * 60_000 });
  await work(R, 6).catch(() => {});
  await sampleAction(R, 'Approve');
  await R.goto('/');
  const finalRows = (await annotations(rita, both)).filter((a) => a.is_final);
  s.step(
    `Rita reviewed "Both", built the final set (${finalRows.length} annotations) and approved it`,
  );

  // The figures behind the statistics pages.
  await expect
    .poll(async () => secondsOf(await stats(mia, t.org.id), alone, anna.id), { timeout: 90_000 })
    .toBeGreaterThan(0);
  const st = await stats(mia, t.org.id);
  const status = Object.fromEntries(st.samples.map((x) => [x.name, x.status]));
  const sec = {
    annaBoth: secondsOf(st, both, anna.id),
    benBoth: secondsOf(st, both, ben.id),
    annaAlone: secondsOf(st, alone, anna.id),
    ritaBoth: secondsOf(st, both, rita.id),
  };
  const workOf = (sample: string, user: string) =>
    st.work.find((w) => w.sample_id === sample && w.user_id === user)?.annotations ?? 0;
  s.note(
    `statuses ${JSON.stringify(status)}; seconds ${JSON.stringify(sec)}; work ${JSON.stringify(st.work.map((w) => [w.sample_id.slice(0, 6), w.user_id.slice(0, 6), w.annotations]))}`,
  );
  expect(status).toEqual({ Both: 'approved', 'Anna alone': 'completed', Nobody: 'pending' });
  expect(sec.annaBoth).toBeGreaterThanOrEqual(20);
  expect(sec.annaBoth).toBeLessThanOrEqual(busy['Anna Annotator']! + 5);
  expect(sec.benBoth).toBeGreaterThanOrEqual(10);
  expect(sec.benBoth).toBeLessThan(sec.annaBoth);
  expect(sec.annaAlone).toBeGreaterThanOrEqual(6);
  expect(workOf(both, anna.id)).toBe(3);
  expect(workOf(both, ben.id)).toBe(3);
  expect(workOf(alone, anna.id)).toBe(3);
  s.step(
    `stored: statuses approved / completed / pending; time Anna ${sec.annaBoth} s and Ben ${sec.benBoth} s on "Both", Anna ${sec.annaAlone} s alone, Rita ${sec.ritaBoth} s; 3 annotations each`,
  );

  // Organization statistics, Current state.
  const M = mia.page;
  await M.goto(`/org/${slug}/stats`);
  const samplesTable = M.getByRole('table').filter({
    has: M.getByRole('columnheader', { name: 'Waiting for' }),
  });
  await expect(samplesTable).toBeVisible({ timeout: 60_000 });
  const rowOf = (name: string) =>
    samplesTable.getByRole('row', { name: new RegExp(`^${name} Laparoscopy / Case 10 `) });
  await expect(rowOf('Both')).toContainText(/Approved/i);
  await expect(rowOf('Both').getByRole('img', { name: 'marked their part complete' })).toHaveCount(
    2,
  );
  await expect(
    rowOf('Anna alone').getByRole('img', { name: 'marked their part complete' }),
  ).toHaveCount(1);
  await expect(rowOf('Anna alone')).toContainText('No reviewer');
  const attention = M.getByText('Needs attention').locator(
    'xpath=ancestor::*[self::section or self::div][1]',
  );
  const att = (await M.locator('body').innerText()).replace(/\n+/g, ' / ');
  const noAnnotator = att.slice(
    att.indexOf('No annotator assigned'),
    att.indexOf('No annotator assigned') + 80,
  );
  const noReviewer = att.slice(
    att.indexOf('No reviewer assigned'),
    att.indexOf('No reviewer assigned') + 80,
  );
  s.note(`needs attention: ${noAnnotator} | ${noReviewer}`);
  expect(noAnnotator).toContain('Nobody');
  expect(noReviewer).toContain('Anna alone');
  await expect(attention.first()).toBeVisible();
  const people = M.getByRole('table').filter({
    has: M.getByRole('columnheader', { name: 'To annotate' }),
  });
  const personRow = async (name: string) =>
    (
      await people
        .getByRole('row', { name: new RegExp(`^${name} `) })
        .getByRole('cell')
        .allInnerTexts()
    ).map((c) => c.trim());
  const annaRow = await personRow('Anna Annotator');
  const benRow = await personRow('Ben Annotator');
  s.note(`People: ${annaRow.join(' | ')} || ${benRow.join(' | ')}`);
  // To annotate, To review, Marked complete, Time.
  expect(annaRow.slice(1, 5)).toEqual(['–', '–', '2 of 2', `${sec.annaBoth + sec.annaAlone}s`]);
  expect(benRow.slice(1, 5)).toEqual(['–', '–', '1 of 1', `${sec.benBoth}s`]);
  await s.shot(M, 'current-state');
  s.step(
    `Organization statistics: "Both" approved with 2 parts marked complete; "Nobody" under No annotator assigned, "Anna alone" under No reviewer assigned; Anna 2 of 2 marked complete, ${annaRow[4]}; Ben 1 of 1, ${benRow[4]}`,
  );

  // The statistics ZIP.
  const zip = await downloadFrom(
    M,
    () => M.getByRole('button', { name: 'Export all (ZIP)' }).click(),
    '10-statistics',
  );
  const files = unzipList(zip);
  s.note(`ZIP: ${files.join(', ')}`);
  const time = csv(
    unzipRead(
      zip,
      files.find((f) => f.endsWith('time_per_user_sample.csv'))!,
    ),
  );
  const smp = csv(
    unzipRead(
      zip,
      files.find((f) => f.endsWith('samples.csv'))!,
    ),
  );
  const trans = csv(
    unzipRead(
      zip,
      files.find((f) => f.endsWith('status_transitions.csv'))!,
    ),
  );
  const zipSec = (sample: string, user: string) =>
    time
      .filter((r) => r.sample_id === sample && r.user_id === user)
      .reduce((n, r) => n + Number(r.seconds), 0);
  expect(zipSec(both, anna.id)).toBe(sec.annaBoth);
  expect(zipSec(both, ben.id)).toBe(sec.benBoth);
  expect(Object.fromEntries(smp.map((r) => [r.sample, r.status]))).toEqual(status);
  const path = trans
    .filter((r) => r.sample_id === both)
    .map((r) => `${r.from_status}>${r.to_status}`);
  s.note(
    `transitions of "Both": ${path.join(', ')}; samples.csv total_annotations ${smp.map((r) => `${r.sample}=${r.total_annotations}`).join(', ')}`,
  );
  expect(path[path.length - 1]).toMatch(/>approved$/);
  s.step(
    `Export all (ZIP): ${files.length} files; the times and statuses match the page's; "Both" went ${path.join(', ')}`,
  );

  // Insights: the final set of "Both", Anna's layer on "Anna alone".
  await M.goto(`${wsUrl(slug, ws)}/insights/event`);
  await expect(M.getByRole('tab', { name: /^Shape/ })).toContainText('3', { timeout: 60_000 });
  await expect(M.getByRole('tab', { name: /^Event/ })).toContainText('2');
  await expect(M.getByRole('tab', { name: /^Text/ })).toContainText('1');
  const ev = await downloadFrom(
    M,
    () => M.getByRole('button', { name: 'Events (CSV)' }).click(),
    '10-statistics',
  );
  const evRows = csv(readFileSync(ev, 'utf8'));
  s.note(`Events CSV: ${JSON.stringify(evRows)}`);
  expect(
    evRows.map((r) => [r.sample, r.event, r.first_frame ?? r.first, r.last_frame ?? r.last]).sort(),
  ).toEqual([
    ['Anna alone', 'Bleeding', '10', '19'],
    ['Both', 'Bleeding', '60', '69'],
  ]);
  await M.goto(`${wsUrl(slug, ws)}/insights/text`);
  await M.getByLabel('Search texts').fill('calot');
  await expect(M.getByText('Calot triangle').first()).toBeVisible();
  s.step(
    'Insights: Shape 3, Event 2, Text 1 (the final set of "Both" and Anna\'s work alone); the Events CSV has both events with their frames; the text search finds "Calot triangle"',
  );

  // Anna's own view.
  const annaSt = await stats(anna, t.org.id);
  s.note(
    `Anna's statistics: samples ${annaSt.samples.map((x) => x.name).join(', ')}; time rows ${JSON.stringify(annaSt.time_logs.map((x) => x.user_id === anna.id))}`,
  );
  expect(annaSt.samples.map((x) => x.name).sort()).toEqual(['Anna alone', 'Both']);
  expect(annaSt.time_logs.every((x) => x.user_id === anna.id)).toBe(true);
  await A.goto(`${wsUrl(slug, ws)}/insights`);
  await expect(A.getByRole('tab', { name: /^Workspace statistics/ })).toBeVisible({
    timeout: 30_000,
  });
  await expect(A.getByRole('tab', { name: /^Shape/ })).toHaveCount(0);
  await A.goto(`/org/${slug}/stats`);
  await expect(A.getByRole('button', { name: 'Export all (ZIP)' })).toHaveCount(0);
  s.step(
    'Anna sees only her 2 samples and her own time, Insights shows her only Workspace statistics, and she has no export',
  );

  // Rita's annotations do not count as an annotator's.
  expect(workOf(both, rita.id)).toBe(0);
  expect(st.time_logs.filter((x) => x.sample_id === nobody)).toEqual([]);
  expect(st.work.filter((x) => x.sample_id === nobody)).toEqual([]);
  s.step(
    `Rita's review time is counted for her (${sec.ritaBoth} s) with no annotator work on "Both"; "Nobody" has no time and no work`,
  );
  s.step('done');
  await closeAll(t);
});
