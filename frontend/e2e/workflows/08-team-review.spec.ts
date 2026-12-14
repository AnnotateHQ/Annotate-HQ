// Workflow 8: a team reviews a video sample. Three annotators work blind; two mark complete; the
// manager makes the third a reviewer instead, so the sample has three reviewers. Rita starts the
// review and builds the final set; Ravi sees it read-only, takes it over, adds a shape to it and
// approves. On a second sample Rita raises an issue and sends it back; Anna answers, fixes and
// marks complete; Rita approves without a final set.
import { test, expect } from '@playwright/test';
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
  drawBoxOnVideo,
  goTo,
  issuesTab,
  labels,
  newIssue,
  openEditor,
  replyToIssue,
  sampleAction,
  sampleStatus,
  save,
  team,
  untilReady,
  uploadOne,
  videoPoint,
  wsUrl,
  type Person,
} from './helpers';
import { GREEN_BOX, squareAt, twoObjects } from './media';

const SIZE = { width: 640, height: 360 };
const square = (f: number) => squareAt(f, 12, 25);

interface FinalSummary {
  rule: string;
  built_at: string | null;
  stale: boolean;
  final_shapes: number;
  holder_id: string | null;
  holder_name: string | null;
}

test('two annotators, a role change and three reviewers take a sample to approved @editor', async ({
  browser,
}) => {
  const s = new Steps('08-team-review', 14);
  const t = await team(browser, 'Review Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
    'Ben Annotator': 'Annotator',
    'Cara Annotator': 'Annotator',
    'Rita Reviewer': 'Annotator',
    'Ravi Reviewer': 'Annotator',
  });
  const { mia, anna, ben, cara, rita, ravi } = t.people;
  const ws = await createWorkspace(mia, t.org.slug, 'Laparoscopy', 'video');
  await addLabel(mia, t.org.slug, ws, 'Grasper', 'shape');
  await addLabel(mia, t.org.slug, ws, 'Gallbladder', 'shape');
  await addLabel(mia, t.org.slug, ws, 'Bleeding', 'event');
  const L = Object.fromEntries((await labels(mia, ws)).map((l) => [l.name, l.id]));
  const ds = await createDataset(mia, t.org.slug, ws, 'Case 3');
  await uploadOne(mia, t.org.slug, ws, ds, twoObjects('two-objects', 12, 25));
  await untilReady(mia, ds);
  const s1 = await createSample(mia, t.org.slug, ws, ds, { name: 'Review me' });
  const s2 = await createSample(mia, t.org.slug, ws, ds, {
    name: 'Send me back',
    kind: 'range',
    start: 0,
    end: 99,
  });
  for (const p of [anna, ben, cara])
    await assign(mia, t.org.slug, ws, ds, 'Review me', p, 'annotator');
  for (const p of [rita, ravi]) await assign(mia, t.org.slug, ws, ds, 'Review me', p, 'reviewer');
  await assign(mia, t.org.slug, ws, ds, 'Send me back', anna, 'annotator');
  await assign(mia, t.org.slug, ws, ds, 'Send me back', rita, 'reviewer');
  s.step(
    'a manager made 2 samples: "Review me" with 3 annotators and 2 reviewers, "Send me back" with Anna and Rita',
  );

  // Each annotator draws on frame 0: a box on the square; Anna and Ben also outline the green box.
  const q = square(0);
  const g = GREEN_BOX;
  for (const p of [anna, ben, cara]) {
    await openEditor(p.page, s1);
    await answerStatusPrompt(p.page, 'Start Working');
    await goTo(p.page, 0);
    await drawBoxOnVideo(
      p.page,
      '1',
      { x: q.x, y: q.y },
      { x: q.x + q.width, y: q.y + q.height },
      SIZE,
    );
    if (p !== cara)
      await drawBoxOnVideo(
        p.page,
        '2',
        { x: g.x, y: g.y },
        { x: g.x + g.width, y: g.y + g.height },
        SIZE,
      );
    await save(p.page);
  }
  const mine = async (p: Person) => (await annotations(p, s1)).map((a) => a.created_by_id);
  expect(new Set(await mine(anna))).toEqual(new Set([anna.id]));
  expect(new Set(await mine(ben))).toEqual(new Set([ben.id]));
  expect((await annotations(mia, s1)).length).toBe(5);
  s.step(
    '3 annotators drew at the same time, each seeing only their own work (the manager sees all 5 shapes)',
  );

  // Anna and Ben mark complete; the sample waits for Cara.
  const annaDone = await sampleAction(anna.page, 'Mark Complete');
  s.note(`Anna, after Mark Complete: ${annaDone.slice(0, 160)}`);
  expect(annaDone).toMatch(/Waiting for 2 other annotators|2 other annotators/);
  await sampleAction(ben.page, 'Mark Complete');
  expect(await sampleStatus(mia, s1)).toBe('in_progress');
  await anna.page.goto(`${wsUrl(t.org.slug, ws)}/ds/${ds}`);
  const annaRow = anna.page.getByRole('row').filter({ hasText: 'Review me' });
  await expect(annaRow.getByText('Marked complete')).toBeVisible();
  await mia.page.goto(`${wsUrl(t.org.slug, ws)}/ds/${ds}`);
  await expect(
    mia.page.getByRole('row').filter({ hasText: 'Review me' }).getByText('Waiting for 1 annotator'),
  ).toBeVisible();
  await s.shot(mia.page, 'waiting-for-cara');
  s.step(
    'Anna and Ben marked complete: Anna\'s list says "Marked complete", the manager\'s says "Waiting for 1 annotator"',
  );

  // The manager makes Cara a reviewer instead of an annotator.
  const row = mia.page.getByRole('row').filter({ hasText: 'Review me' });
  await row.getByRole('button', { name: 'Remove Cara Annotator' }).click();
  const ask = mia.page.getByRole('dialog');
  if (await ask.isVisible({ timeout: 1500 }).catch(() => false)) {
    s.note(`removing Cara asked: ${(await ask.innerText()).replace(/\n+/g, ' / ').slice(0, 200)}`);
    await ask
      .getByRole('button', { name: /^(Remove|Yes|Confirm)/ })
      .last()
      .click();
  }
  await assign(mia, t.org.slug, ws, ds, 'Review me', cara, 'reviewer');
  const afterSwap = await sampleStatus(mia, s1);
  const sampleNow = await api<{
    annotator_ids?: string[];
    reviewer_ids?: string[];
    assignments?: unknown;
  }>(mia, 'GET', `/api/samples/${s1}`);
  s.note(
    `after the swap: status ${afterSwap}; ${
      JSON.stringify(sampleNow)
        .match(/"(annotator|reviewer)_ids":\[[^\]]*\]/g)
        ?.join(' ') ?? ''
    }`,
  );
  expect(afterSwap).toBe('completed');
  s.step(
    `the manager moved Cara from annotator to reviewer: the sample, with both remaining annotators done, is ${afterSwap}`,
  );

  // Rita starts the review and builds the final set (majority of 2: both must agree).
  const R = rita.page;
  await openEditor(R, s1);
  const asked = await answerStatusPrompt(R, 'Start Review');
  s.note(`Rita was asked: ${asked?.slice(0, 120)}`);
  expect(await sampleStatus(rita, s1)).toBe('review');
  await R.getByRole('button', { name: 'Final', exact: true }).click();
  await R.getByRole('button', { name: 'Build the final set' }).click();
  await expect(R.getByText(/^In the final set:/).first()).toBeVisible({ timeout: 5 * 60_000 });
  const built = await R.getByText(/^In the final set:/)
    .first()
    .innerText();
  let fin = await api<FinalSummary>(rita, 'GET', `/api/samples/${s1}/final`);
  expect([fin.final_shapes, fin.holder_id, fin.stale]).toEqual([2, rita.id, false]);
  await s.shot(R, 'rita-final-set');
  s.step(
    `Rita started the review and built the final set: "${built.replace(/\n+/g, ' ')}" (Grasper and Gallbladder, drawn by both annotators)`,
  );

  // Cara's own box, drawn while she annotated, does not count: she now reviews.
  const finalRows = (await annotations(rita, s1)).filter((a) => a.is_final);
  expect(finalRows.map((a) => a.label_id).sort()).toEqual([L.Gallbladder, L.Grasper].sort());
  s.step("the final set has one Grasper and one Gallbladder; Cara's earlier box is not counted");

  // Ravi, the second reviewer: read-only until he takes it over.
  const V = ravi.page;
  await openEditor(V, s1);
  await answerStatusPrompt(V);
  await V.getByRole('button', { name: 'Final', exact: true }).click();
  await expect(
    V.getByText('Rita Reviewer has the final set, so it is read-only for you.', { exact: false }),
  ).toBeVisible();
  await V.getByRole('button', { name: 'Take it over' }).click();
  await expect(V.getByText(/You can edit these shapes on the canvas/)).toBeVisible();
  fin = await api<FinalSummary>(ravi, 'GET', `/api/samples/${s1}/final`);
  expect(fin.holder_id).toBe(ravi.id);
  await R.reload();
  await openEditor(R, s1);
  await answerStatusPrompt(R);
  await R.getByRole('button', { name: 'Final', exact: true }).click();
  await expect(
    R.getByText('Ravi Reviewer has the final set, so it is read-only for you.', { exact: false }),
  ).toBeVisible();
  s.step(
    'Ravi saw "Rita Reviewer has the final set", took it over; Rita\'s Final tab now says Ravi has it',
  );

  // Ravi adds a Grasper box on frame 10 to the final set.
  const q10 = square(10);
  await goTo(V, 10);
  await drawBoxOnVideo(
    V,
    '1',
    { x: q10.x, y: q10.y },
    { x: q10.x + q10.width, y: q10.y + q10.height },
    SIZE,
  );
  await save(V);
  const added = (await annotations(ravi, s1)).filter((a) => a.is_final && a.frame_number === 10);
  expect(added).toHaveLength(1);
  s.step('Ravi drew a Grasper box on frame 10: it went into the final set');

  // Rita may not change the final set now; her drawing goes to her own layer.
  await goTo(R, 20);
  await R.getByRole('button', { name: 'Shapes', exact: true })
    .click()
    .catch(() => {});
  const before = (await annotations(rita, s1)).filter((a) => a.is_final).length;
  await drawBoxOnVideo(R, '1', { x: 10, y: 10 }, { x: 60, y: 60 }, SIZE);
  await save(R).catch(() => {});
  const ritaRows = await annotations(rita, s1);
  expect(ritaRows.filter((a) => a.is_final).length).toBe(before);
  s.step(
    `Rita, no longer holding it, cannot add to the final set (${ritaRows.filter((a) => a.created_by_id === rita.id && !a.is_final).length} shape in her own layer)`,
  );

  // Ravi approves.
  const approved = await sampleAction(V, 'Approve');
  s.note(`Ravi, Approve: ${approved.slice(0, 160)}`);
  await expect.poll(() => sampleStatus(mia, s1)).toBe('approved');
  await anna.page.goto(`${wsUrl(t.org.slug, ws)}/ds/${ds}`);
  await expect(
    anna.page
      .getByRole('row')
      .filter({ hasText: 'Review me' })
      .getByText(/Approved/),
  ).toBeVisible();
  s.step("Ravi approved: the sample is approved, and Anna's list says so");

  // Approved work is read-only for the annotators.
  await openEditor(anna.page, s1);
  await answerStatusPrompt(anna.page);
  const n0 = (await annotations(anna, s1)).length;
  await goTo(anna.page, 30);
  await drawBoxOnVideo(anna.page, '1', { x: 10, y: 10 }, { x: 60, y: 60 }, SIZE);
  await anna.page.waitForTimeout(800);
  expect(await anna.page.getByText('Unsaved').count()).toBe(0);
  expect((await annotations(anna, s1)).length).toBe(n0);
  s.step('Anna cannot change the approved sample');

  // The second sample: Anna works, marks complete; Rita raises an issue and sends it back.
  const A = anna.page;
  await openEditor(A, s2);
  await answerStatusPrompt(A, 'Start Working');
  await goTo(A, 0);
  await drawBoxOnVideo(
    A,
    '1',
    { x: q.x + 30, y: q.y + 30 },
    { x: q.x + q.width + 30, y: q.y + q.height + 30 },
    SIZE,
  );
  await save(A);
  await sampleAction(A, 'Mark Complete');
  expect(await sampleStatus(anna, s2)).toBe('completed');
  await openEditor(R, s2);
  await answerStatusPrompt(R, 'Start Review');
  await newIssue(R, 'The box is off the grasper');
  const back = await sampleAction(R, 'Request Changes');
  s.note(`Rita, Request Changes: ${back.slice(0, 160)}`);
  await expect.poll(() => sampleStatus(rita, s2)).toBe('in_progress');
  s.step(
    'on "Send me back" Rita raised an issue and requested changes: the sample is back in progress',
  );

  // Anna is told, answers the issue, fixes the box and marks complete; Rita approves.
  const sent = await api<{ sent_back?: { by_name: string } | null }>(
    anna,
    'GET',
    `/api/samples/${s2}`,
  );
  expect(sent.sent_back?.by_name).toBe('Rita Reviewer');
  await openEditor(A, s2);
  await answerStatusPrompt(A, 'Start Working');
  await issuesTab(A);
  await expect(A.getByText('The box is off the grasper')).toBeVisible();
  await replyToIssue(A, 'The box is off the grasper', 'Moved it onto the grasper');
  await goTo(A, 0);
  await A.keyboard.press('Escape');
  const off = await videoPoint(A, q.x + q.width / 2 + 30, q.y + q.height / 2 + 30, SIZE);
  await A.mouse.click(off.x, off.y);
  await A.keyboard.press('r');
  await drawBoxOnVideo(A, '1', { x: q.x, y: q.y }, { x: q.x + q.width, y: q.y + q.height }, SIZE);
  await save(A);
  await sampleAction(A, 'Mark Complete');
  await openEditor(R, s2);
  await answerStatusPrompt(R, 'Start Review');
  await issuesTab(R);
  await expect(R.getByText('Moved it onto the grasper'))
    .toBeVisible()
    .catch(async () => {
      await R.getByText('The box is off the grasper', { exact: true }).click();
      await expect(R.getByText('Moved it onto the grasper')).toBeVisible();
    });
  const ok = await sampleAction(R, 'Approve');
  s.note(`Rita, Approve with an open issue: ${ok.slice(0, 200)}`);
  await expect.poll(() => sampleStatus(rita, s2)).toBe('approved');
  s.step(
    'Anna was told it came back from Rita, answered the issue, redrew the box and marked complete; Rita approved without a final set',
  );

  expect([await sampleStatus(mia, s1), await sampleStatus(mia, s2)]).toEqual([
    'approved',
    'approved',
  ]);
  s.step('both samples approved');

  await closeAll(t);
});
