import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AssignmentsPage from './AssignmentsPage';
import { useAuthStore } from '@/stores/authStore';
import type { EnrichedSample } from '@/types';

// The page's real logic is grouping (org -> workspace -> dataset), status
// filtering and search, all done in the browser over the enriched samples.
const { mockSamples, mockOrgs } = vi.hoisted(() => ({
  mockSamples: vi.fn(),
  mockOrgs: vi.fn(),
}));
vi.mock('@/api/samples', () => ({ fetchMyEnrichedSamples: mockSamples }));
vi.mock('@/api/organizations', () => ({ fetchOrganizations: mockOrgs }));

function sample(over: Partial<EnrichedSample>): EnrichedSample {
  return {
    id: 's0',
    dataset_id: 'd1',
    name: 'Sample',
    sample_type: 'full_video',
    start_frame: 0,
    end_frame: null,
    keyframes: null,
    status: 'in_progress',
    assigned_to_id: null,
    reviewer_id: null,
    time_spent_seconds: 0,
    last_frame: 0,
    created_at: '2026-01-01T00:00:00Z',
    annotation_counts: {},
    issue_count: 0,
    assignments: [],
    dataset_name: 'Suture A',
    workspace_id: 'ws1',
    workspace_name: 'Main WS',
    organization_id: 'o1',
    organization_slug: 'org-a',
    participants: [],
    my_roles: ['annotator'],
    ...over,
  } as EnrichedSample;
}

const FIXTURES: EnrichedSample[] = [
  sample({ id: 's1', name: 'Clip One', status: 'in_progress', time_spent_seconds: 600 }),
  sample({ id: 's2', name: 'Clip Two', status: 'in_progress', time_spent_seconds: 300 }),
  sample({
    id: 's3',
    name: 'Clip Three',
    status: 'completed',
    dataset_name: 'Suture B',
    dataset_id: 'd2',
  }),
  sample({
    id: 's4',
    name: 'Other Org Clip',
    status: 'review',
    organization_slug: 'org-b',
    organization_id: 'o2',
    workspace_id: 'ws2',
    workspace_name: 'Beta WS',
    dataset_name: 'Beta DS',
    dataset_id: 'd3',
  }),
];

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <AssignmentsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('AssignmentsPage', () => {
  beforeEach(() => {
    // Which groups were open is remembered between visits (see below).
    localStorage.clear();
    mockSamples.mockResolvedValue(FIXTURES);
    mockOrgs.mockResolvedValue([
      { id: 'o1', slug: 'org-a', name: 'Org Alpha' },
      { id: 'o2', slug: 'org-b', name: 'Org Beta' },
    ]);
    useAuthStore.setState({ user: { id: 'u1', full_name: 'Me' } as never });
  });

  /** Click down the org -> workspace -> dataset chain to reach the samples. */
  function openTo(org: string, workspace: string, dataset: string) {
    fireEvent.click(screen.getByText(org));
    fireEvent.click(screen.getByText(workspace));
    fireEvent.click(screen.getByText(dataset));
  }

  it('remembers which groups were open, for the next visit', async () => {
    const first = renderPage();
    expect(await screen.findByText('Org Alpha')).toBeInTheDocument();
    openTo('Org Alpha', 'Main WS', 'Suture A');
    expect(screen.getByText('Clip One')).toBeInTheDocument();
    first.unmount();

    renderPage();
    expect(await screen.findByText('Clip One')).toBeInTheDocument();
    // Only those: the other organization stays closed.
    expect(screen.queryByText('Beta WS')).not.toBeInTheDocument();
  });

  it('starts with every group closed, showing only the organizations', async () => {
    renderPage();
    expect(await screen.findByText('Org Alpha')).toBeInTheDocument();
    expect(screen.getByText('Org Beta')).toBeInTheDocument();
    // Nothing below the organization level is on screen yet. With everything
    // open, the page would be too crowded to use.
    expect(screen.queryByText('Main WS')).not.toBeInTheDocument();
    expect(screen.queryByText('Suture A')).not.toBeInTheDocument();
    expect(screen.queryByText('Clip One')).not.toBeInTheDocument();
  });

  it('opens one level at a time as each header is clicked', async () => {
    renderPage();
    await screen.findByText('Org Alpha');

    fireEvent.click(screen.getByText('Org Alpha'));
    expect(screen.getByText('Main WS')).toBeInTheDocument();
    expect(screen.queryByText('Clip One')).not.toBeInTheDocument(); // still shut

    fireEvent.click(screen.getByText('Main WS'));
    expect(screen.getByText('Suture A')).toBeInTheDocument();
    expect(screen.queryByText('Clip One')).not.toBeInTheDocument(); // still shut

    fireEvent.click(screen.getByText('Suture A'));
    expect(screen.getByText('Clip One')).toBeInTheDocument();
  });

  // Group headers are buttons, so the keyboard can reach and open them, and
  // aria-expanded tells a screen reader whether each one is open.
  it('makes every group header a button that says whether it is open', async () => {
    renderPage();
    await screen.findByText('Org Alpha');
    const org = screen.getByRole('button', { name: /Org Alpha/ });
    expect(org).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(org);
    expect(org).toHaveAttribute('aria-expanded', 'true');

    const ws = screen.getByRole('button', { name: /Main WS/ });
    expect(ws).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(ws);
    expect(ws).toHaveAttribute('aria-expanded', 'true');

    const ds = screen.getByRole('button', { name: /Suture A/ });
    fireEvent.click(ds);
    expect(ds).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Clip One')).toBeInTheDocument();
    // The Open links sit beside the buttons, not inside them.
    for (const link of screen.getAllByRole('link', { name: /Open/ })) {
      expect(link.closest('button')).toBeNull();
    }
  });

  it('closes again on a second click', async () => {
    renderPage();
    await screen.findByText('Org Alpha');
    fireEvent.click(screen.getByText('Org Alpha'));
    expect(screen.getByText('Main WS')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Org Alpha'));
    expect(screen.queryByText('Main WS')).not.toBeInTheDocument();
  });

  it('rolls counts up to the organization header while closed', async () => {
    renderPage();
    await screen.findByText('Org Alpha');
    // Org Alpha has one workspace and three of the four samples, and shows
    // these counts without being opened. The counts are what make a closed row
    // useful.
    expect(screen.getByText(/1 workspace · 3 samples/)).toBeInTheDocument();
    expect(screen.getByText(/1 workspace · 1 sample$/)).toBeInTheDocument();
  });

  it('groups samples under organization and workspace once opened', async () => {
    renderPage();
    await screen.findByText('Org Alpha');
    openTo('Org Alpha', 'Main WS', 'Suture A');
    expect(screen.getByText('Clip One')).toBeInTheDocument();
    expect(screen.getByText('Clip Two')).toBeInTheDocument();
    // Suture B is a sibling dataset, listed but not opened.
    expect(screen.getByText('Suture B')).toBeInTheDocument();
    expect(screen.queryByText('Clip Three')).not.toBeInTheDocument();
  });

  // The tiles said ACTIVE, DONE and REVIEW where the filters say In Progress, Completed and
  // In Review.
  it('names the statuses in the tiles as the filters do', async () => {
    renderPage();
    await screen.findByText('Org Alpha');
    for (const name of ['In Progress', 'Completed', 'In Review', 'Approved', 'Pending']) {
      expect(screen.getAllByText(name).length).toBeGreaterThanOrEqual(2);
    }
    expect(screen.queryByText('Active')).not.toBeInTheDocument();
    expect(screen.queryByText('Done')).not.toBeInTheDocument();
  });

  // At 768 px with the sidebar open, names were squeezed to one letter and the details broke
  // one word per line; the rows wrap instead.
  it('lets a narrow row wrap rather than squeeze the names', async () => {
    renderPage();
    await screen.findByText('Org Alpha');
    openTo('Org Alpha', 'Main WS', 'Suture A');
    const name = screen.getByText('Clip One');
    const nameBox = name.parentElement!.parentElement!;
    expect(nameBox).toHaveClass('min-w-[12rem]');
    expect(nameBox.parentElement).toHaveClass('flex-wrap');
    expect(screen.getByRole('button', { name: /Main WS/ })).toHaveClass('flex-wrap');
    expect(screen.getByRole('button', { name: /Suture A/ })).toHaveClass('flex-wrap');
  });

  it('filters by status', async () => {
    renderPage();
    await screen.findByText('Org Alpha');
    // The filter, not the Completed tile above it (named with its count).
    fireEvent.click(screen.getByRole('button', { name: 'Completed' }));
    openTo('Org Alpha', 'Main WS', 'Suture B');
    expect(screen.getByText('Clip Three')).toBeInTheDocument();
    expect(screen.queryByText('Clip One')).not.toBeInTheDocument();
    expect(screen.queryByText('Other Org Clip')).not.toBeInTheDocument();
  });

  // Searching has to open what it finds. Leaving the matches shut would make
  // the box look broken: the counts narrow while the results stay hidden.
  it('search reveals its matches without any clicking', async () => {
    renderPage();
    await screen.findByText('Org Alpha');
    fireEvent.change(screen.getByPlaceholderText(/search samples/i), {
      target: { value: 'Beta' },
    });
    // Matches via workspace/dataset name, not the sample name itself.
    expect(screen.getByText('Other Org Clip')).toBeInTheDocument();
    expect(screen.queryByText('Clip One')).not.toBeInTheDocument();
  });

  it('clearing the search returns to the closed state', async () => {
    renderPage();
    await screen.findByText('Org Alpha');
    const box = screen.getByPlaceholderText(/search samples/i);
    fireEvent.change(box, { target: { value: 'Beta' } });
    expect(screen.getByText('Other Org Clip')).toBeInTheDocument();
    fireEvent.change(box, { target: { value: '' } });
    expect(screen.queryByText('Other Org Clip')).not.toBeInTheDocument();
  });

  // With only a few samples, they are shown at once instead of needing three
  // clicks through closed levels.
  it('with three samples or fewer, the groups open so the samples show', async () => {
    mockSamples.mockResolvedValue([FIXTURES[0]!, FIXTURES[2]!]);
    renderPage();
    expect(await screen.findByText('Clip One')).toBeInTheDocument();
    expect(screen.getByText('Clip Three')).toBeInTheDocument();
    // They still close, and open again, on a click.
    fireEvent.click(screen.getByRole('button', { name: /Suture A/ }));
    expect(screen.queryByText('Clip One')).not.toBeInTheDocument();
    expect(screen.getByText('Clip Three')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Suture A/ }));
    expect(screen.getByText('Clip One')).toBeInTheDocument();
  });

  // A header shows the time logged only when there is some, with a word
  // saying what the number is.
  it('says the time logged in a header only when there is some, and says what it is', async () => {
    mockSamples.mockResolvedValue([FIXTURES[0]!, FIXTURES[2]!]);
    renderPage();
    expect(await screen.findByText('Clip One')).toBeInTheDocument();
    expect(screen.queryByText('–')).not.toBeInTheDocument();
    // Main WS: 10 minutes on Clip One; Suture A the same; Suture B nothing.
    expect(screen.getAllByText('10m logged')).toHaveLength(2);
  });

  it('an empty result set shows the empty state, not a crash', async () => {
    mockSamples.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText('No assignments yet')).toBeInTheDocument();
  });
});

describe('AssignmentsPage without the server', () => {
  beforeEach(() => {
    localStorage.clear();
    mockOrgs.mockResolvedValue([]);
    useAuthStore.setState({ user: { id: 'u1', full_name: 'Me' } as never });
  });

  // With the network down, the page shows an error instead of zeros
  // everywhere and "No assignments yet".
  it('says the server could not be reached, with no counts, and tries again', async () => {
    mockSamples
      .mockRejectedValueOnce({ isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error' })
      .mockResolvedValue(FIXTURES);
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The server could not be reached, so your assignments cannot be shown.',
    );
    expect(screen.queryByText('No assignments yet')).toBeNull();
    expect(screen.queryByText('Total')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Total')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
