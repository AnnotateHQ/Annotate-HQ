import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import CurrentState from './CurrentState';
import type { Dataset, OrganizationMember, Sample } from '@/types';
import type { TimeLog, WorkRow } from '@/api/samples';

const NOW = new Date('2026-03-20T12:00:00Z').getTime();
const daysAgo = (n: number) => new Date(NOW - n * 86400000).toISOString();

function sample(over: Partial<Sample>): Sample {
  return {
    id: 's0',
    dataset_id: 'd1',
    name: 'Sample',
    status: 'pending',
    assigned_to_id: null,
    reviewer_id: null,
    time_spent_seconds: 0,
    created_at: daysAgo(30),
    issue_count: 0,
    assignments: [],
    sent_back: null,
    ...over,
  } as Sample;
}

const members: OrganizationMember[] = [
  { id: 'm1', user_id: 'u1', role: 'annotator', full_name: 'Alice Annotator', email: null },
  { id: 'm2', user_id: 'u2', role: 'manager', full_name: 'Bob Reviewer', email: null },
  { id: 'm3', user_id: 'u3', role: 'annotator', full_name: 'Cleo Late', email: null },
  { id: 'm4', user_id: 'u4', role: 'annotator', full_name: 'Dan Free', email: null },
];

const datasetMap = new Map(
  [
    { id: 'd1', workspace_id: 'w1', name: 'DS One' },
    { id: 'd2', workspace_id: 'w2', name: 'DS Two', media_kind: 'ct' },
  ].map((d) => [d.id, d as Dataset]),
);
const workspaceNames = new Map([
  ['w1', 'Main WS'],
  ['w2', 'Other WS'],
]);

const samples = [
  sample({
    id: 's1',
    name: 'Both',
    status: 'in_progress',
    assignments: [
      { user_id: 'u1', role: 'annotator', completed_at: daysAgo(3) },
      { user_id: 'u3', role: 'annotator', completed_at: null },
      { user_id: 'u2', role: 'reviewer', completed_at: null },
    ] as Sample['assignments'],
  }),
  sample({
    id: 's2',
    name: 'Ready',
    status: 'completed',
    assignments: [
      { user_id: 'u1', role: 'annotator', completed_at: daysAgo(4) },
      { user_id: 'u2', role: 'reviewer', completed_at: null },
    ] as Sample['assignments'],
  }),
  sample({ id: 's3', name: 'Alone', dataset_id: 'd2' }),
  sample({
    id: 's4',
    name: 'Approved',
    dataset_id: 'd2',
    status: 'approved',
    assigned_to_id: 'u1',
  }),
  sample({
    id: 's5',
    name: 'Back',
    dataset_id: 'd2',
    status: 'in_progress',
    issue_count: 2,
    assignments: [
      { user_id: 'u3', role: 'annotator', completed_at: null },
    ] as Sample['assignments'],
    sent_back: { at: daysAgo(1), by_name: 'Bob Reviewer' },
  }),
];

const timeLogs: TimeLog[] = [
  { sample_id: 's1', user_id: 'u1', seconds: 600, last_frame: 120, last_at: daysAgo(2) },
  { sample_id: 's5', user_id: 'u3', seconds: 300, last_frame: 8, last_at: daysAgo(1) },
];
const work: WorkRow[] = [
  { sample_id: 's1', user_id: 'u1', annotations: 4, last_at: daysAgo(2) },
  { sample_id: 's5', user_id: 'u3', annotations: 2, last_at: daysAgo(1) },
];
const statusSince = {
  s1: daysAgo(10),
  s2: daysAgo(4),
  s3: daysAgo(2),
  s4: daysAgo(1),
  s5: daysAgo(1),
};

function show(viewer?: { id: string; seesTeam: boolean }) {
  // The server gives a viewer who does not see the team's figures only their
  // own rows.
  const mine = <T extends { user_id: string }>(rows: T[]) =>
    viewer && !viewer.seesTeam ? rows.filter((r) => r.user_id === viewer.id) : rows;
  render(
    <MemoryRouter>
      <CurrentState
        samples={samples}
        datasetMap={datasetMap}
        workspaceNames={workspaceNames}
        members={members}
        timeLogs={mine(timeLogs)}
        work={mine(work)}
        statusSince={statusSince}
        now={NOW}
        viewer={viewer}
      />
    </MemoryRouter>,
  );
}

const table = () => screen.getByTestId('sample-table');
const rowNames = () =>
  within(table())
    .getAllByRole('row')
    .slice(1)
    .map((r) => within(r).getAllByRole('link')[0]!.textContent);

describe('CurrentState', () => {
  it('counts the samples at each status, with a line on each', () => {
    show();
    const counts = within(screen.getByTestId('status-counts')).getAllByRole('button');
    expect(counts.map((t) => t.textContent)).toEqual([
      'Pending11 with no annotator',
      'In Progress21 sent back',
      'Completed1oldest 4 days',
      'In Review0',
      'Approved120% of all',
    ]);
  });

  it('lists only the samples of a status when its count is clicked, and all again on a second click', () => {
    show();
    const completed = within(screen.getByTestId('status-counts')).getByRole('button', {
      name: /Completed/,
    });
    fireEvent.click(completed);
    expect(completed).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('completed');
    expect(rowNames()).toEqual(['Ready']);
    expect(within(table()).getByText('1 of 5')).toBeVisible();
    fireEvent.click(completed);
    // The order of the work: sent back first among those in progress.
    expect(rowNames()).toEqual(['Alone', 'Back', 'Both', 'Ready', 'Approved']);
  });

  // Work the viewer is not shown is not called missing: an annotator sees only
  // their own, and a manager annotating a sample blind does not see the other
  // annotators' work on it.
  it('does not say someone has no work when their work is not shown', () => {
    const row = () =>
      within(within(table()).getByRole('row', { name: /^Both/ })).getAllByRole('cell')[2]!;
    show({ id: 'u3', seesTeam: false });
    expect(row()).toHaveTextContent(/^Alice AnnotatorCleo Lateno work yet$/);
    // The hover says she marked her part complete, and nothing about her work.
    expect(within(row()).getByText('Alice Annotator').closest('li')!.title).toMatch(
      /^Marked complete [^\n]*$/,
    );
    document.body.innerHTML = '';
    show({ id: 'u1', seesTeam: true });
    expect(row()).toHaveTextContent(/^Alice Annotator10m · 4 annotationsCleo Late$/);
    expect(screen.getByTestId('needs-attention')).not.toHaveTextContent('Cleo Late, 10 days');
  });

  it("shows what needs attention in the Samples' Status section, under the counts", () => {
    show();
    const status = screen.getByText("Samples' Status").closest('.page-section')!;
    expect(status).toContainElement(screen.getByTestId('status-counts'));
    expect(status).toContainElement(screen.getByTestId('needs-attention'));
    expect(screen.getByRole('heading', { name: /^Needs attention/ })).toBeVisible();
  });

  it('groups what needs attention by kind, each sample with whom it waits for', () => {
    show();
    const list = screen.getByTestId('needs-attention');
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.getAttribute('data-testid')),
    ).toEqual([
      'attention-no-annotator',
      'attention-sent-back',
      'attention-review-waits',
      'attention-no-work',
    ]);
    expect(within(list).getByTestId('attention-no-annotator')).toHaveTextContent(
      'No annotator assigned1Alone',
    );
    expect(within(list).getByTestId('attention-sent-back')).toHaveTextContent(
      'Sent back for changes1Back (waiting for Cleo Late)',
    );
    expect(within(list).getByTestId('attention-review-waits')).toHaveTextContent(
      'Waiting 3 days or more for review1Ready (Bob Reviewer, 4 days)',
    );
    expect(within(list).getByTestId('attention-no-work')).toHaveTextContent(
      'No work yet after 7 days1Both (Cleo Late, 10 days)',
    );
    expect(within(list).getByRole('link', { name: 'Ready' })).toHaveAttribute('href', '/editor/s2');
  });

  it('gives each person their open work, parts marked complete, time and last work', () => {
    show();
    const people = screen.getByTestId('people');
    // The most open work first.
    expect(
      within(people)
        .getAllByRole('row')
        .slice(1)
        .map((r) => r.getAttribute('data-testid')),
    ).toEqual(['person-u3', 'person-u2', 'person-u1']);
    const cells = (id: string) =>
      within(within(people).getByTestId(id))
        .getAllByRole('cell')
        .map((c) => c.textContent);
    expect(cells('person-u3')).toEqual([
      'CLCleo LateAnnotator',
      '2',
      '–',
      '0 of 2',
      '5m',
      'yesterday',
      'Their samples',
    ]);
    expect(cells('person-u2')).toEqual([
      'BRBob ReviewerManager',
      '–',
      '1',
      '–',
      '–',
      '–',
      'Their samples',
    ]);
    expect(cells('person-u1')).toEqual([
      'AAAlice AnnotatorAnnotator',
      '–',
      '–',
      '2 of 3',
      '10m',
      '2 days ago',
      'Their samples',
    ]);
    expect(people).toHaveTextContent('On no sample here: Dan Free');
    const bob = within(people).getByTestId('person-u2');
    fireEvent.click(within(bob).getByRole('button', { name: 'Their samples' }));
    expect(screen.getByRole('combobox', { name: 'Person' })).toHaveValue('u2');
    expect(rowNames()).toEqual(['Both', 'Ready']);
    expect(within(bob).getByRole('button', { name: 'All samples' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('shows each sample with its status, its people, their work and who it waits for', () => {
    show();
    const cells = (name: string) =>
      within(within(table()).getByRole('row', { name: new RegExp(`^${name}`) })).getAllByRole(
        'cell',
      );
    const both = cells('Both');
    expect(both[0]).toHaveTextContent('BothMain WS / DS One');
    expect(both[1]).toHaveTextContent('In Progress1 of 2 marked complete');
    expect(both[2]).toHaveTextContent('Alice Annotator10m · 4 annotationsCleo Lateno work yet');
    expect(within(both[2]!).getByRole('img', { name: 'marked their part complete' })).toBeVisible();
    expect(within(both[2]!).getByRole('img', { name: 'not marked complete' })).toBeVisible();
    expect(within(both[2]!).getByText('Alice Annotator').closest('li')).toHaveAttribute(
      'title',
      expect.stringMatching(/^Marked complete .*\nLast work .*, on frame 120$/),
    );
    // A reviewer has no work to do before the annotation is complete.
    expect(both[3]).toHaveTextContent(/^Bob Reviewer$/);
    expect(both[4]).toHaveTextContent('Cleo Late');
    expect(both[5]).toHaveTextContent('10 days ago');
    expect(both[6]).toHaveTextContent('2 days ago');
    expect(cells('Alone')[4]).toHaveTextContent('No annotator');
    const back = cells('Back');
    expect(back[1]).toHaveTextContent('In ProgressSent back2 open issues');
    expect(within(back[1]!).getByText('Sent back')).toHaveAttribute(
      'title',
      expect.stringMatching(/^Sent back by Bob Reviewer /),
    );
    // A scan's slices count from 1.
    expect(within(back[2]!).getByText('Cleo Late').closest('li')).toHaveAttribute(
      'title',
      expect.stringMatching(/, on slice 9$/),
    );
    expect(cells('Approved')[4]).toHaveTextContent('–');
  });

  it('finds samples by name, status, dataset and person, and clears the filters', () => {
    show();
    fireEvent.change(screen.getByPlaceholderText('Find a sample'), { target: { value: 'rea' } });
    expect(rowNames()).toEqual(['Ready']);
    fireEvent.change(screen.getByPlaceholderText('Find a sample'), { target: { value: '' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), {
      target: { value: 'sent_back' },
    });
    expect(rowNames()).toEqual(['Back']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: '' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Dataset' }), {
      target: { value: 'd2' },
    });
    expect(rowNames()).toEqual(['Alone', 'Back', 'Approved']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Person' }), {
      target: { value: 'u1' },
    });
    expect(rowNames()).toEqual(['Approved']);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(rowNames()).toHaveLength(5);
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });
});
