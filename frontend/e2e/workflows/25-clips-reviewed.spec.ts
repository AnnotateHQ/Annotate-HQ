// Workflow 25: clips of a sample that went through review. Two annotators tag one video with
// the majority rule (of two: both must agree), mark complete, and the reviewer builds the final
// set and adds an event to it. The manager's Create clips is read before the review (the rule's
// layer, and why an event the two never tagged together gives no clips) and after it (the final
// set, with the reviewer's event). The sample made, what Insights reports for each sample and
// the final set's COCO file are read back.
import { test, expect, type Locator, type Page } from '@playwright/test';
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
  goTo,
  openEditor,
  rowOf,
  sampleAction,
  sampleStatus,
  samples,
  save,
  tagStretch,
  team,
  tickOneOfEach,
  untilReady,
  videoPoint,
  uploadOne,
  workspaceAction,
  wsUrl,
  api,
  type Person,
} from './helpers';
import { TINY_CT, codedVideo } from './media';

const SIZE = { width: 640, height: 360 };

interface Coco {
  images: { id: number; frame_number: number; editor_slice?: number }[];
  annotations: {
    image_id: number;
    annotation_type?: string;
    frame_start?: number;
    frame_end?: number;
  }[];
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

/** The tags and the shapes stored in a sample, by frame: the annotators' and the final set's. */
async function stored(p: Person, sampleId: string) {
  const rows = await annotations(p, sampleId);
  const part = (final: boolean) => {
    const of = rows.filter((a) => Boolean(a.is_final) === final);
    return {
      tags: of
        .filter((a) => a.annotation_type === 'tag')
        .map((a) => [
          a.geometry.frame_start ?? a.frame_number,
          a.geometry.frame_end ?? a.frame_number,
        ])
        .sort((x, y) => x[0]! - y[0]! || x[1]! - y[1]!),
      shapes: of
        .filter((a) => a.annotation_type !== 'tag')
        .map((a) => a.frame_number)
        .sort((x, y) => x - y),
    };
  };
  return { own: part(false), final: part(true) };
}

/** An outline on a video (polygon tool, the first shape label, four corners, W). */
async function outline(page: Page, x: number) {
  await page.keyboard.press('Escape');
  await page.keyboard.press('1');
  await page.keyboard.press('1');
  for (const [px, py] of [
    [x, 150],
    [x + 100, 150],
    [x + 100, 250],
    [x, 250],
  ] as const) {
    const p = await videoPoint(page, px, py, SIZE);
    await page.mouse.click(p.x, p.y);
  }
  await page.keyboard.press('w');
  await page.keyboard.press('Escape');
}

/** An outline on the axial view of a scan, around its middle. */
async function outlineOnScan(page: Page) {
  await page.keyboard.press('Escape');
  await page.keyboard.press('1');
  await page.keyboard.press('1');
  for (const [dx, dy] of [
    [-40, -30],
    [0, -40],
    [30, 0],
    [-10, 30],
  ] as const) {
    const b = (await page.getByTestId('scan-axial').boundingBox())!;
    await page.mouse.click(b.x + b.width / 2 + dx, b.y + b.height / 2 + dy);
  }
  await page.keyboard.press('w');
  await page.keyboard.press('Escape');
}

/** Sets how the workspace builds a final set, on its Labels page. */
async function setRule(p: Person, slug: string, ws: string, rule: string) {
  await p.page.goto(`${wsUrl(slug, ws)}/labels/final`);
  await p.page.getByLabel('How the final set is built').selectOption(rule);
  await expect
    .poll(
      async () =>
        (await api<{ overlap_rule: string }>(p, 'GET', `/api/workspaces/${ws}`)).overlap_rule,
    )
    .toBe(rule);
}

/** The text of a row of the workspace dialog, on one line. */
const rowText = async (d: Locator, label: string) =>
  (await rowOf(d, label).innerText()).replace(/\s+/g, ' ').trim();

test('clips of a reviewed sample: the majority rule before the review, the final set after it @editor', async ({
  browser,
}) => {
  const s = new Steps('25-clips-reviewed', 8);
  const t = await team(browser, 'Reviewed Clips Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
    'Ben Annotator': 'Annotator',
    'Rita Reviewer': 'Annotator',
  });
  const { mia, anna, ben, rita } = t.people;
  const M = mia.page;
  const A = anna.page;
  const B = ben.page;
  const R = rita.page;
  const slug = t.org.slug;
  const ws = await createWorkspace(mia, slug, 'Theatre', 'video');
  await addLabel(mia, slug, ws, 'Grasper', 'shape');
  await addLabel(mia, slug, ws, 'Bleeding', 'event');
  await addLabel(mia, slug, ws, 'Smoke', 'event');
  await setRule(mia, slug, ws, 'majority');
  const dRoom = await createDataset(mia, slug, ws, 'Room');
  await uploadOne(
    mia,
    slug,
    ws,
    dRoom,
    codedVideo('reviewed-room', { width: 640, height: 360, fps: 30, seconds: 20, first: 0 }),
  );
  const room = await untilReady(mia, dRoom);
  expect([room.fps, room.frame_count]).toEqual([30, 600]);
  const teamSample = await createSample(mia, slug, ws, dRoom, { name: 'Team' });
  for (const p of [anna, ben]) await assign(mia, slug, ws, dRoom, 'Team', p, 'annotator');
  await assign(mia, slug, ws, dRoom, 'Team', rita, 'reviewer');
  s.step(
    'Room at 30 fps (600 frames); sample "Team": Anna and Ben annotate, Rita reviews; labels Grasper, Bleeding and Smoke; the rule is majority',
  );

  // Bleeding: Anna 60 to 99, Ben 80 to 119 (both on 80 to 99) and Ben alone on 300 to 319.
  // Smoke: Anna 200 to 219, Ben 400 to 419 (never both). Each outlines the same place on 90.
  await openEditor(A, teamSample);
  await answerStatusPrompt(A, 'Start Working');
  await A.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(A, 60, 39, '1', 99);
  await tagStretch(A, 200, 19, '2', 219);
  await save(A);
  await A.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(A, 90);
  await outline(A, 100);
  await save(A);
  await openEditor(B, teamSample);
  await answerStatusPrompt(B, 'Start Working');
  await B.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(B, 80, 39, '1', 119);
  await tagStretch(B, 300, 19, '1', 319);
  await tagStretch(B, 400, 19, '2', 419);
  await save(B);
  await B.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(B, 90);
  await outline(B, 100);
  await save(B);
  const before = await stored(mia, teamSample);
  s.note(`stored before the review: ${JSON.stringify(before)}`);
  expect(before.own.tags).toEqual([
    [60, 99],
    [80, 119],
    [200, 219],
    [300, 319],
    [400, 419],
  ]);
  expect([before.own.shapes, before.final.tags, before.final.shapes]).toEqual([[90, 90], [], []]);
  s.step(
    'Anna tagged Bleeding on 60 to 99 and Smoke on 200 to 219; Ben Bleeding on 80 to 119 and 300 to 319, Smoke on 400 to 419; both outlined the same place on 90',
  );

  // Before the review: Create clips reads what the two agree on.
  await M.goto(wsUrl(slug, ws));
  await workspaceAction(M, 'Create clips');
  const d = M.getByRole('dialog');
  const teamRow = rowOf(d, 'Room / Team');
  await d.getByLabel('Event').selectOption({ label: 'Bleeding' });
  s.note(`Bleeding, before the review: ${await rowText(d, 'Room / Team')}`);
  await expect(teamRow).toContainText('majority of 2 layers · 30 fps · 1 clip, 20 frames');
  await d.getByLabel('Tags from').selectOption('all');
  await expect(teamRow).toContainText('every layer · 30 fps · 2 clips, 80 frames');
  await d.getByLabel('Tags from').selectOption('final');
  await expect(teamRow).toHaveAttribute('title', 'It has no final set.');
  await d.getByLabel('Event').selectOption({ label: 'Smoke' });
  await d.getByLabel('Tags from').selectOption('auto');
  s.note(`Smoke, before the review: ${await rowText(d, 'Room / Team')}`);
  await expect(teamRow).toContainText('no clips');
  await expect(teamRow.getByRole('checkbox')).toBeDisabled();
  await expect(teamRow).toHaveAttribute(
    'title',
    'No frame was tagged by most of its 2 annotators.',
  );
  await expect(d.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
  await s.shot(M, 'majority-no-clips');
  await M.keyboard.press('Escape');
  s.step(
    'before the review, Create clips gives Bleeding as "majority of 2 layers · 30 fps · 1 clip, 20 frames" (80 to 99, where both tagged), every annotator\'s tags as 2 clips, 80 frames (60 to 119, 300 to 319); Smoke is greyed: "No frame was tagged by most of its 2 annotators."; final set only: "It has no final set."',
  );

  // Both mark complete; Rita starts the review and builds the final set.
  await sampleAction(A, 'Mark Complete');
  await sampleAction(B, 'Mark Complete');
  expect(await sampleStatus(mia, teamSample)).toBe('completed');
  await openEditor(R, teamSample);
  await answerStatusPrompt(R, 'Start Review');
  expect(await sampleStatus(rita, teamSample)).toBe('review');
  await R.getByRole('button', { name: 'Final', exact: true }).click();
  await R.getByRole('button', { name: 'Build the final set' }).click();
  await expect(R.getByText(/^In the final set:/).first()).toBeVisible({ timeout: 5 * 60_000 });
  const built = (
    await R.getByText(/^In the final set:/)
      .first()
      .innerText()
  ).replace(/\n+/g, ' ');
  const afterBuild = await stored(mia, teamSample);
  s.note(`built: "${built}"; stored: ${JSON.stringify(afterBuild.final)}`);
  expect([afterBuild.final.tags, afterBuild.final.shapes]).toEqual([[[80, 99]], [90]]);
  await s.shot(R, 'final-set-built');
  s.step(
    `both marked complete, Rita started the review and built the final set: "${built}" (Bleeding on 80 to 99, the outline on 90; no Smoke)`,
  );

  // Rita adds an event to the final set: Bleeding on 300 to 319, which only Ben had tagged.
  await R.getByRole('button', { name: 'Events', exact: true }).click();
  await tagStretch(R, 300, 19, '1', 319);
  await save(R);
  const afterTag = await stored(mia, teamSample);
  s.note(`after Rita's tag: ${JSON.stringify(afterTag)}`);
  expect(afterTag.final.tags).toEqual([
    [80, 99],
    [300, 319],
  ]);
  expect(afterTag.own.tags).toEqual(before.own.tags);
  s.step(
    "Rita tagged Bleeding on 300 to 319: the tag went into the final set (80 to 99 and 300 to 319), the annotators' layers unchanged",
  );

  // After the review: Create clips reads the final set.
  await M.goto(wsUrl(slug, ws));
  await workspaceAction(M, 'Create clips');
  await d.getByLabel('Event').selectOption({ label: 'Smoke' });
  s.note(`Smoke, after the review: ${await rowText(d, 'Room / Team')}`);
  await expect(teamRow).toContainText('no clips');
  await expect(teamRow).toHaveAttribute('title', 'Its final set has no tags of this label.');
  await d.getByLabel('Event').selectOption({ label: 'Bleeding' });
  const after = await rowText(d, 'Room / Team');
  s.note(`Bleeding, after the review: ${after}`);
  await expect(teamRow).toContainText('final set · 30 fps · 2 clips, 40 frames');
  await d.getByLabel('Tags from').selectOption('final');
  await expect(teamRow).toContainText('final set · 30 fps · 2 clips, 40 frames');
  await d.getByLabel('Tags from').selectOption('all');
  await expect(teamRow).toContainText('every layer · 30 fps · 2 clips, 80 frames');
  await d.getByLabel('Tags from').selectOption('auto');
  expect(await tickOneOfEach(d)).toEqual(['Room / Team']);
  await s.shot(M, 'final-set-clips');
  await d.getByLabel('Name').fill('Reviewed clips');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Sample Reviewed clips created in 1 video/)).toBeVisible();
  await M.keyboard.press('Escape');
  const made = (await samples(mia, dRoom)).find((r) => r.name === 'Reviewed clips')!;
  const inMade = await stored(mia, made.id);
  s.note(
    `Reviewed clips: ${made.sample_type} ${JSON.stringify(made.keyframes)} ${JSON.stringify(inMade)}`,
  );
  expect([made.sample_type, made.keyframes?.clips]).toEqual([
    'clips',
    [
      [80, 99],
      [300, 319],
    ],
  ]);
  // It starts with the final set and with each annotator's work, both cut to the clips.
  expect([inMade.final.tags, inMade.final.shapes]).toEqual([
    [
      [80, 99],
      [300, 319],
    ],
    [90],
  ]);
  expect([inMade.own.tags, inMade.own.shapes]).toEqual([
    [
      [80, 99],
      [80, 99],
      [300, 319],
    ],
    [90, 90],
  ]);
  s.step(
    'after the review, Create clips gives Bleeding as "final set · 30 fps · 2 clips, 40 frames" and Smoke greyed ("Its final set has no tags of this label."); "Reviewed clips" has the clips 80 to 99 and 300 to 319 and starts with the final set (both events, the outline on 90) and with the annotators\' tags cut to the clips (Anna 80 to 99; Ben 80 to 99 and 300 to 319)',
  );

  // Insights reads the final set of "Team".
  await M.goto(`${wsUrl(slug, ws)}/insights/event`);
  const button = M.getByRole('button', { name: 'Events (CSV)', exact: true });
  await expect(button).toBeVisible({ timeout: 60_000 });
  const file = await downloadFrom(M, () => button.click(), '25-clips-reviewed');
  const rows = csv(readFileSync(file, 'utf8'));
  s.note(`Events CSV: ${JSON.stringify(rows)}`);
  const of = (sample: string, label: string) =>
    rows
      .filter((r) => r.sample === sample && r.event === label)
      .map((r) => [Number(r.first_frame), Number(r.last_frame), Number(r.seconds), r.layer])
      .sort((a, b) => Number(a[0]) - Number(b[0]));
  const reviewed = [
    [80, 99, 0.67, 'final'],
    [300, 319, 0.67, 'final'],
  ];
  expect(of('Team', 'Bleeding')).toEqual(reviewed);
  expect(of('Reviewed clips', 'Bleeding')).toEqual(reviewed);
  expect(rows.filter((r) => r.event === 'Smoke')).toEqual([]);
  expect(rows).toHaveLength(4);
  s.step(
    'Insights, Events (CSV): "Team" and "Reviewed clips" are each read from their final set: Bleeding on 80 to 99 and 300 to 319 (0.67 s each), no Smoke, 4 events in all',
  );

  // The final set's COCO file.
  await openEditor(R, teamSample);
  await answerStatusPrompt(R);
  const path = await downloadFrom(
    R,
    async () => {
      await R.getByRole('button', { name: 'Download or upload annotations (COCO)' }).click();
      await R.getByRole('button', { name: 'Download the final set only (COCO)' }).click();
    },
    '25-clips-reviewed/final',
  );
  const coco = JSON.parse(readFileSync(path, 'utf8')) as Coco;
  const at = new Map(coco.images.map((i) => [i.id, i.frame_number]));
  const tags = coco.annotations
    .filter((a) => a.annotation_type === 'tag')
    .map((a) => [a.frame_start ?? at.get(a.image_id)!, a.frame_end ?? at.get(a.image_id)!])
    .sort((a, b) => a[0]! - b[0]!);
  const shapes = coco.annotations
    .filter((a) => (a.annotation_type ?? 'shape') !== 'tag')
    .map((a) => at.get(a.image_id)!);
  s.note(`final set COCO: tags ${JSON.stringify(tags)}, shapes ${JSON.stringify(shapes)}`);
  expect([tags, shapes]).toEqual([
    [
      [80, 99],
      [300, 319],
    ],
    [90],
  ]);
  s.step(
    'the final set downloaded as COCO: Bleeding on 80 to 99 and 300 to 319 and the outline on 90',
  );

  await closeAll(t);
});

test('samples from the slice marks of a reviewed CT scan: the majority rule before the review, the final set after it @editor', async ({
  browser,
}) => {
  const s = new Steps('25-clips-reviewed-ct', 7);
  const t = await team(browser, 'Reviewed CT Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
    'Ben Annotator': 'Annotator',
    'Rita Reviewer': 'Annotator',
  });
  const { mia, anna, ben, rita } = t.people;
  const M = mia.page;
  const A = anna.page;
  const B = ben.page;
  const R = rita.page;
  const slug = t.org.slug;
  const ws = await createWorkspace(mia, slug, 'Abdomen', 'ct');
  await addLabel(mia, slug, ws, 'Liver', 'shape');
  await addLabel(mia, slug, ws, 'Tumour', 'event');
  await addLabel(mia, slug, ws, 'Cyst', 'event');
  await setRule(mia, slug, ws, 'majority');
  const d1 = await createDataset(mia, slug, ws, 'Patient 1');
  await uploadOne(mia, slug, ws, d1, TINY_CT, {}, true);
  await untilReady(mia, d1);
  const whole = await createSample(mia, slug, ws, d1, { name: 'Whole' });
  for (const p of [anna, ben]) await assign(mia, slug, ws, d1, 'Whole', p, 'annotator');
  await assign(mia, slug, ws, d1, 'Whole', rita, 'reviewer');
  s.step(
    'Patient 1 (40 slices); sample "Whole": Anna and Ben annotate, Rita reviews; labels Liver, Tumour and Cyst; the rule is majority',
  );

  // Slices are numbered from 1 on screen and from 0 when stored. Tumour: Anna 10 to 19, Ben 15
  // to 24 (both on 15 to 19) and Ben alone on 30 to 32. Cyst: Anna 25 to 27, Ben 35 to 37.
  await openEditor(A, whole, true);
  await answerStatusPrompt(A, 'Start Working');
  await A.getByRole('button', { name: 'Slice marks', exact: true }).click();
  await tagStretch(A, 10, 9, '1', 19);
  await tagStretch(A, 25, 2, '2', 27);
  await save(A);
  await A.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(A, 17);
  await outlineOnScan(A);
  await save(A);
  await openEditor(B, whole, true);
  await answerStatusPrompt(B, 'Start Working');
  await B.getByRole('button', { name: 'Slice marks', exact: true }).click();
  await tagStretch(B, 15, 9, '1', 24);
  await tagStretch(B, 30, 2, '1', 32);
  await tagStretch(B, 35, 2, '2', 37);
  await save(B);
  await B.getByRole('button', { name: 'Shapes', exact: true }).click();
  await goTo(B, 17);
  await outlineOnScan(B);
  await save(B);
  const before = await stored(mia, whole);
  s.note(`stored before the review: ${JSON.stringify(before)}`);
  expect(before.own.tags).toEqual([
    [9, 18],
    [14, 23],
    [24, 26],
    [29, 31],
    [34, 36],
  ]);
  expect([before.own.shapes, before.final.tags, before.final.shapes]).toEqual([[16, 16], [], []]);
  s.step(
    'Anna marked Tumour on slices 10 to 19 and Cyst on 25 to 27; Ben Tumour on 15 to 24 and 30 to 32, Cyst on 35 to 37; both outlined Liver at the same place on slice 17',
  );

  // Before the review: what the two agree on.
  await M.goto(wsUrl(slug, ws));
  await workspaceAction(M, 'Samples from slice marks');
  const d = M.getByRole('dialog');
  const row = rowOf(d, 'Patient 1 / Whole');
  await d.getByLabel('Slice mark', { exact: true }).selectOption({ label: 'Tumour' });
  s.note(`Tumour, before the review: ${await rowText(d, 'Patient 1 / Whole')}`);
  await expect(row).toContainText('majority of 2 layers · every slice · 1 slice range, 5 slices');
  await d.getByLabel('Slice marks from').selectOption('all');
  await expect(row).toContainText('every layer · every slice · 2 slice ranges, 18 slices');
  await d.getByLabel('Slice marks from').selectOption('final');
  await expect(row).toHaveAttribute('title', 'It has no final set.');
  await d.getByLabel('Slice mark', { exact: true }).selectOption({ label: 'Cyst' });
  await d.getByLabel('Slice marks from').selectOption('auto');
  s.note(`Cyst, before the review: ${await rowText(d, 'Patient 1 / Whole')}`);
  await expect(row).toContainText('no slice ranges');
  await expect(row.getByRole('checkbox')).toBeDisabled();
  await expect(row).toHaveAttribute('title', 'No slice was tagged by most of its 2 annotators.');
  await s.shot(M, 'ct-majority-no-ranges');
  await M.keyboard.press('Escape');
  s.step(
    'before the review, Samples from slice marks gives Tumour as "majority of 2 layers · every slice · 1 slice range, 5 slices" (15 to 19), every annotator\'s marks as 2 slice ranges, 18 slices (10 to 24, 30 to 32); Cyst is greyed: "No slice was tagged by most of its 2 annotators."; final set only: "It has no final set."',
  );

  // Both mark complete; Rita starts the review, builds the final set and marks Tumour on 30 to
  // 32 in it.
  await sampleAction(A, 'Mark Complete');
  await sampleAction(B, 'Mark Complete');
  expect(await sampleStatus(mia, whole)).toBe('completed');
  await openEditor(R, whole, true);
  await answerStatusPrompt(R, 'Start Review');
  expect(await sampleStatus(rita, whole)).toBe('review');
  await R.getByRole('button', { name: 'Final', exact: true }).click();
  await R.getByRole('button', { name: 'Build the final set' }).click();
  await expect(R.getByText(/^In the final set:/).first()).toBeVisible({ timeout: 5 * 60_000 });
  const built = (
    await R.getByText(/^In the final set:/)
      .first()
      .innerText()
  ).replace(/\n+/g, ' ');
  const afterBuild = await stored(mia, whole);
  s.note(`built: "${built}"; stored: ${JSON.stringify(afterBuild.final)}`);
  expect([afterBuild.final.tags, afterBuild.final.shapes]).toEqual([[[14, 18]], [16]]);
  await R.getByRole('button', { name: 'Slice marks', exact: true }).click();
  await tagStretch(R, 30, 2, '1', 32);
  await save(R);
  const afterTag = await stored(mia, whole);
  s.note(`after Rita's mark: ${JSON.stringify(afterTag)}`);
  expect(afterTag.final.tags).toEqual([
    [14, 18],
    [29, 31],
  ]);
  expect(afterTag.own.tags).toEqual(before.own.tags);
  await s.shot(R, 'ct-final-set');
  s.step(
    `both marked complete, Rita started the review and built the final set: "${built}" (Tumour on 15 to 19, the outline on 17); her own mark on 30 to 32 went into the final set, the annotators' layers unchanged`,
  );

  // After the review: the final set.
  await M.goto(wsUrl(slug, ws));
  await workspaceAction(M, 'Samples from slice marks');
  await d.getByLabel('Slice mark', { exact: true }).selectOption({ label: 'Cyst' });
  s.note(`Cyst, after the review: ${await rowText(d, 'Patient 1 / Whole')}`);
  await expect(row).toContainText('no slice ranges');
  await expect(row).toHaveAttribute('title', 'Its final set has no slice marks of this label.');
  await d.getByLabel('Slice mark', { exact: true }).selectOption({ label: 'Tumour' });
  s.note(`Tumour, after the review: ${await rowText(d, 'Patient 1 / Whole')}`);
  await expect(row).toContainText('final set · every slice · 2 slice ranges, 8 slices');
  expect(await tickOneOfEach(d, true)).toEqual(['Patient 1 / Whole']);
  await s.shot(M, 'ct-final-set-ranges');
  await d.getByLabel('Name').fill('Reviewed slices');
  await d.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(d.getByText(/Sample Reviewed slices created in 1 scan/)).toBeVisible();
  await M.keyboard.press('Escape');
  const made = (await samples(mia, d1)).find((r) => r.name === 'Reviewed slices')!;
  const inMade = await stored(mia, made.id);
  s.note(`Reviewed slices: ${JSON.stringify(made.keyframes)} ${JSON.stringify(inMade)}`);
  expect(made.keyframes?.clips).toEqual([
    [14, 18],
    [29, 31],
  ]);
  expect([inMade.final.tags, inMade.final.shapes]).toEqual([
    [
      [14, 18],
      [29, 31],
    ],
    [16],
  ]);
  expect([inMade.own.tags, inMade.own.shapes]).toEqual([
    [
      [14, 18],
      [14, 18],
      [29, 31],
    ],
    [16, 16],
  ]);
  s.step(
    'after the review, Tumour is "final set · every slice · 2 slice ranges, 8 slices" and Cyst greyed ("Its final set has no slice marks of this label."); "Reviewed slices" has slices 15 to 19 and 30 to 32 and starts with the final set (both marks, the outline on 17) and with the annotators\' marks cut to its slices',
  );

  // Insights reads the final set of each sample.
  await M.goto(`${wsUrl(slug, ws)}/insights/event`);
  const button = M.getByRole('button', { name: 'Slice marks (CSV)', exact: true });
  await expect(button).toBeVisible({ timeout: 60_000 });
  const file = await downloadFrom(M, () => button.click(), '25-clips-reviewed/ct');
  const rows = csv(readFileSync(file, 'utf8'));
  s.note(`Slice marks CSV: ${JSON.stringify(rows)}`);
  const of = (sample: string) =>
    rows
      .filter((r) => r.sample === sample)
      .map((r) => [Number(r.first_slice), Number(r.last_slice), Number(r.slices), r.layer])
      .sort((a, b) => Number(a[0]) - Number(b[0]));
  const reviewed = [
    [15, 19, 5, 'final'],
    [30, 32, 3, 'final'],
  ];
  expect(of('Whole')).toEqual(reviewed);
  expect(of('Reviewed slices')).toEqual(reviewed);
  expect(rows.filter((r) => Object.values(r).includes('Cyst'))).toEqual([]);
  expect(rows).toHaveLength(4);
  s.step(
    'Insights, Slice marks (CSV): "Whole" and "Reviewed slices" are each read from their final set: Tumour on slices 15 to 19 and 30 to 32, no Cyst, 4 marks in all',
  );

  // The final set's COCO file numbers slices as the scan file does.
  await openEditor(R, whole, true);
  await answerStatusPrompt(R);
  const path = await downloadFrom(
    R,
    async () => {
      await R.getByRole('button', { name: 'Download or upload annotations (COCO)' }).click();
      await R.getByRole('button', { name: 'Download the final set only (COCO)' }).click();
    },
    '25-clips-reviewed/ct-final',
  );
  const coco = JSON.parse(readFileSync(path, 'utf8')) as Coco;
  const at = new Map(coco.images.map((i) => [i.id, i.frame_number]));
  const editor = new Map(coco.images.map((i) => [i.frame_number, i.editor_slice]));
  const tags = coco.annotations
    .filter((a) => a.annotation_type === 'tag')
    .map((a) => [a.frame_start ?? at.get(a.image_id)!, a.frame_end ?? at.get(a.image_id)!])
    .sort((a, b) => a[0]! - b[0]!);
  const shapes = coco.annotations
    .filter((a) => (a.annotation_type ?? 'shape') !== 'tag')
    .map((a) => at.get(a.image_id)!);
  s.note(
    `final set COCO: tags ${JSON.stringify(tags)}, shapes ${JSON.stringify(shapes)}, editor slice of the outline ${editor.get(shapes[0]!)}`,
  );
  expect([tags, shapes]).toEqual([
    [
      [8, 10],
      [21, 25],
    ],
    [23],
  ]);
  s.step(
    'the final set downloaded as COCO, in slices of the scan file: Tumour on 8 to 10 and 21 to 25 (30 to 32 and 15 to 19 in the editor) and the outline on 23 (17 in the editor)',
  );

  await closeAll(t);
});
