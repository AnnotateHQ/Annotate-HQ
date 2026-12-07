import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import InsightsPage from './InsightsPage';
import type { Insights } from '@/api/insights';

const api = vi.hoisted(() => ({
  fetch: vi.fn(),
  kind: vi.fn(() => 'video'),
  role: vi.fn(() => 'manager'),
  workspace: vi.fn(),
}));
vi.mock('@/api/insights', () => ({ fetchInsights: api.fetch }));
vi.mock('@/hooks/useWorkspaceKind', () => ({ useWorkspaceKind: () => api.kind() }));
vi.mock('@/api/organizations', () => ({
  fetchOrganization: async () => ({
    id: 'o1',
    slug: 'lab',
    name: 'Lab',
    members: [],
    my_role: api.role(),
  }),
  fetchOrganizations: async () => [],
}));
vi.mock('@/api/workspaces', () => ({ fetchWorkspace: api.workspace }));
vi.mock('@/api/datasets', () => ({
  fetchDatasets: async () => [
    { id: 'd2', name: 'Case 2' },
    { id: 'd1', name: 'Case 1' },
  ],
}));
// The statistics have their own tests (StatisticsPage); here, only that they are this
// workspace's.
vi.mock('@/components/stats/StatisticsView', () => ({
  default: ({ workspaceId }: { workspaceId?: string }) => <p>Statistics of {workspaceId}</p>,
}));

const sample = (id: string, events: [string, number, number][], end = 2999) => ({
  sample_id: id,
  sample_name: `Sample ${id}`,
  dataset_id: `d${id}`,
  dataset_name: `Case ${id}`,
  fps: 25,
  start: 0,
  end,
  kind: 'full_video',
  clips: null as [number, number][] | null,
  kept_frames: null as number | null,
  kept_fps: null as number | null,
  layer: 'final' as const,
  events: events.map(([label_id, start, end]) => ({ label_id, start, end })),
  shape_frames: 10,
  objects: 12,
  object_stretches: [] as { label_id: string; start: number; end: number }[],
  texts: [] as { label_id: string; start: number; end: number; text: string }[],
});

const DATA: Insights = {
  event_labels: [
    { id: 'prep', name: 'Preparation', color: '#ef4444' },
    { id: 'clip', name: 'Clipping', color: '#22c55e' },
  ],
  shape_labels: [
    { id: 'clipper', name: 'Clipper', color: '#eab308' },
    { id: 'hook', name: 'Hook', color: '#0ea5e9' },
  ],
  text_labels: [
    { id: 'free', name: 'Free text', color: '#64748b', free_text: true },
    { id: 'bleed', name: 'Bleeding', color: '#dc2626', free_text: false },
  ],
  samples: [
    {
      ...sample('1', [
        ['prep', 0, 1499],
        ['clip', 1500, 2999],
      ]),
      object_stretches: [
        { label_id: 'hook', start: 0, end: 1400 },
        { label_id: 'clipper', start: 1600, end: 2500 },
      ],
      texts: [
        { label_id: 'bleed', start: 200, end: 449, text: '' },
        { label_id: 'free', start: 1700, end: 1700, text: 'Small bleeding near the clip' },
        { label_id: 'free', start: 2000, end: 2000, text: 'Clip applied' },
      ],
    },
    sample(
      '2',
      [
        ['prep', 0, 749],
        ['clip', 750, 1499],
      ],
      1499,
    ),
  ],
  presence: {
    clip: { frames: 20, by_label: { clipper: 15 } },
    prep: { frames: 10, by_label: {} },
  },
  shapes: {
    clipper: {
      objects: 15,
      frames: 15,
      samples: 1,
      most_on_a_frame: 1,
      small: 3,
      with_area: 15,
      sizes: { p10: 0.004, p25: 0.01, median: 0.02, p75: 0.03, p90: 0.05 },
      grid: [
        [15, 0],
        [0, 3],
      ],
      side: null,
      together: { hook: 0 },
    },
    hook: {
      objects: 9,
      frames: 9,
      samples: 1,
      most_on_a_frame: 1,
      small: 0,
      with_area: 0,
      sizes: null,
      grid: null,
      side: null,
      together: {},
    },
  },
  image: { width: 1280, height: 720 },
  scan: null,
  texts_cut: false,
  notes: [{ sample: 'Sample 3', video: 'Case 3', note: '2 people annotated it.' }],
};

/** The editor's place in the tests: says which link it was opened with. */
function EditorPage() {
  const { pathname, search } = useLocation();
  return (
    <p>
      Editor page <span data-testid="opened">{`${pathname}${search}`}</span>
    </p>
  );
}

/** Opens the page, on its first window unless another is named. */
function show(view = '') {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={[`/org/lab/ws/w1/insights${view && `/${view}`}`]}>
        <Routes>
          <Route path="/org/:orgSlug/ws/:workspaceId/insights/:view?" element={<InsightsPage />} />
          <Route path="/editor/:sampleId" element={<EditorPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Opens the page on its Event tab (Slice mark on a CT scan). */
async function showEvents(name = /^Event/) {
  show();
  fireEvent.click(await screen.findByRole('tab', { name }));
}

beforeEach(() => {
  vi.clearAllMocks();
  api.kind.mockReturnValue('video');
  api.role.mockReturnValue('manager');
  api.fetch.mockResolvedValue(DATA);
  api.workspace.mockResolvedValue({
    id: 'w1',
    organization_id: 'o1',
    name: 'Clinic',
    kind: 'video',
  });
});

describe('InsightsPage', () => {
  it('opens on the statistics of the workspace', async () => {
    show();
    expect(await screen.findByText('Statistics of w1')).toBeVisible();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent?.replace(/\d/g, '').trim())).toEqual([
      'Workspace statistics',
      'Shape',
      'Event',
      'Text',
    ]);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    // The figures of the annotations are in the other windows.
    expect(screen.queryByText('Objects drawn')).not.toBeInTheDocument();
    expect(screen.queryByText(/Samples not counted/)).not.toBeInTheDocument();
    fireEvent.click(tabs[1]!);
    expect(await screen.findByText('Object timelines')).toBeVisible();
    expect(screen.queryByText('Statistics of w1')).not.toBeInTheDocument();
  });

  it('shows an annotator the Workspace statistics only, also from a link to another tab', async () => {
    api.role.mockReturnValue('annotator');
    show('shape');
    expect(await screen.findByText('Statistics of w1')).toBeVisible();
    expect(screen.getAllByRole('tab').map((t) => t.textContent?.replace(/\d/g, '').trim())).toEqual(
      ['Workspace statistics'],
    );
    expect(screen.queryByText(/The workspace's progress/)).not.toBeInTheDocument();
    // The annotation figures read final sets and every layer: not asked for.
    expect(api.fetch).not.toHaveBeenCalled();
  });

  // The page showed the figures of an empty workspace for one that does not exist.
  it('says so when the workspace does not exist', async () => {
    api.workspace.mockRejectedValue({ response: { status: 404 } });
    show();
    expect(
      await screen.findByText('This workspace does not exist or you do not have access to it.'),
    ).toBeVisible();
    expect(screen.queryByText('Statistics of w1')).toBeNull();
  });

  it('opens the first window for a link it does not know', async () => {
    show('nothing');
    expect(await screen.findByText('Statistics of w1')).toBeVisible();
  });

  it('sums up the annotated samples, their time, objects, events and texts', async () => {
    show('shape');
    expect(await screen.findByText('Object timelines')).toBeVisible();
    const tile = (label: string) => screen.getByText(label, { selector: 'div' }).parentElement!;
    expect(tile('Annotated samples')).toHaveTextContent('2');
    // 3000 + 1500 frames at 25 fps.
    expect(tile('Video time')).toHaveTextContent('3 min');
    expect(tile('Objects drawn')).toHaveTextContent('24');
    expect(tile('Events')).toHaveTextContent('4');
    expect(tile('Texts')).toHaveTextContent('3');
    // Objects, events, texts: the order of the rest of the platform.
    const tiles = tile('Annotated samples').parentElement!.children;
    expect([...tiles].map((t) => t.firstChild!.textContent)).toEqual([
      'Annotated samples',
      'Video time',
      'Objects drawn',
      'Events',
      'Texts',
    ]);
    expect(screen.getByRole('tab', { name: /Shape/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('draws each sample on one time scale, and opens the editor on an event', async () => {
    await showEvents();
    const timeline = await screen.findByTestId('insights-timeline');
    // A sample's name opens it in Events mode, as its events do.
    expect(within(timeline).getAllByRole('link')[0]).toHaveAttribute(
      'href',
      '/editor/1?mode=events',
    );
    const first = within(timeline).getByRole('button', { name: 'Clipping, 1:00 to 2:00' });
    expect(first).toHaveStyle({ left: '50%' });
    // The second sample is half as long: its track is half as wide.
    const second = within(timeline).getByRole('button', { name: 'Preparation, 0:00 to 0:30' });
    expect(second.parentElement).toHaveStyle({ width: '50%' });
    fireEvent.click(screen.getByRole('button', { name: 'Normalized' }));
    expect(second.parentElement).toHaveStyle({ width: '100%' });
    fireEvent.mouseMove(first, { clientX: 10, clientY: 10 });
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Clipping1 min, 1:00 to 2:00Case 1 · Sample 1',
    );
    fireEvent.click(first);
    // An event opens the editor in Events mode.
    expect(await screen.findByTestId('opened')).toHaveTextContent(
      '/editor/1?frame=1500&mode=events',
    );
  });

  it('says what kind each sample is, and draws only the clips of a sample of clips', async () => {
    api.fetch.mockResolvedValue({
      ...DATA,
      samples: [
        DATA.samples[0],
        {
          ...DATA.samples[1],
          kind: 'clips',
          clips: [
            [0, 499],
            [1000, 1499],
          ],
        },
      ],
    });
    await showEvents();
    const timeline = await screen.findByTestId('insights-timeline');
    expect(within(timeline).getByText('Full video')).toBeVisible();
    expect(within(timeline).getByText('2 clips, 1,000 frames')).toBeVisible();
    const [clipTrack] = within(timeline).getAllByTestId('clip-track');
    // Two clips over frames 0 to 1499: a third of the track each, with a gap between.
    expect(clipTrack!.children).toHaveLength(3);
    expect(clipTrack!.children[2]).toHaveStyle({ left: `${(1000 / 1500) * 100}%` });
    // The time covered is the clips' 1,000 frames (40 s), not the whole stretch.
    expect(screen.getByText('Video time', { selector: 'div' }).parentElement).toHaveTextContent(
      '2 min 40 s',
    );
  });

  it('gives each event its median and range', async () => {
    await showEvents();
    const rows = await screen.findByTestId('insights-durations');
    expect(rows).toHaveTextContent('median 45 s · 30 s to 1 min · 2 in 2 samples');
  });

  // Excel on Windows reads a CSV without a byte-order mark in the local code
  // page, which garbles accented names.
  it('saves a CSV with a byte-order mark, for Excel', async () => {
    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((b: Blob) => {
      blobs.push(b);
      return 'blob:x';
    });
    URL.revokeObjectURL = vi.fn();
    await showEvents();
    fireEvent.click(await screen.findByRole('button', { name: /^Events \(CSV\)/ }));
    expect(blobs).toHaveLength(1);
    const bytes = new Uint8Array(await blobs[0]!.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it('names the CSV files after what the tab shows: events, or slice marks on a CT scan', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    const names: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    await showEvents();
    fireEvent.click(await screen.findByRole('button', { name: /^Events \(CSV\)/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Objects by event \(CSV\)/ }));
    cleanup();
    api.kind.mockReturnValue('ct');
    await showEvents(/^Slice mark/);
    fireEvent.click(await screen.findByRole('button', { name: /^Slice marks \(CSV\)/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Objects by slice mark \(CSV\)/ }));
    expect(names).toEqual([
      'events.csv',
      'objects-by-event.csv',
      'slice-marks.csv',
      'objects-by-slice-mark.csv',
    ]);
    click.mockRestore();
  });

  it('counts which event comes next, and the objects seen during each', async () => {
    await showEvents();
    const matrix = await screen.findByTestId('insights-transitions');
    expect(within(matrix).getByTitle('Preparation then Clipping: 2 times')).toHaveTextContent('2');
    const presence = screen.getByTestId('insights-presence');
    expect(within(presence).getByTitle('Clipper on 75% of the frames of Clipping')).toBeVisible();
    expect(within(presence).getByTitle('Clipper on 0% of the frames of Preparation')).toBeVisible();
  });

  it('lists the samples left out, with the reason', async () => {
    show('shape');
    fireEvent.click(await screen.findByText('Samples not counted (1)'));
    expect(screen.getByText(/2 people annotated it/)).toBeVisible();
  });

  it('shows each object: counts, sizes, when and where it is drawn', async () => {
    show('shape');
    // The first tab.
    const table = await screen.findByTestId('insights-objects');
    const row = within(table).getByText('Clipper').closest('tr')!;
    // 15 objects, median 2% of the image (0.4% to 5%), 3 under 32 x 32 (20%).
    expect(row).toHaveTextContent('15');
    expect(row).toHaveTextContent('2.0% (0.4% to 5.0%)');
    expect(row).toHaveTextContent('3 (20%)');
    const lanes = screen.getByTestId('insights-object-timeline');
    const hook = within(lanes).getByRole('button', { name: 'Hook, 0:00 to 0:56' });
    expect(hook).toHaveStyle({ left: '0%' });
    // Events on top of the objects, for the same sample.
    expect(within(lanes).getByRole('button', { name: 'Clipping, 1:00 to 2:00' })).toBeVisible();
    expect(screen.getByRole('img', { name: 'Where Clipper is drawn' })).toBeVisible();
    // The hook has no area: no map for it.
    expect(screen.queryByRole('img', { name: 'Where Hook is drawn' })).toBeNull();
    const together = screen.getByTestId('insights-together');
    expect(within(together).getByTitle(/Clipper with Hook: 0%/)).toBeVisible();
    // Beside the shares, the same table counts the frames with both.
    const counts = screen.getByTestId('insights-together-counts');
    expect(within(counts).getByTitle('Clipper and Hook: 0 frames with both')).toHaveTextContent(
      '0',
    );
    fireEvent.click(hook);
    // An object opens the editor in Shapes mode.
    expect(await screen.findByTestId('opened')).toHaveTextContent('/editor/1?frame=0&mode=shapes');
  });

  it('searches the texts and opens one in the editor', async () => {
    show('shape');
    fireEvent.click(await screen.findByRole('tab', { name: /Text/ }));
    const labels = screen.getByTestId('insights-text-labels');
    expect(within(labels).getByText('Bleeding').closest('tr')).toHaveTextContent('1');
    const hits = screen.getByTestId('insights-text-hits');
    // Texts with words: the bleeding label noted alone is not listed.
    expect(within(hits).getAllByRole('button')).toHaveLength(2);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search texts' }), {
      target: { value: 'BLEEDING clip' },
    });
    const found = within(hits).getAllByRole('button');
    expect(found).toHaveLength(1);
    expect(found[0]).toHaveTextContent('Small bleeding near the clip');
    expect(found[0]!.querySelectorAll('mark')).toHaveLength(2);
    // The most common texts fill the search.
    fireEvent.click(within(screen.getByTestId('insights-common-texts')).getByText('Clip applied'));
    expect(screen.getByRole('searchbox')).toHaveValue('Clip applied');
    // In the text timelines, a sample's name opens it in Text mode.
    expect(
      within(screen.getByTestId('insights-text-timeline')).getAllByRole('link')[0],
    ).toHaveAttribute('href', '/editor/1?mode=text');
    fireEvent.click(within(hits).getByRole('button'));
    // A text opens the editor in Text mode, on its frame.
    expect(await screen.findByTestId('opened')).toHaveTextContent('/editor/1?frame=2000&mode=text');
  });

  it('always has the three tabs; an empty one says so', async () => {
    // Slice marks only, on a CT scan: no shapes and no texts.
    api.kind.mockReturnValue('ct');
    api.fetch.mockResolvedValue({
      ...DATA,
      shape_labels: [],
      shapes: {},
      samples: DATA.samples.map((s) => ({
        ...s,
        shape_frames: 0,
        objects: 0,
        object_stretches: [],
        texts: [],
      })),
      presence: {},
    });
    show('event');
    expect(await screen.findByTestId('insights-timeline')).toBeVisible();
    const marks = screen.getByRole('tab', { name: /Slice mark/ });
    expect(marks).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /Shape/ })).toHaveTextContent('0');
    expect(screen.getByRole('tab', { name: /Text/ })).toHaveTextContent('0');
    fireEvent.click(screen.getByRole('tab', { name: /Shape/ }));
    expect(screen.getByTestId('insights-empty')).toHaveTextContent('No shapes yet.');
    fireEvent.click(screen.getByRole('tab', { name: /Text/ }));
    expect(screen.getByTestId('insights-empty')).toHaveTextContent(/^No texts yet\./);
  });

  it('shows a CT label from above, the front and the side', async () => {
    api.kind.mockReturnValue('ct');
    api.fetch.mockResolvedValue({
      ...DATA,
      shapes: {
        ...DATA.shapes,
        clipper: {
          ...DATA.shapes.clipper!,
          side: {
            coronal: [
              [2, 0],
              [0, 0],
            ],
            sagittal: [
              [1, 1],
              [0, 0],
            ],
          },
        },
      },
      scan: { width_mm: 350, depth_mm: 350, height_mm: 500, slices: [4, 4] },
    });
    show('shape');
    expect(await screen.findByRole('img', { name: 'Where Clipper is drawn, axial' })).toBeVisible();
    expect(screen.getByRole('img', { name: 'Where Clipper is drawn, sagittal' })).toBeVisible();
    const coronal = screen.getByRole('img', { name: 'Where Clipper is drawn, coronal' });
    // Taller than wide, as the scan.
    expect(coronal).toHaveStyle({ aspectRatio: String(350 / 500) });
    coronal.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 }) as DOMRect;
    // The top left cell: 2 of the 4 slices at that level.
    fireEvent.mouseMove(coronal, { clientX: 10, clientY: 10 });
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Inside its boxes on 50% of the slices at this level',
    );
    // How to read the views shows on hover over the title.
    expect(screen.getByRole('heading', { name: 'Object positions' })).toHaveAttribute(
      'title',
      expect.stringMatching(/head at the top, each scan stretched to the same height/),
    );
  });

  it('gives no explanation under the section titles, only on hover', async () => {
    show('shape');
    const title = await screen.findByRole('heading', { name: 'Objects per label' });
    expect(title).not.toHaveAttribute('title');
    expect(screen.queryByText(/Counts, and sizes as a share/)).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Co-occurrence' })).toHaveAttribute(
      'title',
      expect.stringMatching(/^Left: share of the row object's frames/),
    );
  });

  it('says when there is nothing to show yet', async () => {
    api.fetch.mockResolvedValue({ ...DATA, samples: [], presence: {}, notes: [] });
    show('shape');
    expect(await screen.findByText('No annotations yet.')).toBeVisible();
  });

  it('shows every dataset, or the one chosen', async () => {
    show('shape');
    const pick = await screen.findByRole('combobox', { name: 'Dataset' });
    expect(api.fetch).toHaveBeenLastCalledWith('w1', undefined);
    // By name.
    expect(await within(pick).findByRole('option', { name: 'Case 2' })).toBeInTheDocument();
    expect(
      within(pick)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All datasets', 'Case 1', 'Case 2']);
    api.fetch.mockResolvedValue({ ...DATA, samples: [], presence: {}, notes: [] });
    fireEvent.change(pick, { target: { value: 'd2' } });
    expect(await screen.findByText('No annotations in this dataset yet.')).toBeVisible();
    expect(api.fetch).toHaveBeenLastCalledWith('w1', 'd2');
    // The filter stays on another tab.
    fireEvent.click(screen.getByRole('tab', { name: /Text/ }));
    expect(screen.getByRole('combobox', { name: 'Dataset' })).toHaveValue('d2');
  });

  it('keeps Workspace statistics when the other tabs are refused, and says who can see them', async () => {
    api.fetch.mockRejectedValue(
      Object.assign(new Error('x'), { isAxiosError: true, response: { status: 403 } }),
    );
    show();
    expect(await screen.findByText('Statistics of w1')).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: /Shape/ }));
    expect(
      await screen.findByText(
        'These tabs are for the owners, admins and managers of the organization.',
      ),
    ).toBeVisible();
    expect(screen.queryByText('Statistics of w1')).not.toBeInTheDocument();
  });

  it('shows Workspace statistics without waiting for the figures of the other tabs', async () => {
    api.fetch.mockReturnValue(new Promise(() => {}));
    show();
    expect(await screen.findByText('Statistics of w1')).toBeVisible();
    // The other tabs have no count until their figures arrive, and say nothing is there.
    const shape = screen.getByRole('tab', { name: /Shape/ });
    expect(shape.textContent?.trim()).toBe('Shape');
    fireEvent.click(shape);
    expect(screen.queryByTestId('insights-empty')).not.toBeInTheDocument();
  });

  it('writes a small share of the frames with its digits, and counts them beside it', async () => {
    const shapes = {
      tool: { ...DATA.shapes.hook, frames: 1270, together: { blood: 1 } },
      blood: { ...DATA.shapes.hook, frames: 4, together: { tool: 1 } },
    };
    const label = (id: string, name: string) => ({ ...DATA.shape_labels[0]!, id, name });
    api.fetch.mockResolvedValue({
      ...DATA,
      shape_labels: [label('tool', 'Suction tool'), label('blood', 'Blood')],
      shapes,
    });
    show('shape');
    const shares = await screen.findByTestId('insights-together');
    const cells = (m: HTMLElement) =>
      within(m)
        .getAllByRole('cell')
        .map((c) => c.textContent);
    expect(cells(shares)).toEqual(['·', '0.08%', '25%', '·']);
    expect(
      within(shares).getByTitle(/^Blood with Suction tool: 25% of Blood's frames \(1 of 4\)/),
    ).toBeVisible();
    expect(cells(screen.getByTestId('insights-together-counts'))).toEqual(['·', '1', '1', '·']);
    expect(screen.getByText("Share of the row object's frames")).toBeVisible();
    expect(screen.getByText('Frames with both')).toBeVisible();
  });

  it('counts slices in the co-occurrence tables of a CT scan', async () => {
    api.kind.mockReturnValue('ct');
    api.fetch.mockResolvedValue({
      ...DATA,
      shapes: {
        clipper: { ...DATA.shapes.clipper, together: { hook: 2 } },
        hook: { ...DATA.shapes.hook, together: { clipper: 2 } },
      },
    });
    show('shape');
    const counts = await screen.findByTestId('insights-together-counts');
    expect(within(counts).getByTitle('Clipper and Hook: 2 slices with both')).toHaveTextContent(
      '2',
    );
    expect(screen.getByText("Share of the row object's slices")).toBeVisible();
    expect(screen.getByText('Slices with both')).toBeVisible();
    expect(
      within(screen.getByTestId('insights-together')).getByTitle(
        "Clipper with Hook: 13% of Clipper's slices (2 of 15)",
      ),
    ).toBeVisible();
  });

  it('speaks of slices and slice marks on CT scans', async () => {
    api.kind.mockReturnValue('ct');
    await showEvents(/Slice mark/);
    expect(await screen.findByText('Timelines')).toBeVisible();
    expect(screen.getByTestId('insights-durations')).toHaveTextContent('median 1,125 slices');
  });
});
