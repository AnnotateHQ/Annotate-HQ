import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import StatisticsPage from './StatisticsPage';
import type { Sample } from '@/types';
import { flushPending, renderWithProviders } from '../../test/render';
import { useAuthStore } from '@/stores/authStore';

// The page asks for the organization's datasets, samples and logs in one
// request and rolls them up into org-wide KPIs and per-member stats. Everything below feeds
// those aggregations; assertions target the page's own math, not chart markup
// (recharts renders empty boxes under jsdom's zero-size containers).
const { api } = vi.hoisted(() => ({
  api: {
    fetchOrganization: vi.fn(),
    fetchWorkspaces: vi.fn(),
    fetchOrganizationStatistics: vi.fn(),
    getBulkAgreement: vi.fn(),
    downloadStatisticsExport: vi.fn(),
  },
}));
vi.mock('@/api/organizations', () => ({ fetchOrganization: api.fetchOrganization }));
vi.mock('@/api/workspaces', () => ({ fetchWorkspaces: api.fetchWorkspaces }));
vi.mock('@/api/samples', () => ({
  fetchOrganizationStatistics: api.fetchOrganizationStatistics,
}));
vi.mock('@/api/agreement', () => ({ getBulkAgreement: api.getBulkAgreement }));
vi.mock('@/api/exports', () => ({ downloadStatisticsExport: api.downloadStatisticsExport }));

const AN_HOUR_AGO = new Date(Date.now() - 3600 * 1000 - 60 * 1000).toISOString();

function sample(over: Partial<Sample>): Sample {
  return {
    id: 's0',
    dataset_id: 'd1',
    name: 'Sample',
    sample_type: 'full_video',
    start_frame: 0,
    end_frame: null,
    keyframes: null,
    status: 'pending',
    assigned_to_id: null,
    reviewer_id: null,
    time_spent_seconds: 0,
    last_frame: 0,
    created_at: '2026-01-01T00:00:00Z',
    annotation_counts: {},
    issue_count: 0,
    assignments: [],
    ...over,
  } as Sample;
}

function renderPage() {
  return renderWithProviders(<StatisticsPage />, {
    path: '/org/:orgSlug/stats',
    at: '/org/test-org/stats',
  });
}

/** The page opens on Current state; the figures are in the second window. */
async function openOverview() {
  fireEvent.click(await screen.findByRole('tab', { name: /Overview/ }));
}

describe('StatisticsPage', () => {
  beforeEach(() => {
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'test-org',
      name: 'Org Alpha',
      description: null,
      logo_url: null,
      settings: null,
      created_at: '2026-01-01T00:00:00Z',
      my_role: 'owner',
      members: [
        { id: 'm1', user_id: 'u1', role: 'annotator', full_name: 'Alice Annotator', email: null },
        { id: 'm2', user_id: 'u2', role: 'reviewer', full_name: 'Bob Reviewer', email: null },
      ],
    });
    api.fetchWorkspaces.mockResolvedValue([
      { id: 'ws1', organization_id: 'o1', name: 'Main WS', description: null, color: null },
    ]);
    api.fetchOrganizationStatistics.mockResolvedValue({
      datasets: [{ id: 'd1', workspace_id: 'ws1', name: 'DS One', video_status: 'ready', fps: 30 }],
      samples: [
        sample({
          id: 's1',
          status: 'approved',
          time_spent_seconds: 3600,
          assigned_to_id: 'u1',
          annotation_counts: { polygon: 5 },
        }),
        sample({
          id: 's2',
          status: 'in_progress',
          time_spent_seconds: 1800,
          assigned_to_id: 'u1',
          // Bob reviews this sample. Members appear in Team Performance only
          // through activity (assignment, review or logged time), never merely
          // by being in the organization's roster.
          reviewer_id: 'u2',
          annotation_counts: { polygon: 3, tag: 2 },
        }),
        sample({ id: 's3', status: 'pending' }),
      ],
      status_durations: { d1: { sample_count: 3, avg_hours: { pending: 0.5, in_progress: 1.2 } } },
      time_logs: [
        { sample_id: 's1', user_id: 'u1', seconds: 3600 },
        { sample_id: 's2', user_id: 'u1', seconds: 1800 },
      ],
    });
    api.getBulkAgreement.mockResolvedValue({});
  });

  it('says on how many samples agreement is hidden because the person annotates them', async () => {
    useAuthStore.setState({ user: { id: 'u1', full_name: 'Alice Annotator' } as never });
    api.fetchOrganizationStatistics.mockResolvedValue({
      datasets: [{ id: 'd1', workspace_id: 'ws1', name: 'DS One', video_status: 'ready' }],
      samples: [
        // Alice annotates it with Bob: hidden from her.
        sample({
          id: 's1',
          assignments: [
            { user_id: 'u1', role: 'annotator' },
            { user_id: 'u2', role: 'annotator' },
          ],
        }),
        // Others annotate it: she sees its agreement.
        sample({
          id: 's2',
          assignments: [
            { user_id: 'u3', role: 'annotator' },
            { user_id: 'u2', role: 'annotator' },
          ],
        }),
      ],
      status_durations: {},
      time_logs: [],
    });
    renderPage();
    await openOverview();
    expect(await screen.findByTestId('agreement-hidden')).toHaveTextContent(
      'Agreement is hidden on 1 sample you annotate.',
    );
    useAuthStore.setState({ user: null });
  });

  it('rolls sample time up into the Total Time KPI', async () => {
    renderPage();
    await openOverview();
    expect(await screen.findByText('Total Time')).toBeInTheDocument();
    // 3600 + 1800 seconds across samples -> "1h 30m". The same rollup feeds the
    // KPI tile, the member row, and the per-dataset badge, so match all.
    expect((await screen.findAllByText('1h 30m')).length).toBeGreaterThan(0);
  });

  // For a manager annotating a sample blind, the server gives the sample's
  // time as their own only, while Team Performance adds up everyone's logged
  // time. Total Time uses the logged time too, so the two agree.
  it("adds up the same logged time as the members' table", async () => {
    api.fetchOrganizationStatistics.mockResolvedValue({
      datasets: [{ id: 'd1', workspace_id: 'ws1', name: 'DS One', video_status: 'ready', fps: 30 }],
      samples: [
        sample({ id: 's1', status: 'in_progress', time_spent_seconds: 600, assigned_to_id: 'u1' }),
      ],
      status_durations: {},
      time_logs: [
        { sample_id: 's1', user_id: 'u1', seconds: 3600 },
        { sample_id: 's1', user_id: 'u2', seconds: 1200 },
      ],
    });
    renderPage();
    await openOverview();
    const label = await screen.findByText('Total Time');
    await waitFor(() => expect(label.parentElement!.textContent).toContain('1h 20m'));
  });

  it('credits members their own logged time in Team Performance', async () => {
    renderPage();
    await openOverview();
    expect(await screen.findByText('Alice Annotator')).toBeInTheDocument();
    expect(screen.getByText('Bob Reviewer')).toBeInTheDocument();
  });

  it('renders without agreement data or status logs (empty-org resilience)', async () => {
    api.fetchWorkspaces.mockResolvedValue([]);
    api.fetchOrganizationStatistics.mockResolvedValue({
      datasets: [],
      samples: [],
      status_durations: {},
      time_logs: [],
    });
    renderPage();
    // The page must still settle on its zero-state rather than spin or crash.
    expect(await screen.findByText('Total Time')).toBeInTheDocument();
    expect(await screen.findByText('No annotation data yet')).toBeInTheDocument();
  });

  // One differing slice mark must not stand for the whole sample: shapes and
  // slice marks each get their own figure, and the combined one is not shown.
  it('shows the agreement of a CT scan as shapes and slice marks apart', async () => {
    api.fetchOrganizationStatistics.mockResolvedValue({
      datasets: [
        { id: 'd1', workspace_id: 'ws1', name: 'Scans', video_status: 'ready', media_kind: 'ct' },
      ],
      samples: [sample({ id: 's1', name: 'Liver CT', status: 'approved' })],
      status_durations: {},
      time_logs: [],
    });
    api.getBulkAgreement.mockResolvedValue({
      s1: {
        annotator_count: 2,
        annotators: [],
        frame_count: 324,
        tag_agreement: {
          same_events: 0.065,
          tagged_frames: 323,
          same_events_frames: 21,
          same_events_shared: 1,
          shared_tagged_frames: 21,
          same_events_shared_frames: 21,
          cohens_kappa: 0,
          fleiss_kappa: -0.4,
          gwet_ac1: -0.862,
        },
        spatial_agreement: {
          mean_iou: 0.93,
          mean_iou_all: 0.8898,
          per_frame: {},
          method: 'outline',
          frames_compared: 310,
          frames_one_annotator: 14,
          frames_some_empty: 0,
          one_annotator_ranges: [],
          some_empty_ranges: [],
        },
        per_frame_agreement: {},
        overall_agreement: 0.499,
      },
    });
    renderPage();
    await openOverview();
    const row = await screen.findByRole('row', { name: /Liver CT/ });
    expect(within(row).getByText('93.0%')).toHaveClass('text-emerald-600');
    // The share on all tagged slices (6.5%) is not shown: one annotator with no
    // slice marks would bring it to 0.
    expect(within(row).queryByText('6.5%')).toBeNull();
    // Shapes on the slices with more than one annotator, then on all slices;
    // slice marks where 2+ annotators tagged; AC1.
    expect(
      within(row)
        .getAllByRole('cell')
        .slice(3)
        .map((c) => c.textContent),
    ).toEqual(['93.0%', '89.0%', '100.0%', '-0.86']);
    expect(
      screen.getByText('Slice marks: same slice marks', { selector: '.stat-card-label' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('49.9%')).not.toBeInTheDocument();
  });

  // An annotator whose samples are all videos, in an organization that also has scans, sees
  // events, not "events and slice marks".
  it('names the event type after the datasets of the samples counted', async () => {
    api.fetchOrganizationStatistics.mockResolvedValue({
      datasets: [
        {
          id: 'd1',
          workspace_id: 'ws1',
          name: 'Videos',
          video_status: 'ready',
          media_kind: 'video',
        },
        { id: 'd2', workspace_id: 'ws1', name: 'Scans', video_status: 'ready', media_kind: 'ct' },
      ],
      samples: [sample({ id: 's1', dataset_id: 'd1', annotation_counts: { polygon: 2, tag: 1 } })],
      status_durations: {},
      time_logs: [],
    });
    renderPage();
    await openOverview();
    const table = (await screen.findByText('% of Total')).closest('table')!;
    expect(within(table).getByText('Events')).toBeInTheDocument();
    expect(within(table).queryByText(/slice marks/i)).not.toBeInTheDocument();
  });

  // In the workspace detail, a scan's events are slice marks.
  it("calls a scan sample's events slice marks in the workspace detail", async () => {
    api.fetchWorkspaces.mockResolvedValue([
      { id: 'ws1', organization_id: 'o1', name: 'Videos WS', description: null, color: null },
      {
        id: 'ws2',
        organization_id: 'o1',
        name: 'Scans WS',
        description: null,
        color: null,
        kind: 'ct',
      },
    ]);
    api.fetchOrganizationStatistics.mockResolvedValue({
      datasets: [
        {
          id: 'd1',
          workspace_id: 'ws1',
          name: 'Video 1',
          video_status: 'ready',
          media_kind: 'video',
        },
        { id: 'd2', workspace_id: 'ws2', name: 'Scan 1', video_status: 'ready', media_kind: 'ct' },
      ],
      samples: [
        sample({ id: 's1', dataset_id: 'd1', name: 'Clip', annotation_counts: { tag: 2 } }),
        sample({
          id: 's2',
          dataset_id: 'd2',
          name: 'Liver',
          annotation_counts: { polygon: 3, tag: 1 },
        }),
      ],
      status_durations: {},
      time_logs: [],
    });
    renderPage();
    const detail = (await screen.findByText('Workspace / Dataset Detail')).closest(
      '.page-section',
    ) as HTMLElement;
    fireEvent.click(within(detail).getByText('Videos WS'));
    fireEvent.click(within(detail).getByText('Video 1'));
    fireEvent.click(within(detail).getByText('Scans WS'));
    fireEvent.click(within(detail).getByText('Scan 1'));
    expect(within(detail).getByRole('row', { name: /Clip/ })).toHaveTextContent('2 Events');
    expect(within(detail).getByRole('row', { name: /Liver/ })).toHaveTextContent(
      '3 Polygons · 1 Slice marks',
    );
  });

  it('opens on Current state, with the work of each person from the server, and the detail below', async () => {
    api.fetchOrganizationStatistics.mockResolvedValue({
      datasets: [{ id: 'd1', workspace_id: 'ws1', name: 'DS One', video_status: 'ready' }],
      samples: [
        sample({
          id: 's1',
          name: 'Both',
          status: 'in_progress',
          assignments: [
            { user_id: 'u1', role: 'annotator', completed_at: '2026-01-02T00:00:00Z' },
            { user_id: 'u3', role: 'annotator', completed_at: null },
            { user_id: 'u2', role: 'reviewer' },
          ],
        }),
        sample({
          id: 's2',
          name: 'Ready',
          status: 'completed',
          assignments: [
            { user_id: 'u1', role: 'annotator', completed_at: '2026-01-02T00:00:00Z' },
            { user_id: 'u2', role: 'reviewer' },
          ],
        }),
        sample({ id: 's3', name: 'Alone', status: 'pending' }),
        sample({ id: 's4', name: 'Approved', status: 'approved', assigned_to_id: 'u1' }),
      ],
      status_durations: {},
      time_logs: [
        { sample_id: 's1', user_id: 'u3', seconds: 90, last_frame: 7, last_at: AN_HOUR_AGO },
      ],
      work: [{ sample_id: 's1', user_id: 'u3', annotations: 3, last_at: AN_HOUR_AGO }],
      status_since: { s1: AN_HOUR_AGO },
    });
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'test-org',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [
        { id: 'm1', user_id: 'u1', role: 'annotator', full_name: 'Alice Annotator', email: null },
        { id: 'm2', user_id: 'u2', role: 'reviewer', full_name: 'Bob Reviewer', email: null },
        { id: 'm3', user_id: 'u3', role: 'annotator', full_name: 'Cleo Late', email: null },
      ],
    });
    renderPage();
    // Where the work is comes first; the figures are in the second window.
    const tabs = await screen.findAllByRole('tab');
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(['Current state', 'Overview']);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByText('Total Time')).toBeNull();
    const state = screen.getByTestId('current-state');
    expect(
      within(within(state).getByTestId('status-counts')).getByRole('button', {
        name: /In Progress/,
      }),
    ).toHaveTextContent('1 of 2 parts complete');
    // Cleo has a sample to annotate and worked on it an hour ago; Alice marked her parts complete.
    const cleo = within(within(state).getByTestId('person-u3')).getAllByRole('cell');
    expect(cleo[1]).toHaveTextContent('1');
    expect(cleo[4]).toHaveTextContent('1m 30s');
    expect(cleo[5]).toHaveTextContent('1 h ago');
    expect(
      within(within(state).getByTestId('person-u2')).getAllByRole('cell')[2],
    ).toHaveTextContent('1');
    expect(
      within(within(state).getByTestId('person-u1')).getAllByRole('cell')[3],
    ).toHaveTextContent('2 of 3');
    expect(within(state).getByTestId('attention-no-annotator')).toHaveTextContent(
      'No annotator assigned1Alone',
    );
    const both = within(within(state).getByTestId('sample-table')).getByRole('row', {
      name: /^Both/,
    });
    expect(both).toHaveTextContent('Cleo Late1m 30s · 3 annotations');
    expect(within(both).getAllByRole('img', { name: 'marked their part complete' })).toHaveLength(
      1,
    );
    // The workspace and dataset detail stays below.
    const detail = screen
      .getByText('Workspace / Dataset Detail')
      .closest('.page-section') as HTMLElement;
    fireEvent.click(within(detail).getByText('Main WS'));
    fireEvent.click(within(detail).getByText('DS One'));
    expect(within(detail).getByRole('row', { name: /Alone/ })).toHaveTextContent('No annotator');
  });

  // Three requests per dataset would exceed the per-person request limit with
  // a few dozen datasets, and refused time logs would then show as "–".
  it('asks for the whole organization in one request', async () => {
    api.fetchOrganizationStatistics.mockClear();
    renderPage();
    await openOverview();
    expect(await screen.findByText('Alice Annotator')).toBeInTheDocument();
    expect(api.fetchOrganizationStatistics).toHaveBeenCalledTimes(1);
    expect(api.fetchOrganizationStatistics).toHaveBeenCalledWith('o1', undefined);
  });

  it('says so when the figures were refused, rather than show "–" for time', async () => {
    api.fetchOrganizationStatistics.mockRejectedValue({
      isAxiosError: true,
      response: { status: 429, data: { detail: 'Rate limit exceeded. Try again later.' } },
    });
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The statistics could not be loaded',
    );
    expect(screen.queryByText('Alice Annotator')).not.toBeInTheDocument();
    expect(screen.queryByText('–')).not.toBeInTheDocument();
  });

  // "No annotation data yet" waits until the workspaces have loaded.
  it('says nothing is there only once the workspaces are in', async () => {
    let answer: (w: unknown[]) => void = () => {};
    api.fetchWorkspaces.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderPage();
    await flushPending();
    expect(screen.queryByText('No annotation data yet')).not.toBeInTheDocument();
    expect(screen.queryByText('Total Time')).not.toBeInTheDocument();
    answer([]);
    await openOverview();
    expect(await screen.findByText('Total Time')).toBeInTheDocument();
  });

  it('offers the statistics ZIP to managers only, as the server does', async () => {
    renderPage();
    expect(await screen.findByRole('button', { name: /export all/i })).toBeInTheDocument();
  });

  it('keeps the statistics ZIP when there are too many samples to show', async () => {
    const detail =
      'This organization has more than 20,000 samples, more than the statistics page can show. ' +
      'Download the statistics export instead.';
    api.fetchOrganizationStatistics.mockRejectedValue({
      isAxiosError: true,
      response: { status: 422, data: { detail } },
    });
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('more than 20,000 samples');
    expect(screen.getByRole('button', { name: /export all/i })).toBeEnabled();
  });

  it('does not offer the statistics ZIP to an annotator', async () => {
    api.fetchOrganization.mockResolvedValue({
      ...(await api.fetchOrganization()),
      my_role: 'annotator',
    });
    renderPage();
    await openOverview();
    expect(await screen.findByText('Total Time')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /export all/i })).not.toBeInTheDocument();
  });

  // A missing or inaccessible organization gets a problem page, not all-zero
  // statistics as if it existed and were empty.
  it.each([403, 404])('says the organization cannot be opened on a %s', async (status) => {
    api.fetchOrganization.mockRejectedValue({ response: { status } });
    renderPage();
    expect(
      await screen.findByText('This organization does not exist or you are not a member.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Total Time')).not.toBeInTheDocument();
  });

  // With the network down, the page says the server could not be reached, not
  // that the organization does not exist. Once the organization has loaded,
  // figures that could not be fetched are reported as such, not as zeros.
  it('says the server could not be reached, never that the organization does not exist', async () => {
    api.fetchOrganization.mockRejectedValue({
      isAxiosError: true,
      code: 'ERR_NETWORK',
      message: 'Network Error',
    });
    renderPage();
    expect(await screen.findByText('The server could not be reached.')).toBeInTheDocument();
    expect(screen.queryByText(/does not exist/)).not.toBeInTheDocument();
  });

  it('says so when the samples could not be fetched, rather than show zeros', async () => {
    api.fetchOrganizationStatistics.mockRejectedValue({
      isAxiosError: true,
      code: 'ERR_NETWORK',
      message: 'Network Error',
    });
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The server could not be reached, so the statistics cannot be shown.',
    );
    expect(screen.queryByText('Total Time')).not.toBeInTheDocument();
    expect(screen.queryByText('No annotation data yet')).not.toBeInTheDocument();
  });
});
