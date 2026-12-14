import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import SamplesTable from './SamplesTable';
import { useAuthStore } from '@/stores/authStore';
import type { Sample } from '@/types';

function makeSample(over: Partial<Sample> = {}): Sample {
  return {
    id: 's1',
    name: 'Sample One',
    status: 'pending',
    start_frame: 0,
    end_frame: 100,
    time_spent_seconds: 120,
    annotation_counts: {},
    issue_count: 0,
    assigned_to_id: null,
    reviewer_id: null,
    assignments: [],
    created_at: '2026-10-01T10:00:00Z',
    ...over,
  } as unknown as Sample;
}

/** The sample names in the order the rows show them. */
const rowNames = () =>
  screen
    .getAllByRole('row')
    .slice(1)
    .map((r) => within(r).getAllByRole('button')[0]!.textContent);

function renderTable(over: Record<string, unknown> = {}) {
  const props = {
    samples: [makeSample()],
    members: [],
    canManageAssignments: true,
    isLoading: false,
    videoStatus: 'ready',
    statusPending: false,
    onNewSample: vi.fn(),
    onOpen: vi.fn(),
    onAssign: vi.fn(),
    onStatus: vi.fn(),
    onDelete: vi.fn(),
    rename: {
      id: null,
      name: '',
      onStart: vi.fn(),
      onChange: vi.fn(),
      onCancel: vi.fn(),
      onSubmit: vi.fn(),
    },
    ...over,
  };
  render(<SamplesTable {...(props as Parameters<typeof SamplesTable>[0])} />);
  return props;
}

describe('SamplesTable', () => {
  beforeEach(() => useAuthStore.setState({ user: { id: 'me' } as never }));

  // A sample of clips reads like the others: how many clips, the frame rate,
  // the time logged and the annotations, with the frames in its hover text.
  it('gives a sample of clips its count, frame rate, time and annotations', () => {
    renderTable({
      fps: 25,
      samples: [
        makeSample({
          sample_type: 'clips',
          keyframes: {
            clips: [
              [0, 99],
              [200, 249],
            ],
            event: 'Bleeding',
          },
          time_spent_seconds: 125,
          annotation_counts: { polygon: 3, tag: 2 },
        }),
      ],
    });
    const count = screen.getByText('2 clips');
    expect(count).toHaveAttribute('title', 'Bleeding: 2 clips, 150 frames');
    const line = count.parentElement!.textContent;
    expect(line).toBe('2 clips·25 fps·2m 5s logged·5 ann.');
    expect(line).not.toContain('frames');
  });

  // Clips of a 1 fps sample: how many clips, then the rate it keeps.
  it('gives a sample of clips at a reduced rate its count and its rate', () => {
    renderTable({
      fps: 30,
      samples: [
        makeSample({
          sample_type: 'reduced_fps',
          start_frame: 60,
          end_frame: 299,
          keyframes: {
            mode: 'stride',
            fps: 1,
            stride: 30,
            frames: [60, 90, 270],
            clips: [
              [60, 119],
              [270, 299],
            ],
            event: 'Bleeding',
          },
        }),
      ],
    });
    const count = screen.getByText('2 clips');
    expect(count).toHaveAttribute('title', 'Bleeding: 2 clips, 90 frames');
    expect(count.parentElement!.textContent).toMatch(/^2 clips·1 fps·/);
  });

  it('says which status filter is chosen, not by colour alone', () => {
    renderTable();
    const all = screen.getByRole('button', { name: 'All' });
    const review = screen.getByRole('button', { name: 'In Review' });
    expect(all).toHaveAttribute('aria-pressed', 'true');
    expect(review).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(review);
    expect(review).toHaveAttribute('aria-pressed', 'true');
    expect(all).toHaveAttribute('aria-pressed', 'false');
  });

  it('renders a row per sample', () => {
    renderTable();
    expect(screen.getByText('Sample One')).toBeInTheDocument();
  });

  it('shows the empty state when there are no samples', () => {
    renderTable({ samples: [] });
    expect(screen.getByText('No samples yet')).toBeInTheDocument();
  });

  // Someone who cannot create samples is told that none are assigned to them, not to create
  // one.
  it('tells someone who cannot create samples that none are assigned to them', () => {
    renderTable({ samples: [], canManageAssignments: false });
    expect(screen.getByText('No samples are assigned to you in this dataset.')).toBeInTheDocument();
    expect(screen.queryByText(/Create a sample/)).not.toBeInTheDocument();
  });

  it('limits a rename to the length the server accepts', () => {
    renderTable({
      rename: {
        id: 's1',
        name: 'Sample One',
        onStart: vi.fn(),
        onChange: vi.fn(),
        onCancel: vi.fn(),
        onSubmit: vi.fn(),
      },
    });
    expect(screen.getByLabelText('Sample name')).toHaveAttribute('maxLength', '300');
  });

  it('keeps the rename open on an Escape that cancels an input method word', () => {
    const onCancel = vi.fn();
    renderTable({
      rename: {
        id: 's1',
        name: 'Sample One',
        onStart: vi.fn(),
        onChange: vi.fn(),
        onCancel,
        onSubmit: vi.fn(),
      },
    });
    const box = screen.getByLabelText('Sample name');
    fireEvent.keyDown(box, { key: 'Escape', isComposing: true });
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('calls onOpen when Annotate is clicked', () => {
    const props = renderTable();
    fireEvent.click(screen.getByText('Annotate'));
    expect(props.onOpen).toHaveBeenCalledWith('s1');
  });

  it('calls onStatus with the next status from the workflow button', () => {
    const props = renderTable();
    // pending → "Start Working" → in_progress
    fireEvent.click(screen.getByText('Start Working'));
    expect(props.onStatus).toHaveBeenCalledWith('s1', 'in_progress');
  });

  it('calls onDelete when the delete button is clicked', () => {
    const props = renderTable();
    fireEvent.click(screen.getByTitle('Delete sample'));
    expect(props.onDelete).toHaveBeenCalledWith('s1');
  });

  it('filters samples by the search box', () => {
    renderTable({ samples: [makeSample(), makeSample({ id: 's2', name: 'Other' })] });
    fireEvent.change(screen.getByPlaceholderText(/search samples/i), {
      target: { value: 'Other' },
    });
    expect(screen.queryByText('Sample One')).not.toBeInTheDocument();
    expect(screen.getByText('Other')).toBeInTheDocument();
  });

  it('says how many annotators are not done, and disables Mark Complete until all are', () => {
    const props = renderTable({
      samples: [
        makeSample({
          status: 'in_progress',
          assignments: [
            { user_id: 'a', role: 'annotator', completed_at: '2026-10-10T10:00:00Z' },
            { user_id: 'b', role: 'annotator', completed_at: null },
          ],
        }),
      ],
    });
    expect(screen.getByText('Waiting for 1 annotator')).toBeInTheDocument();
    const complete = screen.getByText('Mark Complete');
    expect(complete).toBeDisabled();
    expect(complete).toHaveAttribute('title', expect.stringMatching(/Waiting for 1 annotator/));
    fireEvent.click(complete);
    expect(props.onStatus).not.toHaveBeenCalled();
  });

  it('shows an annotator who marked their part complete that it counts, then who is left', () => {
    renderTable({
      samples: [
        makeSample({
          status: 'in_progress',
          assignments: [
            { user_id: 'me', role: 'annotator', completed_at: '2026-10-10T10:00:00Z' },
            { user_id: 'b', role: 'annotator', completed_at: null },
          ],
        }),
      ],
    });
    expect(screen.getByText('Marked complete')).toBeInTheDocument();
    expect(screen.queryByText('In Progress', { selector: 'span' })).not.toBeInTheDocument();
    expect(screen.getByText('Waiting for 1 annotator')).toBeInTheDocument();
    expect(screen.getByText('Not finished')).toBeInTheDocument();
  });

  it('shows the sample as in progress to an annotator who has not marked their part', () => {
    renderTable({
      samples: [
        makeSample({
          status: 'in_progress',
          assignments: [
            { user_id: 'me', role: 'annotator', completed_at: null },
            { user_id: 'b', role: 'annotator', completed_at: '2026-10-10T10:00:00Z' },
          ],
        }),
      ],
    });
    expect(screen.queryByText('Marked complete')).not.toBeInTheDocument();
    expect(screen.getByText('Waiting for 1 annotator')).toBeInTheDocument();
  });

  // The server refuses annotator changes on a sample under review.
  it('offers a manager no annotator change on a sample in review, but keeps reviewers changeable', () => {
    renderTable({
      members: [
        { id: 'm1', user_id: 'u1', role: 'annotator', full_name: 'Ann', email: null },
        { id: 'm2', user_id: 'u2', role: 'annotator', full_name: 'Rev', email: null },
      ],
      samples: [
        makeSample({ status: 'review', assignments: [{ user_id: 'u1', role: 'annotator' }] }),
      ],
    });
    expect(screen.queryByLabelText('Add annotator')).not.toBeInTheDocument();
    expect(
      screen.getByText('Annotators cannot be changed while the sample is under review.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Add reviewer')).toBeEnabled();
  });

  it('hands the edited role alone to onAssign', () => {
    const props = renderTable({
      members: [
        { id: 'm1', user_id: 'u1', role: 'annotator', full_name: 'Ann', email: null },
        { id: 'm2', user_id: 'u2', role: 'annotator', full_name: 'Rev', email: null },
      ],
      samples: [makeSample({ assignments: [{ user_id: 'u1', role: 'annotator' }] })],
    });
    fireEvent.change(screen.getByLabelText('Add reviewer'), { target: { value: 'u2' } });
    expect(props.onAssign).toHaveBeenCalledWith('s1', 'reviewer', ['u2'], []);
  });
});

describe('what each person is offered on a row', () => {
  beforeEach(() => useAuthStore.setState({ user: { id: 'me' } as never }));

  const mine = (role: 'annotator' | 'reviewer', over: Partial<Sample> = {}) =>
    makeSample({ assignments: [{ user_id: 'me', role, completed_at: null }], ...over });

  it("gives an annotator their own Mark Complete, and no reviewer's moves or Delete", () => {
    renderTable({
      canManageAssignments: false,
      samples: [mine('annotator', { status: 'in_progress' })],
    });
    expect(screen.getByText('Mark Complete')).toBeEnabled();
    expect(screen.queryByTitle('Delete sample')).not.toBeInTheDocument();
  });

  // Sending a shared sample back to Pending clears every annotator's Mark Complete, so only a
  // manager may do it.
  it('does not offer an annotator Back to Pending', () => {
    renderTable({
      canManageAssignments: false,
      samples: [mine('annotator', { status: 'in_progress' })],
    });
    expect(screen.queryByText('Back to Pending')).not.toBeInTheDocument();
  });

  it('gives an annotator who marked their part Not finished instead', () => {
    const props = renderTable({
      canManageAssignments: false,
      samples: [
        makeSample({
          status: 'in_progress',
          assignments: [
            { user_id: 'me', role: 'annotator', completed_at: '2026-10-10T10:00:00Z' },
            { user_id: 'b', role: 'annotator', completed_at: null },
          ],
        }),
      ],
    });
    expect(screen.queryByText('Mark Complete')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Not finished'));
    expect(props.onStatus).toHaveBeenCalledWith('s1', 'in_progress');
  });

  it('gives an annotator Not finished, not Start Review, on a completed sample', () => {
    renderTable({
      canManageAssignments: false,
      samples: [
        makeSample({
          status: 'completed',
          assignments: [{ user_id: 'me', role: 'annotator', completed_at: '2026-10-10T10:00:00Z' }],
        }),
      ],
    });
    expect(screen.getByText('Not finished')).toBeInTheDocument();
    expect(screen.queryByText('Start Review')).not.toBeInTheDocument();
    expect(screen.queryByText('Re-open for Editing')).not.toBeInTheDocument();
  });

  it("gives a reviewer the review's moves only", () => {
    renderTable({ canManageAssignments: false, samples: [mine('reviewer', { status: 'review' })] });
    expect(screen.getByText('Approve')).toBeInTheDocument();
    expect(screen.getByText('Request Changes')).toBeInTheDocument();
    expect(screen.queryByTitle('Delete sample')).not.toBeInTheDocument();
  });

  it("offers a reviewer nothing on an annotator's in-progress sample", () => {
    renderTable({
      canManageAssignments: false,
      samples: [mine('reviewer', { status: 'in_progress' })],
    });
    expect(screen.queryByText('Mark Complete')).not.toBeInTheDocument();
    expect(screen.queryByText('Back to Pending')).not.toBeInTheDocument();
  });

  it('gives a manager who annotates the sample the annotator moves', () => {
    renderTable({
      canManageAssignments: true,
      samples: [mine('annotator', { status: 'completed' })],
    });
    expect(screen.queryByText('Start Review')).not.toBeInTheDocument();
    expect(screen.getByTitle('Delete sample')).toBeInTheDocument();
  });

  // Only managers may rename a sample, so nobody else sees the pencil.
  it('shows the Rename pencil to managers only', () => {
    renderTable({ canManageAssignments: false, samples: [mine('annotator')] });
    expect(screen.queryByRole('button', { name: 'Rename' })).not.toBeInTheDocument();
  });

  it('shows the Rename pencil to a manager', () => {
    renderTable({ canManageAssignments: true });
    expect(screen.getByRole('button', { name: 'Rename' })).toBeInTheDocument();
  });
});

describe('a sample sent back for changes', () => {
  beforeEach(() => useAuthStore.setState({ user: { id: 'me' } as never }));

  const sentBack = { at: '2026-10-10T14:05:00Z', by_name: 'Rita' };

  it("is marked on its annotator's row, saying who sent it back", () => {
    renderTable({
      canManageAssignments: false,
      samples: [
        makeSample({
          status: 'in_progress',
          sent_back: sentBack,
          assignments: [{ user_id: 'me', role: 'annotator', completed_at: null }],
        }),
      ],
    });
    expect(screen.getByText('Sent back')).toHaveAttribute(
      'title',
      expect.stringMatching(/^Sent back for changes by Rita on /),
    );
  });

  it('is not marked once they marked their part complete again, nor for others', () => {
    renderTable({
      samples: [
        makeSample({
          status: 'in_progress',
          sent_back: sentBack,
          assignments: [{ user_id: 'me', role: 'annotator', completed_at: '2026-10-10T15:00:00Z' }],
        }),
        makeSample({ id: 's2', name: 'Theirs', status: 'in_progress', sent_back: sentBack }),
      ],
    });
    expect(screen.queryByText('Sent back')).not.toBeInTheDocument();
  });

  it('is not marked by a server that does not send the field', () => {
    renderTable({
      samples: [
        makeSample({
          status: 'in_progress',
          assignments: [{ user_id: 'me', role: 'annotator', completed_at: null }],
        }),
      ],
    });
    expect(screen.queryByText('Sent back')).not.toBeInTheDocument();
  });
});

describe('sorting and pages', () => {
  beforeEach(() => useAuthStore.setState({ user: { id: 'me' } as never }));

  const three = [
    makeSample({
      id: 'a',
      name: 'Sample 10',
      status: 'review',
      created_at: '2026-10-03T00:00:00Z',
    }),
    makeSample({
      id: 'b',
      name: 'Sample 2',
      status: 'pending',
      created_at: '2026-10-01T00:00:00Z',
    }),
    makeSample({ id: 'c', name: 'alpha', status: 'approved', created_at: '2026-10-02T00:00:00Z' }),
  ];

  it('lists the newest first, and says so', () => {
    renderTable({ samples: three });
    expect(rowNames()).toEqual(['Sample 10', 'alpha', 'Sample 2']);
    expect(screen.getByRole('columnheader', { name: /Created/ })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
  });

  it('sorts by name (numbers in order), then the other way on a second press', () => {
    renderTable({ samples: three });
    const header = screen.getByRole('columnheader', { name: /^Sample/ });
    fireEvent.click(within(header).getByRole('button'));
    expect(rowNames()).toEqual(['alpha', 'Sample 2', 'Sample 10']);
    expect(header).toHaveAttribute('aria-sort', 'ascending');
    fireEvent.click(within(header).getByRole('button'));
    expect(rowNames()).toEqual(['Sample 10', 'Sample 2', 'alpha']);
    expect(header).toHaveAttribute('aria-sort', 'descending');
  });

  it('sorts by status in pipeline order', () => {
    renderTable({ samples: three });
    const header = screen.getByRole('columnheader', { name: /^Status/ });
    fireEvent.click(within(header).getByRole('button'));
    expect(rowNames()).toEqual(['Sample 2', 'Sample 10', 'alpha']);
  });

  // 100 rows contain about 560 buttons, and a role query over the whole page checks each one.
  // That takes over half a second per query, which goes past the 5 s test timeout when the
  // whole suite runs at once. So the tests below look for the page buttons inside the page
  // control, and for a filter by its text.
  const many = Array.from({ length: 250 }, (_, i) =>
    makeSample({
      id: `s${i}`,
      name: `Clip ${String(i).padStart(3, '0')}`,
      status: i % 2 ? 'pending' : 'in_progress',
      created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    }),
  );

  it('shows 100 rows at a time, with a page control', () => {
    renderTable({ samples: many });
    const pages = screen.getByRole('navigation', { name: 'Sample pages' });
    const next = () => within(pages).getByRole('button', { name: 'Next' });
    expect(screen.getAllByRole('row')).toHaveLength(101);
    expect(screen.getByText('1 to 100 of 250 samples')).toBeInTheDocument();
    fireEvent.click(next());
    expect(screen.getByText('101 to 200 of 250 samples')).toBeInTheDocument();
    fireEvent.click(next());
    expect(screen.getAllByRole('row')).toHaveLength(51);
    expect(next()).toBeDisabled();
  });

  it('filters and searches all samples, not just the page shown', () => {
    renderTable({ samples: many });
    fireEvent.change(screen.getByPlaceholderText(/search samples/i), {
      target: { value: 'Clip 249' },
    });
    expect(rowNames()).toEqual(['Clip 249']);
    expect(screen.queryByRole('navigation', { name: 'Sample pages' })).not.toBeInTheDocument();
  });

  // The 125 pending samples still make two pages. Without the reset, the table would stay on
  // page 2 and show "101 to 125".
  it('goes back to the first page when the filter changes', () => {
    renderTable({ samples: many });
    const pages = screen.getByRole('navigation', { name: 'Sample pages' });
    fireEvent.click(within(pages).getByRole('button', { name: 'Next' }));
    expect(within(pages).getByText('101 to 200 of 250 samples')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Pending', { selector: 'button' }));
    expect(screen.getByText('1 to 100 of 125 samples')).toBeInTheDocument();
  });
});
