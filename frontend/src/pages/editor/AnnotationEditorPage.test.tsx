import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useAuthStore } from '../../stores/authStore';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { useToastStore } from '../../stores/toastStore';
import { useScanStore } from '../../stores/editor/scanStore';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { shapesLockedWords } from '../../hooks/editor/readOnlyNotice';
import type { Dataset, Sample } from '../../types';
import { flushPending } from '../../test/render';

/**
 * Tests of the editor page's own wiring: what it shows when the sample cannot
 * be opened, the notice strips over an open sample, saving and reloading. The
 * canvas, the player and the panels are replaced by stand-ins; the header
 * stand-in shows the save error and a Save button.
 */

const { api } = vi.hoisted(() => ({
  api: {
    fetchSample: vi.fn(),
    updateSampleStatus: vi.fn(),
    fetchMyTime: vi.fn(),
    fetchDataset: vi.fn(),
    fetchLabels: vi.fn(),
    listReviews: vi.fn(),
    listAssignments: vi.fn(),
    fetchFinalSet: vi.fn(),
    listAnnotations: vi.fn(),
    saveAllAnnotations: vi.fn(),
    fetchWorkspace: vi.fn(),
    fetchOrganizations: vi.fn(),
    fetchSampleDetection: vi.fn(),
    getScanMeasures: vi.fn(),
    saveScanMeasures: vi.fn(),
  },
}));

vi.mock('../../api/samples', () => ({
  fetchSample: api.fetchSample,
  updateSampleStatus: api.updateSampleStatus,
  fetchMyTime: api.fetchMyTime,
}));
vi.mock('../../api/datasets', () => ({ fetchDataset: api.fetchDataset }));
vi.mock('../../api/labels', () => ({ fetchLabels: api.fetchLabels }));
vi.mock('../../api/reviews', () => ({ listReviews: api.listReviews }));
vi.mock('../../api/agreement', () => ({ listAssignments: api.listAssignments }));
vi.mock('../../api/finalSet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/finalSet')>()),
  fetchFinalSet: api.fetchFinalSet,
}));
vi.mock('../../api/media', () => ({ hlsMasterUrl: () => '/hls/master.m3u8' }));
vi.mock('../../api/annotations', () => ({
  isStaleSave: () => false,
  saveAllAnnotations: api.saveAllAnnotations,
  listAnnotations: api.listAnnotations,
}));
vi.mock('../../api/workspaces', () => ({ fetchWorkspace: api.fetchWorkspace }));
vi.mock('../../api/scanMeasures', () => ({
  getScanMeasures: api.getScanMeasures,
  saveScanMeasures: api.saveScanMeasures,
}));
vi.mock('../../api/ai', () => ({ setAiBaseModel: () => {}, setAiWorkspaceId: () => {} }));
// What the AI service's stats say, read by the strip over the picture.
const { systemStats } = vi.hoisted(() => ({ systemStats: { training: false } }));
vi.mock('../../hooks/useSystemStats', () => ({ useSystemStats: () => systemStats }));
vi.mock('../../api/organizations', () => ({ fetchOrganizations: api.fetchOrganizations }));
vi.mock('../../hooks/useFinetuneSync', () => ({
  useFinetuneSync: () => {},
  refreshPairings: () => {},
}));
vi.mock('../../api/detection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/detection')>()),
  fetchSampleDetection: api.fetchSampleDetection,
}));

// Counts how often the player mounts, to detect a restart, and how often the
// header renders, to detect a re-render of the page.
const { playerStarts, headerRenders } = vi.hoisted(() => ({
  playerStarts: { count: 0, expected: undefined as boolean | undefined },
  headerRenders: { count: 0 },
}));
vi.mock('../../components/editor/VideoPlayer', async () => {
  const { useEffect } = await import('react');
  function VideoPlayerStandIn({ streamExpected }: { streamExpected?: boolean }) {
    playerStarts.expected = streamExpected;
    useEffect(() => {
      playerStarts.count += 1;
    }, []);
    return null;
  }
  return { default: VideoPlayerStandIn };
});
vi.mock('../../components/editor/AnnotationCanvas', () => ({ default: () => null }));
// The CT volume is not downloaded in these tests; a load error is set on the store instead.
vi.mock('../../components/editor/ScanViewer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../components/editor/ScanViewer')>()),
  default: () => null,
}));
vi.mock('../../components/editor/IssueDialog', () => ({ default: () => null }));
// Shows a Create clips button when the page passes onCreateClips, as the real toolbar does.
vi.mock('../../components/editor/EditorToolbar', () => ({
  default: ({ onCreateClips }: { onCreateClips?: () => void }) =>
    onCreateClips ? <button onClick={onCreateClips}>Create clips</button> : null,
}));
vi.mock('../../components/editor/CreateClipsDialog', () => ({
  default: ({ sample }: { sample: Sample }) => <div>Create clips of {sample.name}</div>,
}));
vi.mock('../../components/editor/EditorPlayerBar', () => ({ default: () => null }));
// The sidebar stand-in throws while `sidebarCrash.on` is set, as a panel with a bug would.
const { sidebarCrash } = vi.hoisted(() => ({ sidebarCrash: { on: false } }));
vi.mock('../../components/editor/EditorSidebar', () => ({
  default: () => {
    if (sidebarCrash.on) throw new Error('a bug in a panel');
    return <div>Sidebar</div>;
  },
}));
vi.mock('../../components/editor/FineTuneView', () => ({ default: () => null }));
vi.mock('../../components/editor/SystemStatsBar', () => ({ default: () => null }));
vi.mock('../../components/editor/DetectionPanel', () => ({
  default: ({
    unseenBoxes,
    onShowBoxes,
  }: {
    unseenBoxes: number | null;
    onShowBoxes: () => void;
  }) => (
    <div>
      <span data-testid="unseen-boxes">{unseenBoxes ?? ''}</span>
      <button onClick={onShowBoxes}>Save and show them</button>
    </div>
  ),
}));
vi.mock('../../components/editor/EditorHeaderBar', () => ({
  default: ({
    saveError,
    lastSaveTime,
    handleSave,
    setShowSampleModal,
  }: {
    saveError: string | null;
    lastSaveTime: Date | null;
    handleSave: () => Promise<boolean>;
    setShowSampleModal: (v: boolean) => void;
  }) => {
    headerRenders.count += 1;
    return (
      <div>
        <button onClick={() => void handleSave()}>Save</button>
        <button onClick={() => setShowSampleModal(true)}>Sample details</button>
        <span data-testid="save-error">{saveError ?? ''}</span>
        <span data-testid="saved-at">{lastSaveTime ? 'Saved' : ''}</span>
      </div>
    );
  },
}));

import AnnotationEditorPage from './AnnotationEditorPage';

const DATASET = {
  id: 'd1',
  workspace_id: 'ws1',
  name: 'Clips',
  video_filename: 'take1.mp4',
  fps: 30,
  frame_count: 600,
  width: 1920,
  height: 1080,
  video_status: 'ready',
  has_stream: true,
} as Dataset;

const NO_VIDEO = {
  ...DATASET,
  video_status: 'pending',
  has_stream: false,
  video_filename: null,
  frame_count: null,
  fps: null,
  width: null,
  height: null,
} as Dataset;

/** A first upload that is processed and then fails, so it never had a picture. */
const BROKEN_RUN = {
  ...NO_VIDEO,
  video_status: 'processing',
  video_filename: 'broken.mp4',
  video_version: 'v1',
} as Dataset;
const FAILED = { ...BROKEN_RUN, video_status: 'error', video_error: 'Not a video.' } as Dataset;
/** A good upload after the failed one, while it is processed and once it is ready. */
const GOOD_RUN = { ...BROKEN_RUN, video_filename: 'good.mp4', video_version: 'v2' } as Dataset;
const GOOD = { ...DATASET, video_filename: 'good.mp4', video_version: 'v2' } as Dataset;

/** A shape drawn on the page and not saved. */
const DRAWN = {
  id: 'new1',
  labelId: 'l1',
  labelName: 'Car',
  labelColor: '#0f0',
  frameNumber: 2,
  type: 'point',
  geometry: [[1, 1]],
  groupId: null,
  instanceId: null,
  source: 'manual',
  visible: true,
} as never;

function sample(over: Partial<Sample> = {}): Sample {
  return {
    id: 's1',
    dataset_id: 'd1',
    name: 'Sample One',
    sample_type: 'full_video',
    start_frame: 0,
    end_frame: null,
    keyframes: null,
    status: 'in_progress',
    assigned_to_id: null,
    reviewer_id: null,
    time_spent_seconds: 0,
    last_frame: 0,
    annotation_counts: {},
    issue_count: 0,
    assignments: [{ user_id: 'me', role: 'annotator', completed_at: null }],
    created_at: '2026-10-01T00:00:00Z',
    ...over,
  } as Sample;
}

let queryClient: QueryClient;

function renderEditor() {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(
    [{ path: '/editor/:sampleId', element: <AnnotationEditorPage /> }],
    { initialEntries: ['/editor/s1'] },
  );
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({
    status: 'authenticated',
    user: { id: 'me', full_name: 'Me', is_superuser: false } as never,
    lostUser: null,
  });
  useAnnotationStore.setState({ annotations: [], readOnly: false, isDirty: false });
  usePlaybackStore.setState({ pictureShown: true });
  api.fetchSample.mockResolvedValue(sample());
  api.fetchMyTime.mockResolvedValue({ seconds: 0, last_frame: 0 });
  api.fetchDataset.mockResolvedValue(DATASET);
  api.fetchLabels.mockResolvedValue([]);
  api.listReviews.mockResolvedValue([]);
  api.listAssignments.mockResolvedValue([{ user_id: 'me', role: 'annotator' }]);
  api.listAnnotations.mockResolvedValue([]);
  api.saveAllAnnotations.mockResolvedValue([]);
  api.fetchWorkspace.mockResolvedValue({ id: 'ws1', organization_id: 'o1', name: 'WS' });
  api.fetchOrganizations.mockResolvedValue([
    { id: 'o1', slug: 'org-a', name: 'Org', my_role: 'annotator' },
  ]);
  api.fetchSampleDetection.mockResolvedValue(null);
  api.getScanMeasures.mockResolvedValue([]);
  api.saveScanMeasures.mockResolvedValue([]);
});

/** Makes the dataset request return each given value in turn, letting the page process each one. */
async function datasetBecomes(...answers: Dataset[]) {
  for (const answer of answers) {
    api.fetchDataset.mockResolvedValue(answer);
    await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
    await flushPending();
  }
}

/** The page's current refetch interval for the dataset. */
function refetchEvery() {
  const query = queryClient.getQueryCache().find({ queryKey: ['dataset', 'd1'] })!;
  return (query.options as { refetchInterval: (q: unknown) => number | false }).refetchInterval(
    query,
  );
}

/** Draws a shape so that a save has something to send: a save with nothing to
 *  send makes no request (unless the last save failed). */
function drawSomething() {
  act(() =>
    useAnnotationStore.setState({
      annotations: [
        ...useAnnotationStore.getState().annotations,
        {
          id: `drawn-${useAnnotationStore.getState().annotations.length}`,
          labelId: 'l1',
          labelName: 'Car',
          labelColor: '#0f0',
          frameNumber: 2,
          type: 'point',
          geometry: [[1, 1]],
          groupId: null,
          instanceId: null,
          source: 'manual',
          visible: true,
        },
      ],
      isDirty: true,
    }),
  );
}

/** Opens the editor and waits until its saved annotations are loaded. */
async function openAndLoaded() {
  renderEditor();
  await screen.findByRole('button', { name: 'Save' });
  await waitFor(() => expect(api.listAnnotations).toHaveBeenCalled());
  await waitFor(() =>
    expect(screen.queryByText(/Loading saved annotations/)).not.toBeInTheDocument(),
  );
}

describe('the editor, when the sample cannot be opened', () => {
  it('says "Sample not found" for a 404, with a way back and no time counted', async () => {
    api.fetchSample.mockRejectedValue({ response: { status: 404 } });
    renderEditor();
    expect(await screen.findByText('Sample not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to My Assignments' })).toHaveAttribute(
      'href',
      '/assignments',
    );
    expect(api.fetchMyTime).not.toHaveBeenCalled();
  });

  it('says the server could not be reached, and Retry asks again', async () => {
    api.fetchSample.mockRejectedValueOnce(new Error('Network Error'));
    renderEditor();
    expect(await screen.findByText('The server could not be reached')).toBeInTheDocument();
    expect(screen.queryByText('Sample not found')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Save' })).toBeInTheDocument();
  });
});

describe('the editor, over an open sample', () => {
  it('tells an annotator their sample was sent back, with the open issues', async () => {
    api.fetchSample.mockResolvedValue(
      sample({ sent_back: { at: '2026-10-10T14:05:00Z', by_name: 'Rita' } }),
    );
    api.listReviews.mockResolvedValue([
      {
        id: 'r1',
        sample_id: 's1',
        frame_number: 3,
        region: null,
        created_by_id: 'rev',
        created_by_name: 'Rita',
        resolved: false,
        resolved_by_id: null,
        comments: [],
        created_at: '2026-10-10T14:00:00Z',
      },
    ]);
    renderEditor();
    expect(await screen.findByText(/Sent back for changes by Rita on/)).toHaveTextContent(
      /Open issues: 1\./,
    );
    expect(screen.getByRole('button', { name: 'Show the issues' })).toBeInTheDocument();
  });

  it('keeps the page and its work when a refresh says the access is gone', async () => {
    await openAndLoaded();
    api.fetchSample.mockRejectedValue({ response: { status: 403 } });
    await act(() => queryClient.invalidateQueries({ queryKey: ['sample', 's1'] }));
    expect(await screen.findByText(/You no longer have access to this sample/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  });

  // A refused dataset refresh triggers an immediate access check, so a user who
  // keeps working in one window learns about lost access without a focus
  // change or a refused save.
  it('checks the access at once when the dataset refresh is refused', async () => {
    await openAndLoaded();
    const asked = api.fetchSample.mock.calls.length;
    api.fetchSample.mockRejectedValue({ response: { status: 403 } });
    api.fetchDataset.mockRejectedValue({ response: { status: 403 } });
    await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
    expect(await screen.findByText(/You no longer have access to this sample/)).toBeInTheDocument();
    expect(api.fetchSample.mock.calls.length).toBeGreaterThan(asked);
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  });

  it('asks for the sample every minute while the page is open', async () => {
    await openAndLoaded();
    const query = queryClient.getQueryCache().find({ queryKey: ['sample', 's1'] })!;
    const every = (query.options as { refetchInterval: (q: typeof query) => number | false })
      .refetchInterval;
    expect(every(query)).toBe(60_000);
  });

  // Once the sample is deleted, the page stops its periodic refetches of the
  // sample, its dataset and the labels, which would all be refused.
  it('stops the periodic refreshes once the sample is gone', async () => {
    await openAndLoaded();
    api.fetchSample.mockRejectedValue({ response: { status: 404 } });
    await act(() => queryClient.invalidateQueries({ queryKey: ['sample', 's1'] }));
    await screen.findByText(/This sample no longer exists/);
    const cache = queryClient.getQueryCache();
    const sampleQuery = cache.find({ queryKey: ['sample', 's1'] })!;
    const every = (sampleQuery.options as { refetchInterval: (q: unknown) => number | false })
      .refetchInterval;
    expect(every(sampleQuery)).toBe(false);
    for (const key of [
      ['dataset', 'd1'],
      ['labels', 'ws1'],
    ]) {
      const q = cache.find({ queryKey: key })!;
      const interval = (
        q.options as { refetchInterval?: number | false | ((query: unknown) => number | false) }
      ).refetchInterval;
      expect(typeof interval === 'function' ? interval(q) : interval).toBe(false);
    }
  });

  // A video replaced between the page's periodic checks is detected by the
  // dataset fetch that runs before each save, so the shapes are not saved onto
  // the new pictures.
  it('asks for the video again before saving, and keeps the shapes if it was replaced', async () => {
    await openAndLoaded();
    act(() =>
      useAnnotationStore.setState({
        annotations: [
          {
            id: 'new1',
            labelId: 'l1',
            labelName: 'Car',
            labelColor: '#0f0',
            frameNumber: 2,
            type: 'point',
            geometry: [[1, 1]],
            groupId: null,
            instanceId: null,
            source: 'manual',
            visible: true,
          },
        ],
        isDirty: true,
      }),
    );
    api.fetchDataset.mockResolvedValue({ ...DATASET, video_filename: 'take2.mp4' });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('save-error')).toHaveTextContent(
        'Not saved: the video was replaced. Reload the page.',
      ),
    );
    expect(api.saveAllAnnotations).not.toHaveBeenCalled();
    expect(
      screen.getByText(/This sample's video was replaced since this page loaded it/),
    ).toBeInTheDocument();
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['new1']);
    expect(useAnnotationStore.getState().isDirty).toBe(true);
  });

  // A user who saves and leaves at once must not lose the work: the save
  // continues after the dataset fetch even though the page has unmounted.
  it('still sends a save when the page is left while it asks for the video', async () => {
    const view = renderEditor();
    await screen.findByRole('button', { name: 'Save' });
    await waitFor(() =>
      expect(screen.queryByText(/Loading saved annotations/)).not.toBeInTheDocument(),
    );
    act(() =>
      useAnnotationStore.setState({
        annotations: [
          {
            id: 'new1',
            labelId: 'l1',
            labelName: 'Car',
            labelColor: '#0f0',
            frameNumber: 2,
            type: 'point',
            geometry: [[1, 1]],
            groupId: null,
            instanceId: null,
            source: 'manual',
            visible: true,
          },
        ],
        isDirty: true,
      }),
    );
    let answer: (d: Dataset) => void = () => {};
    api.fetchDataset.mockReturnValue(new Promise<Dataset>((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    view.unmount();
    answer(DATASET);
    await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalled());
    expect((api.saveAllAnnotations.mock.calls[0]![1] as { id: string }[]).map((p) => p.id)).toEqual(
      ['new1'],
    );
  });

  // A save sends only what changed since the load, not the user's whole layer,
  // so a layer of more than 5,000 shapes (for example a detector's boxes) can
  // still be saved.
  it('sends only what changed, and names what was deleted', async () => {
    const row = (id: string, frame: number) => ({
      id,
      sample_id: 's1',
      label_id: 'l1',
      frame_number: frame,
      annotation_type: 'point' as const,
      geometry: { points: [[1, 1]] },
      source: 'manual' as const,
      created_by_id: 'me',
      created_at: '2026-11-01T00:00:00Z',
      updated_at: `2026-11-01T00:00:0${frame}Z`,
    });
    api.fetchLabels.mockResolvedValue([
      { id: 'l1', name: 'Car', color: '#0f0', workspace_id: 'ws1', label_type: 'shape' },
    ]);
    api.listAnnotations.mockResolvedValue([row('a', 1), row('b', 2), row('c', 3)]);
    await openAndLoaded();
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(3));
    act(() => {
      const store = useAnnotationStore.getState();
      useAnnotationStore.setState({
        annotations: [
          { ...store.annotations[0]!, frameNumber: 7 },
          store.annotations[1]!,
          { ...store.annotations[1]!, id: 'new1', frameNumber: 9, serverUpdatedAt: null },
        ],
        isDirty: true,
      });
    });
    api.saveAllAnnotations.mockResolvedValue([
      { ...row('a', 7), updated_at: '2026-11-02T00:00:00Z' },
      { ...row('n1', 9), updated_at: '2026-11-02T00:00:00Z' },
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
    const [, sent, known, options] = api.saveAllAnnotations.mock.calls[0]! as [
      string,
      { id: string; base_updated_at?: string }[],
      string[],
      { changesOnly?: boolean; knownVersions?: Record<string, string> },
    ];
    expect(sent.map((p) => p.id)).toEqual(['a', 'new1']);
    expect(sent[0]!.base_updated_at).toBe('2026-11-01T00:00:01Z');
    expect([...known].sort()).toEqual(['a', 'c']);
    expect(options.changesOnly).toBe(true);
    expect(options.knownVersions).toEqual({ c: '2026-11-01T00:00:03Z' });
    await waitFor(() => expect(useAnnotationStore.getState().isDirty).toBe(false));
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['a', 'b', 'n1']);
    // Saving again with nothing changed sends no request at all, so repeated
    // presses of Save stay within the server's per-minute request limit.
    const reads = api.fetchDataset.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await flushPending();
    expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1);
    expect(api.fetchDataset.mock.calls.length).toBe(reads);
    expect(useAnnotationStore.getState().isDirty).toBe(false);
  });

  // After a failed save, a save with nothing to send is still sent, because it
  // is how the page finds out that access is back.
  it('sends an empty save after a failed one, to learn whether it works again', async () => {
    await openAndLoaded();
    drawSomething();
    api.saveAllAnnotations.mockRejectedValueOnce({ response: { status: 500 } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByTestId('save-error')).not.toHaveTextContent(''));
    api.saveAllAnnotations.mockResolvedValue([]);
    act(() => useAnnotationStore.setState({ annotations: [], isDirty: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(2));
  });

  // If someone else takes over the final set while a save is in flight, its
  // rows are assigned to the new owner. That is not an edit, so the save must
  // not report "Edits made while saving are not saved yet".
  it('does not count a change of final-set owner during a save as an edit', async () => {
    await openAndLoaded();
    act(() =>
      useAnnotationStore.setState({
        annotations: [
          {
            id: 'final-1',
            labelId: 'l1',
            labelName: 'Car',
            labelColor: '#0f0',
            frameNumber: 1,
            type: 'point',
            geometry: [[2, 2]],
            groupId: null,
            instanceId: null,
            source: 'manual',
            visible: true,
            isFinal: true,
            createdById: 'me',
          },
        ],
      }),
    );
    drawSomething();
    api.saveAllAnnotations.mockImplementationOnce(
      async (_s: string, payloads: { id: string }[]) => {
        useAnnotationStore.getState().assignFinal('someone-else');
        return payloads.map((p) => ({ id: `srv-${p.id}`, created_by_id: 'me', updated_at: 't1' }));
      },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalled());
    await waitFor(() => expect(useAnnotationStore.getState().isDirty).toBe(false));
    expect(screen.getByTestId('save-error')).toHaveTextContent('');
  });

  describe('autosave', () => {
    const stored = async (_s: string, payloads: { id: string }[]) =>
      payloads.map((p) => ({ id: `srv-${p.id}`, created_by_id: 'me', updated_at: 't1' }));

    it('saves unsaved work two minutes after the first change', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await openAndLoaded();
        api.saveAllAnnotations.mockImplementation(stored);
        drawSomething();
        await act(() => vi.advanceTimersByTimeAsync(100_000));
        expect(api.saveAllAnnotations).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(25_000));
        await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(useAnnotationStore.getState().isDirty).toBe(false));
        expect(screen.getByTestId('saved-at')).toHaveTextContent('Saved');
        expect(screen.getByTestId('save-error')).toHaveTextContent('');
      } finally {
        vi.useRealTimers();
      }
    });

    // The Save button asks for a second save; an autosave sends them itself
    // two minutes later.
    it('says nothing of edits made while it ran, and sends them with the next one', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await openAndLoaded();
        api.saveAllAnnotations.mockImplementationOnce(
          async (s: string, payloads: { id: string }[]) => {
            drawSomething();
            return stored(s, payloads);
          },
        );
        api.saveAllAnnotations.mockImplementation(stored);
        drawSomething();
        await act(() => vi.advanceTimersByTimeAsync(125_000));
        await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
        await flushPending();
        expect(screen.getByTestId('save-error')).toHaveTextContent('');
        expect(useAnnotationStore.getState().isDirty).toBe(true);
        await act(() => vi.advanceTimersByTimeAsync(125_000));
        await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(useAnnotationStore.getState().isDirty).toBe(false));
      } finally {
        vi.useRealTimers();
      }
    });

    it('leaves the Save button its message about edits made while saving', async () => {
      await openAndLoaded();
      api.saveAllAnnotations.mockImplementationOnce(
        async (s: string, payloads: { id: string }[]) => {
          drawSomething();
          return stored(s, payloads);
        },
      );
      drawSomething();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(screen.getByTestId('save-error')).toHaveTextContent(
          'Edits made while saving are not saved yet. Save again.',
        ),
      );
    });

    it('shows why an autosave failed, like a save from the button', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await openAndLoaded();
        api.saveAllAnnotations.mockRejectedValueOnce({
          response: { status: 500, data: { detail: 'The database is not answering.' } },
        });
        drawSomething();
        await act(() => vi.advanceTimersByTimeAsync(125_000));
        await waitFor(() =>
          expect(screen.getByTestId('save-error')).toHaveTextContent(
            'The database is not answering.',
          ),
        );
        expect(useAnnotationStore.getState().isDirty).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not save a sample in review for its annotator', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        api.fetchSample.mockResolvedValue(sample({ status: 'review' }));
        await openAndLoaded();
        act(() => useAnnotationStore.setState({ readOnly: false }));
        drawSomething();
        await act(() => vi.advanceTimersByTimeAsync(250_000));
        await flushPending();
        expect(api.saveAllAnnotations).not.toHaveBeenCalled();
        expect(screen.getByTestId('save-error')).toHaveTextContent('');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('a save in several requests', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `new${i}`,
        labelId: 'l1',
        labelName: 'Car',
        labelColor: '#0f0',
        frameNumber: i % 50,
        type: 'point' as const,
        geometry: [[1, 1]] as [number, number][],
        groupId: null,
        instanceId: null,
        source: 'manual' as const,
        visible: true,
      }));
    const answers = (payloads: { id?: string; frame_number: number }[]) =>
      payloads.map((p, i) => ({
        id: `srv-${p.id ?? i}`,
        sample_id: 's1',
        label_id: 'l1',
        frame_number: p.frame_number,
        annotation_type: 'point',
        geometry: { points: [[1, 1]] },
        source: 'manual',
        created_by_id: 'me',
        created_at: '2026-11-05T00:00:00Z',
        updated_at: '2026-11-05T00:00:00Z',
      }));

    beforeEach(() => {
      api.fetchLabels.mockResolvedValue([
        { id: 'l1', name: 'Car', color: '#0f0', workspace_id: 'ws1', label_type: 'shape' },
      ]);
    });

    // Leaving the page during a save in several requests does not stop it after
    // the current request: every request is still sent.
    it('still sends the rest when the page is left during it', async () => {
      const view = renderEditor();
      await screen.findByRole('button', { name: 'Save' });
      await waitFor(() =>
        expect(screen.queryByText(/Loading saved annotations/)).not.toBeInTheDocument(),
      );
      act(() => useAnnotationStore.setState({ annotations: many(6000), isDirty: true }));
      let first: (rows: unknown[]) => void = () => {};
      api.saveAllAnnotations
        .mockImplementationOnce(() => new Promise((resolve) => (first = resolve)))
        .mockImplementation((_s: string, payloads: { frame_number: number }[]) =>
          Promise.resolve(answers(payloads)),
        );
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
      const sentFirst = api.saveAllAnnotations.mock.calls[0]![1] as { frame_number: number }[];
      view.unmount();
      first(answers(sentFirst));
      await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(2));
      expect(sentFirst).toHaveLength(5000);
      expect(api.saveAllAnnotations.mock.calls[1]![1]).toHaveLength(1000);
    });

    it('says how much is stored when a later request fails', async () => {
      await openAndLoaded();
      act(() => useAnnotationStore.setState({ annotations: many(6000), isDirty: true }));
      api.saveAllAnnotations
        .mockImplementationOnce((_s: string, payloads: { frame_number: number }[]) =>
          Promise.resolve(answers(payloads)),
        )
        .mockRejectedValueOnce({ response: { status: 400, data: { detail: 'Refused.' } } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      // In full in the strip under the header.
      await waitFor(() =>
        expect(
          screen
            .getAllByRole('alert')
            .some((a) =>
              /5,000 of 6,000 changes are saved; the rest are not\. Refused\./.test(
                a.textContent ?? '',
              ),
            ),
        ).toBe(true),
      );
      expect(useAnnotationStore.getState().isDirty).toBe(true);
    });
  });

  it('saves after asking for the video when it is the same one', async () => {
    await openAndLoaded();
    drawSomething();
    const asked = api.fetchDataset.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalled());
    expect(api.fetchDataset.mock.calls.length).toBe(asked + 1);
  });

  // A save that succeeds while the page shows access as lost means access is
  // back, so the strip is removed.
  it('takes the access strip down once a save shows the access is back', async () => {
    await openAndLoaded();
    api.fetchSample.mockRejectedValue({ response: { status: 403 } });
    await act(() => queryClient.invalidateQueries({ queryKey: ['sample', 's1'] }));
    expect(await screen.findByText(/You no longer have access to this sample/)).toBeInTheDocument();
    api.fetchSample.mockResolvedValue(sample());
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        screen.queryByText(/You no longer have access to this sample/),
      ).not.toBeInTheDocument(),
    );
  });

  // If the sample goes to review while the annotator works, the save is
  // refused with 409 and the page becomes read-only, keeping the unsaved
  // shapes visible.
  it('turns read-only, keeping the shapes, when a save says the sample went to review', async () => {
    await openAndLoaded();
    act(() =>
      useAnnotationStore.setState({
        annotations: [
          {
            id: 'new1',
            labelId: 'l1',
            labelName: 'Car',
            labelColor: '#0f0',
            frameNumber: 2,
            type: 'point',
            geometry: [[1, 1]],
            groupId: null,
            instanceId: null,
            source: 'manual',
            visible: true,
          },
        ],
        isDirty: true,
      }),
    );
    api.saveAllAnnotations.mockRejectedValue({
      response: {
        status: 409,
        data: { detail: 'This sample is under review and read-only for its annotators.' },
      },
    });
    api.fetchSample.mockResolvedValue(sample({ status: 'review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(/This sample is under review, so it is read-only for you/),
    ).toBeInTheDocument();
    expect(useAnnotationStore.getState().readOnly).toBe(true);
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['new1']);
  });

  // A sample deleted while open gets a full explanation, keeps the unsaved work
  // and stops saving.
  it('says the sample no longer exists, keeps the work and saves nothing more', async () => {
    await openAndLoaded();
    act(() =>
      useAnnotationStore.setState({
        annotations: [
          {
            id: 'new1',
            labelId: 'l1',
            labelName: 'Car',
            labelColor: '#0f0',
            frameNumber: 2,
            type: 'point',
            geometry: [[1, 1]],
            groupId: null,
            instanceId: null,
            source: 'manual',
            visible: true,
          },
        ],
        isDirty: true,
      }),
    );
    api.saveAllAnnotations.mockRejectedValue({
      response: { status: 404, data: { detail: 'Sample not found' } },
    });
    api.fetchSample.mockRejectedValue({ response: { status: 404 } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(
        'This sample no longer exists (it, its dataset or its organization was deleted). Your unsaved changes cannot be saved.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to My Assignments' })).toHaveAttribute(
      'href',
      '/assignments',
    );
    expect(useAnnotationStore.getState().readOnly).toBe(true);
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['new1']);
    api.saveAllAnnotations.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('save-error')).toHaveTextContent(
        'Not saved: this sample no longer exists.',
      ),
    );
    expect(api.saveAllAnnotations).not.toHaveBeenCalled();
  });

  it('stops saving once the video was replaced, and says so', async () => {
    await openAndLoaded();
    api.fetchDataset.mockResolvedValue({ ...DATASET, frame_count: 300 });
    await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
    expect(
      await screen.findByText(/This sample's video was replaced since this page loaded it/),
    ).toBeInTheDocument();
    // readOnly is set by an effect of the same change, so it can be applied
    // just after the notice appears.
    await waitFor(() => expect(useAnnotationStore.getState().readOnly).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('save-error')).toHaveTextContent(
        'Not saved: the video was replaced. Reload the page.',
      ),
    );
    expect(api.saveAllAnnotations).not.toHaveBeenCalled();
  });

  it('does not take a change of streaming quality for a new video', async () => {
    await openAndLoaded();
    api.fetchDataset.mockResolvedValue({ ...DATASET, stream_quality: '1080p' });
    await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
    await waitFor(() => expect(api.fetchDataset).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/video was replaced/)).not.toBeInTheDocument();
  });

  // Signing in again on the "Your session has ended" panel clears the save
  // error from the ended session at once, without waiting for the next save.
  it('clears the save error when the session resumes', async () => {
    api.saveAllAnnotations.mockRejectedValue({
      response: {
        status: 401,
        data: { detail: 'Token invalidated by password change', code: 'not_authenticated' },
      },
    });
    await openAndLoaded();
    drawSomething();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('save-error')).toHaveTextContent(
        'Your session could not be renewed. Sign in again to continue.',
      ),
    );
    act(() => useAuthStore.setState({ status: 'anonymous', lostUser: { id: 'me' } as never }));
    act(() => useAuthStore.setState({ status: 'authenticated', lostUser: null }));
    expect(screen.getByTestId('save-error')).toHaveTextContent('');
  });

  // A label deleted while the page is open stops being the active label, and
  // the user is warned about the shapes that use it, since the server refuses
  // to save them.
  it('stops drawing with a label deleted meanwhile, and names the shapes that use it', async () => {
    const car = { id: 'l1', name: 'Car', color: '#0f0', label_type: 'shape' };
    api.fetchLabels.mockResolvedValue([car]);
    useToastStore.setState({ toasts: [] });
    await openAndLoaded();
    act(() => useEditorUIStore.getState().setActiveLabel('l1', 'Car', '#0f0'));
    act(() =>
      useAnnotationStore.setState({
        annotations: [
          {
            id: 'new1',
            labelId: 'l1',
            labelName: 'Car',
            labelColor: '#0f0',
            frameNumber: 2,
            type: 'point',
            geometry: [[1, 1]],
            groupId: null,
            instanceId: null,
            source: 'manual',
            visible: true,
          },
        ],
      }),
    );
    api.fetchLabels.mockResolvedValue([]);
    await act(() => queryClient.invalidateQueries({ queryKey: ['labels', 'ws1'] }));
    await waitFor(() => expect(useEditorUIStore.getState().activeLabelId).toBeNull());
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      'The label "Car" was deleted from this workspace. 1 of your shapes uses it: delete it before saving, or ask a manager to add the label again.',
    ]);
  });

  // The labels are fetched every minute, so a deleted label is reported without
  // waiting for a save or a focus change.
  it('asks for the labels every minute, so a deleted one is announced', async () => {
    api.fetchLabels.mockResolvedValue([
      { id: 'l1', name: 'Car', color: '#0f0', label_type: 'shape' },
    ]);
    await openAndLoaded();
    const query = queryClient.getQueryCache().find({ queryKey: ['labels', 'ws1'] });
    expect((query?.options as { refetchInterval?: number }).refetchInterval).toBe(60_000);
  });

  it('announces a label deleted meanwhile within a minute, with no save or focus', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      api.fetchLabels.mockResolvedValue([
        { id: 'l1', name: 'Temp two', color: '#0f0', label_type: 'shape' },
      ]);
      useToastStore.setState({ toasts: [] });
      await openAndLoaded();
      act(() => useEditorUIStore.getState().setActiveLabel('l1', 'Temp two', '#0f0'));
      act(() =>
        useAnnotationStore.setState({
          annotations: [
            {
              id: 'new1',
              labelId: 'l1',
              labelName: 'Temp two',
              labelColor: '#0f0',
              frameNumber: 2,
              type: 'point',
              geometry: [[1, 1]],
              groupId: null,
              instanceId: null,
              source: 'manual',
              visible: true,
            },
          ],
        }),
      );
      api.fetchLabels.mockResolvedValue([]);
      await act(() => vi.advanceTimersByTimeAsync(61_000));
      await waitFor(() =>
        expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
          'The label "Temp two" was deleted from this workspace. 1 of your shapes uses it: delete it before saving, or ask a manager to add the label again.',
        ]),
      );
      expect(useEditorUIStore.getState().activeLabelId).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting and shows a notice when the first picture never comes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      usePlaybackStore.setState({ pictureShown: false });
      await openAndLoaded();
      expect(await screen.findByText(/^Loading frame \d+…$/)).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      expect(screen.getByText(/The video has not loaded/)).toBeInTheDocument();
      expect(useAnnotationStore.getState().readOnly).toBe(false);
      // The picture comes after all, and a later wait for one is timed from its own start.
      act(() => usePlaybackStore.setState({ pictureShown: true }));
      expect(screen.queryByText(/The video has not loaded/)).not.toBeInTheDocument();
      act(() => usePlaybackStore.setState({ pictureShown: false }));
      expect(screen.queryByText(/The video has not loaded/)).not.toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      expect(screen.getByText(/The video has not loaded/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  // When a CT scan fails to load, only its own error with Retry is shown; the
  // generic "has not loaded" notice does not also appear after 30 seconds.
  it("shows only the scan's own error when a CT scan fails to load", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      usePlaybackStore.setState({ pictureShown: false });
      api.fetchDataset.mockResolvedValue({
        ...DATASET,
        media_kind: 'ct',
        scan_meta: {
          version: 2,
          shape: [4, 2, 3],
          spacing: [0.7, 0.7, 2.5],
          origin: [0, 0, 100],
          orientation: 'LPI',
          direction: [1, 0, 0, 0, 1, 0, 0, 0, -1],
          hounsfield: true,
          modality: 'CT',
          description: null,
          window: { center: 40, width: 400 },
          presets: [],
          range: [-1000, 500],
          notes: [],
        },
      });
      await openAndLoaded();
      act(() => useScanStore.setState({ error: 'The scan could not be loaded (502).' }));
      expect(await screen.findByText('The scan could not be loaded (502).')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
      expect(screen.queryByText(/has not loaded/)).not.toBeInTheDocument();
      expect(screen.queryByText(/^Loading slice/)).not.toBeInTheDocument();
    } finally {
      useScanStore.getState().reset();
      vi.useRealTimers();
    }
  });

  // A browser with neither MediaSource nor native HLS cannot play the video at
  // all, so the page says so at once and suggests another browser rather than
  // a reload, which would not help. Drawing is not blocked.
  it('says at once that this browser cannot play the video, and blocks nothing', async () => {
    usePlaybackStore.setState({ pictureShown: false, cannotPlay: true });
    try {
      await openAndLoaded();
      expect(
        await screen.findByText(
          /^This browser cannot play the video\. Open the page in another browser/,
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Reload the page/)).not.toBeInTheDocument();
      // Firefox is not suggested because it is not supported.
      expect(screen.getByText(/such as Edge, Chrome or Safari\./)).toBeInTheDocument();
      expect(useAnnotationStore.getState().readOnly).toBe(false);
    } finally {
      usePlaybackStore.setState({ cannotPlay: false });
    }
  });

  it('shows a loading notice and blocks drawing until the first picture shows', async () => {
    usePlaybackStore.setState({ pictureShown: false });
    await openAndLoaded();
    expect(await screen.findByText(/^Loading frame \d+…$/)).toBeInTheDocument();
    expect(useAnnotationStore.getState().readOnly).toBe(true);
    act(() => usePlaybackStore.setState({ pictureShown: true }));
    await waitFor(() => expect(screen.queryByText(/^Loading frame/)).not.toBeInTheDocument());
    expect(useAnnotationStore.getState().readOnly).toBe(false);
  });

  // While the video has not shown the current frame yet (for example after a
  // slow seek), drawing is paused so that a shape is not drawn over the wrong
  // picture. Saving still works.
  it('pauses drawing, not saving, while the video has not shown the frame', async () => {
    await openAndLoaded();
    act(() =>
      usePlaybackStore.setState({
        currentFrame: 300,
        isSeeking: true,
        videoElement: { seeking: true, readyState: 1 } as unknown as HTMLVideoElement,
      }),
    );
    expect(
      await screen.findByText('Loading frame 300…', undefined, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(useAnnotationStore.getState().readOnly).toBe(true);
    expect(useAnnotationStore.getState().readOnlyMessage).toMatch(/^Loading frame 300/);
    drawSomething();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    // A save fetches the dataset first (the video may have been replaced), so
    // the wait has a longer timeout: a full test run on a busy machine is
    // slower than a single file.
    await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalled(), { timeout: 5000 });
    act(() => usePlaybackStore.setState({ isSeeking: false }));
    await waitFor(() => expect(screen.queryByText('Loading frame 300…')).not.toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(useAnnotationStore.getState().readOnly).toBe(false);
  });

  // A manager who annotates the sample counts as one of its annotators: once
  // the sample is in review or approved, the server refuses their writes like
  // anyone else's.
  it('locks a manager who annotates the sample once it is approved', async () => {
    api.fetchOrganizations.mockResolvedValue([
      { id: 'o1', slug: 'org-a', name: 'Org', my_role: 'manager' },
    ]);
    api.fetchSample.mockResolvedValue(sample({ status: 'approved' }));
    renderEditor();
    expect(
      await screen.findByText(/This sample is approved, so it is read-only for you/),
    ).toBeInTheDocument();
    expect(useAnnotationStore.getState().readOnlyMessage).toBe(
      'This sample is approved, so it is read-only for its annotators.',
    );
  });

  it('asks to start a pending sample in words, not status codes', async () => {
    api.fetchSample.mockResolvedValue(sample({ status: 'pending' }));
    renderEditor();
    expect(await screen.findByRole('dialog')).toHaveTextContent(
      'This sample is currently Pending. Would you like to change it to In Progress?',
    );
  });

  // While the status prompt is open, Space must not play the video behind it.
  it('keeps the editor shortcuts off while the status prompt is open', async () => {
    usePlaybackStore.setState({ isPlaying: false });
    api.fetchSample.mockResolvedValue(sample({ status: 'pending' }));
    renderEditor();
    await screen.findByRole('dialog');
    fireEvent.keyDown(window, { key: ' ' });
    expect(usePlaybackStore.getState().isPlaying).toBe(false);
  });

  it('closes the status prompt on Escape, like the other dialogs', async () => {
    api.fetchSample.mockResolvedValue(sample({ status: 'pending' }));
    renderEditor();
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    // Dispatched from the button the dialog focused, as a real key press would be.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  // When access is restored, the annotations are fetched again automatically:
  // their query still has the old 403 and would otherwise keep editing paused
  // until Retry.
  it('fetches the annotations again once the sample loads after a refusal', async () => {
    await openAndLoaded();
    api.fetchSample.mockRejectedValue({ response: { status: 403 } });
    api.listAnnotations.mockRejectedValue({ response: { status: 403 } });
    await act(() => queryClient.invalidateQueries({ queryKey: ['annotations', 's1'] }));
    await act(() => queryClient.invalidateQueries({ queryKey: ['sample', 's1'] }));
    expect(await screen.findByText(/You no longer have access to this sample/)).toBeInTheDocument();
    const asked = api.listAnnotations.mock.calls.length;
    api.fetchSample.mockResolvedValue(sample());
    api.listAnnotations.mockResolvedValue([]);
    await act(() => queryClient.invalidateQueries({ queryKey: ['sample', 's1'] }));
    await waitFor(() => expect(api.listAnnotations.mock.calls.length).toBeGreaterThan(asked));
    await waitFor(() =>
      expect(
        screen.queryByText(/You no longer have access to this sample/),
      ).not.toBeInTheDocument(),
    );
  });

  it('opens fully once assigned again, without a Retry of the annotations', async () => {
    api.fetchSample.mockRejectedValue({ response: { status: 403 } });
    api.listAnnotations.mockRejectedValue({ response: { status: 403 } });
    renderEditor();
    expect(await screen.findByText("You're not assigned to this sample")).toBeInTheDocument();
    api.fetchSample.mockResolvedValue(sample());
    api.listAnnotations.mockResolvedValue([]);
    // Fetched again, as happens every minute or on window focus.
    await act(() => queryClient.invalidateQueries({ queryKey: ['sample', 's1'] }));
    expect(await screen.findByRole('button', { name: 'Save' })).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.queryByText(/Loading saved annotations|could not be loaded/),
      ).not.toBeInTheDocument(),
    );
  });

  // A save error caused by an access refusal is cleared as soon as access is
  // back, without waiting for the next save.
  it('clears a refusal save error once the access is back', async () => {
    await openAndLoaded();
    drawSomething();
    api.saveAllAnnotations.mockRejectedValue({
      response: { status: 403, data: { detail: 'Not a member of this organization' } },
    });
    api.fetchSample.mockRejectedValue({ response: { status: 403 } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('save-error')).toHaveTextContent(
        'Not a member of this organization',
      ),
    );
    await screen.findByText(/You no longer have access to this sample/);
    api.fetchSample.mockResolvedValue(sample());
    await act(() => queryClient.invalidateQueries({ queryKey: ['sample', 's1'] }));
    await waitFor(() => expect(screen.getByTestId('save-error')).toHaveTextContent(''));
  });

  // A save refused because of a label fetches the labels again at once, so a
  // deleted label stops being offered.
  it.each(['label_gone', 'label_kind_changed'])(
    'reads the labels again when a save is refused for a label (%s)',
    async (code) => {
      await openAndLoaded();
      drawSomething();
      const asked = api.fetchLabels.mock.calls.length;
      api.saveAllAnnotations.mockRejectedValue({
        response: {
          status: 400,
          data: { detail: 'One of your shapes uses a label that is not in this workspace.', code },
        },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.fetchLabels.mock.calls.length).toBeGreaterThan(asked));
    },
  );

  // The code decides, not the words: a refusal that only mentions a label is
  // about something else.
  it('does not read the labels again for a refusal that only mentions a label', async () => {
    await openAndLoaded();
    drawSomething();
    api.saveAllAnnotations.mockRejectedValue({
      response: { status: 400, data: { detail: 'The label text is too long.' } },
    });
    const asked = api.fetchLabels.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByTestId('save-error')).not.toHaveTextContent(''));
    await flushPending();
    expect(api.fetchLabels.mock.calls.length).toBe(asked);
  });

  // A shape whose label the workspace no longer has is not sent: the server
  // would refuse the whole save. The page says which, in plain words.
  it('names the label of a shape the workspace no longer has, and sends nothing', async () => {
    api.fetchLabels.mockResolvedValue([
      { id: 'l2', name: 'Tool', color: '#00f', workspace_id: 'ws1', label_type: 'shape' },
    ]);
    await openAndLoaded();
    drawSomething();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('save-error')).toHaveTextContent(
        '1 annotation has a label this workspace does not have (Car). Delete or relabel it, then save.',
      ),
    );
    expect(api.saveAllAnnotations).not.toHaveBeenCalled();
  });

  // If the review starts while the status prompt is open, "Start Working"
  // checks the sample again first and explains why it can no longer start,
  // instead of sending a request the server would refuse.
  it('asks again before starting from the prompt, and says why it no longer can', async () => {
    let status: Sample['status'] = 'pending';
    api.fetchSample.mockImplementation(async () => sample({ status }));
    renderEditor();
    await screen.findByRole('dialog');
    await waitFor(() => expect(api.fetchSample.mock.calls.length).toBeGreaterThanOrEqual(2));
    useToastStore.setState({ toasts: [] });
    status = 'review';
    fireEvent.click(screen.getByRole('button', { name: 'Start Working' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(
      useToastStore
        .getState()
        .toasts.map((t) => t.message)
        .join(' '),
    ).toMatch(/This sample is now .+, so (its status was not changed|there is nothing to start)\./);
    expect(api.updateSampleStatus).not.toHaveBeenCalled();
  });

  it('says so when the person was unassigned while the prompt was open', async () => {
    api.fetchSample.mockResolvedValue(sample({ status: 'pending' }));
    renderEditor();
    await screen.findByRole('dialog');
    await waitFor(() => expect(api.listAssignments.mock.calls.length).toBeGreaterThanOrEqual(2));
    useToastStore.setState({ toasts: [] });
    api.listAssignments.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: 'Start Working' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(
      useToastStore
        .getState()
        .toasts.map((t) => t.message)
        .join(' '),
    ).toMatch(/You are no longer assigned to this sample/);
    expect(api.updateSampleStatus).not.toHaveBeenCalled();
  });

  // Approving an empty final set while the annotators drew shapes asks for
  // confirmation first.
  it('asks before approving when the final set is empty while the annotators drew', async () => {
    api.listAssignments.mockResolvedValue([{ user_id: 'me', role: 'reviewer' }]);
    api.fetchSample.mockResolvedValue(
      sample({ status: 'review', assignments: [{ user_id: 'me', role: 'reviewer' }] as never }),
    );
    api.fetchFinalSet.mockResolvedValue({
      rule: 'majority',
      sample_rule: null,
      workspace_rule: 'majority',
      built: true,
      built_at: '2026-10-11T10:00:00Z',
      built_rule: 'majority',
      stale: false,
      final_shapes: 0,
      final_events: 0,
      final_texts: 0,
      tracked_left: 0,
      holder_id: 'me',
      holder_name: 'Me',
      annotators: [{ id: 'a1', full_name: 'Ann', annotations: 180 }],
    });
    api.updateSampleStatus.mockResolvedValue(sample({ status: 'approved' }));
    await openAndLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Sample details' }));
    fireEvent.click(await screen.findByRole('button', { name: /Approve/ }));
    expect(
      await screen.findByText(
        "The final set is empty: nothing reached the rule's threshold. Approve anyway?",
      ),
    ).toBeInTheDocument();
    expect(api.updateSampleStatus).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Approve anyway' }));
    await waitFor(() => expect(api.updateSampleStatus).toHaveBeenCalledWith('s1', 'approved'));
  });

  // On a sample with no annotator assigned, the final set is built from the
  // work of whoever annotated it, so a save of the manager's own work fetches
  // the final set again. With an annotator assigned, the final set is built
  // from their work alone, and a save of other work does not fetch it again.
  describe('the final set after a save, fetched again only when it changes', () => {
    const NOT_BUILT = {
      rule: 'majority',
      sample_rule: null,
      workspace_rule: 'majority',
      built: false,
      built_at: null,
      built_rule: null,
      stale: false,
      final_shapes: 0,
      final_events: 0,
      final_texts: 0,
      tracked_left: 0,
      holder_id: null,
      holder_name: null,
      annotators: [],
    };
    beforeEach(() => {
      api.fetchOrganizations.mockResolvedValue([
        { id: 'o1', slug: 'org-a', name: 'Org', my_role: 'owner' },
      ]);
      api.fetchFinalSet.mockResolvedValue(NOT_BUILT);
    });

    it("with no annotator assigned, after a save of the reviewer's own work", async () => {
      const reviewing = [{ user_id: 'me', role: 'reviewer', completed_at: null }];
      api.fetchSample.mockResolvedValue(sample({ assignments: reviewing as never }));
      api.listAssignments.mockResolvedValue([{ user_id: 'me', role: 'reviewer' }]);
      await openAndLoaded();
      await waitFor(() => expect(api.fetchFinalSet).toHaveBeenCalledTimes(1));
      drawSomething();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(api.fetchFinalSet).toHaveBeenCalledTimes(2));
    });

    it('not when an annotator is assigned, whose work alone it is built from', async () => {
      const assigned = [
        { user_id: 'a1', role: 'annotator', completed_at: null },
        { user_id: 'me', role: 'reviewer', completed_at: null },
      ];
      api.fetchSample.mockResolvedValue(sample({ assignments: assigned as never }));
      api.listAssignments.mockResolvedValue([
        { user_id: 'a1', role: 'annotator' },
        { user_id: 'me', role: 'reviewer' },
      ]);
      await openAndLoaded();
      await waitFor(() => expect(api.fetchFinalSet).toHaveBeenCalledTimes(1));
      drawSomething();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
      await flushPending();
      expect(api.fetchFinalSet).toHaveBeenCalledTimes(1);
    });

    // The final set is the reviewer's: for an owner who does not review the
    // sample the editor does not ask for it (and the sidebar, given no final
    // set, shows no Final tab: EditorSidebar.test).
    it('is not asked for by an owner who does not review the sample', async () => {
      const assigned = [{ user_id: 'a1', role: 'annotator', completed_at: null }];
      api.fetchSample.mockResolvedValue(sample({ assignments: assigned as never }));
      api.listAssignments.mockResolvedValue([{ user_id: 'a1', role: 'annotator' }]);
      await openAndLoaded();
      await flushPending();
      expect(api.fetchFinalSet).not.toHaveBeenCalled();
    });
  });

  // A sample opened while its video is processing shows a notice and blocks
  // drawing, and the player restarts once the stream is ready.
  it('says the video is processing, draws nothing, and starts the player once ready', async () => {
    usePlaybackStore.setState({ pictureShown: false });
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      video_status: 'processing',
      has_stream: false,
    });
    renderEditor();
    expect(
      await screen.findByText(
        'This video is still being processed: the picture appears here when it is ready.',
      ),
    ).toBeInTheDocument();
    await waitFor(() => expect(useAnnotationStore.getState().readOnly).toBe(true));
    expect(useAnnotationStore.getState().readOnlyMessage).toBe(
      'This video is still being processed: the picture appears here when it is ready.',
    );
    expect(refetchEvery()).toBe(10_000);
    expect(playerStarts.expected).toBe(true);
    const starts = playerStarts.count;
    api.fetchDataset.mockResolvedValue(DATASET);
    await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
    await waitFor(() => expect(playerStarts.count).toBe(starts + 1));
    // The video is ready but no picture is shown yet, so drawing stays
    // blocked: a shape drawn now would have no picture under it.
    await waitFor(() =>
      expect(screen.queryByText(/This video is still being processed/)).not.toBeInTheDocument(),
    );
    expect(useAnnotationStore.getState()).toMatchObject({
      readOnly: true,
      readOnlyMessage: `Loading frame ${usePlaybackStore.getState().currentFrame}… Drawing resumes once it shows.`,
    });
    // The player shows the sample's frame.
    act(() => usePlaybackStore.setState({ pictureShown: true }));
    await waitFor(() => expect(useAnnotationStore.getState().readOnly).toBe(false));
    // The end of processing does not count as a replacement of the video.
    expect(screen.queryByText(/video was replaced/)).not.toBeInTheDocument();
  });

  // A quality change keeps the frames where they are and the server accepts
  // saves meanwhile, so it neither locks the editor nor restarts the player.
  // While it waits in the queue, the same job has the status "uploading".
  it.each(['processing', 'uploading'])(
    'goes on working through a quality change that is %s',
    async (video_status) => {
      await openAndLoaded();
      const starts = playerStarts.count;
      api.fetchDataset.mockResolvedValue({
        ...DATASET,
        video_status,
        stream_quality: '1080p',
        source_fps: 30,
        target_fps: null,
      });
      await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
      await waitFor(() => expect(api.fetchDataset).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(refetchEvery()).toBe(10_000));
      expect(screen.queryByText(/still being processed|re-timed/)).not.toBeInTheDocument();
      expect(useAnnotationStore.getState().readOnly).toBe(false);
      act(() => useAnnotationStore.setState({ annotations: [DRAWN], isDirty: true }));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
      api.fetchDataset.mockResolvedValue({ ...DATASET, stream_quality: '1080p' });
      await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
      expect(playerStarts.count).toBe(starts);
    },
  );

  it('locks while a new upload is waiting, with no stream left', async () => {
    await openAndLoaded();
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      video_status: 'uploading',
      has_stream: false,
    });
    await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
    expect(await screen.findByText(/still being processed/)).toBeInTheDocument();
    await waitFor(() => expect(useAnnotationStore.getState().readOnly).toBe(true));
  });

  it.each(['processing', 'uploading'])('locks while frames are re-timed (%s)', async (status) => {
    await openAndLoaded();
    expect(refetchEvery()).toBe(60_000);
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      video_status: status,
      source_fps: 30,
      target_fps: 15,
    });
    await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
    const message =
      "This dataset's video is being re-timed to another frame rate. Annotations, and issues pinned to a frame, can be saved once it is ready.";
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(useAnnotationStore.getState().readOnly).toBe(true);
    expect(useAnnotationStore.getState().readOnlyMessage).toBe(message);
    expect(refetchEvery()).toBe(10_000);
  });

  // When processing failed and there is no stream, the page shows the error
  // and blocks drawing, since there is no picture to draw on.
  it('says the video could not be processed, and draws nothing', async () => {
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      video_status: 'error',
      has_stream: false,
      video_error: 'The file has no video track.',
    });
    renderEditor();
    const message =
      'This video could not be processed: The file has no video track. A manager can upload it again.';
    expect(await screen.findByText(message)).toBeInTheDocument();
    await waitFor(() => expect(useAnnotationStore.getState().readOnly).toBe(true));
    expect(useAnnotationStore.getState().readOnlyMessage).toBe(message);
  });

  // Shapes drawn on a dataset with no video must not be saved onto a video
  // uploaded in the meantime.
  it('keeps shapes drawn with no video out of a video uploaded meanwhile', async () => {
    api.fetchDataset.mockResolvedValue(NO_VIDEO);
    await openAndLoaded();
    act(() => useAnnotationStore.setState({ annotations: [DRAWN], isDirty: true }));
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      video_status: 'processing',
      has_stream: false,
    });
    await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
    expect(
      await screen.findByText(/A video was uploaded to this dataset after this page opened/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('save-error')).toHaveTextContent(
        'Not saved: a video was uploaded meanwhile. Reload the page.',
      ),
    );
    expect(api.saveAllAnnotations).not.toHaveBeenCalled();
  });

  // Even before a dataset refresh reports the new video, the dataset fetch that
  // runs before each save detects it and the save is refused.
  it('refuses at save time shapes drawn before a video that arrived meanwhile', async () => {
    api.fetchDataset.mockResolvedValue(NO_VIDEO);
    await openAndLoaded();
    act(() => useAnnotationStore.setState({ annotations: [DRAWN], isDirty: true }));
    // The page has not fetched the dataset again yet; only the fetch that runs
    // before the save detects the new video.
    api.fetchDataset.mockResolvedValue(DATASET);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('save-error')).toHaveTextContent(
        'Not saved: a video was uploaded meanwhile. Reload the page.',
      ),
    );
    expect(api.saveAllAnnotations).not.toHaveBeenCalled();
    expect(
      screen.getByText(/A video was uploaded to this dataset after this page opened/),
    ).toBeInTheDocument();
  });

  it('uses a newly arrived video directly when nothing is unsaved', async () => {
    usePlaybackStore.setState({ pictureShown: false });
    api.fetchDataset.mockResolvedValue(NO_VIDEO);
    await openAndLoaded();
    const starts = playerStarts.count;
    api.fetchDataset.mockResolvedValue(DATASET);
    await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
    await waitFor(() => expect(playerStarts.count).toBe(starts + 1));
    expect(screen.queryByText(/after this page opened/)).not.toBeInTheDocument();
    expect(screen.queryByText(/video was replaced/)).not.toBeInTheDocument();
    // Drawing waits only for the first picture.
    await waitFor(() => expect(useAnnotationStore.getState().readOnly).toBe(true));
    act(() => usePlaybackStore.setState({ pictureShown: true }));
    await waitFor(() => expect(useAnnotationStore.getState().readOnly).toBe(false));
    // What is drawn on the video from here on is saved.
    act(() => useAnnotationStore.setState({ annotations: [DRAWN], isDirty: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
  });

  // A failed video never had a picture to draw on, so it counts as no video:
  // with nothing unsaved, a good upload after it is used directly, without a
  // banner or a lock.
  it.each([
    ['with no video', [NO_VIDEO, BROKEN_RUN, FAILED]],
    ['while the upload that fails is processed', [BROKEN_RUN, FAILED]],
    ['on the failed video', [FAILED]],
  ] as const)(
    'switches to a good upload after a failed one, opened %s',
    async (_, [first, ...rest]) => {
      api.fetchDataset.mockResolvedValue(first);
      await openAndLoaded();
      await datasetBecomes(...rest, GOOD_RUN);
      const starts = playerStarts.count;
      await datasetBecomes(GOOD);
      await waitFor(() => expect(playerStarts.count).toBe(starts + 1));
      expect(screen.queryByRole('button', { name: 'Reload' })).not.toBeInTheDocument();
      act(() => usePlaybackStore.setState({ pictureShown: true }));
      await waitFor(() => expect(useAnnotationStore.getState().readOnly).toBe(false));
      act(() => useAnnotationStore.setState({ annotations: [DRAWN], isDirty: true }));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
    },
  );

  it('keeps shapes drawn with no video off a good upload after a failed one', async () => {
    api.fetchDataset.mockResolvedValue(NO_VIDEO);
    await openAndLoaded();
    act(() => useAnnotationStore.setState({ annotations: [DRAWN], isDirty: true }));
    await datasetBecomes(BROKEN_RUN, FAILED, GOOD_RUN, GOOD);
    const banner = await screen.findByText(/after this page opened/);
    await waitFor(() => expect(banner).toHaveTextContent(/Reload to work on the video\.$/));
    expect(banner).toHaveTextContent('drawn with no picture under them');
    expect(banner).not.toHaveTextContent('old video');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('save-error')).toHaveTextContent(
        'Not saved: a video was uploaded meanwhile. Reload the page.',
      ),
    );
    expect(api.saveAllAnnotations).not.toHaveBeenCalled();
  });

  it('says shapes on a failed video had no picture, should any be unsaved', async () => {
    api.fetchDataset.mockResolvedValue(FAILED);
    await openAndLoaded();
    act(() => useAnnotationStore.setState({ annotations: [DRAWN], isDirty: true }));
    await datasetBecomes(GOOD);
    expect(await screen.findByText(/drawn with no picture under them/)).toBeInTheDocument();
  });

  // Once a video has had a picture on the page, a new video is a real replacement.
  it('still detects a replaced video once one has had a picture here', async () => {
    api.fetchDataset.mockResolvedValue(NO_VIDEO);
    await openAndLoaded();
    await datasetBecomes(GOOD, { ...GOOD, video_filename: 'third.mp4', video_version: 'v3' });
    expect(await screen.findByText(/video was replaced since/)).toBeInTheDocument();
  });

  it('still detects a replaced video after a failed run that kept its stream', async () => {
    api.fetchDataset.mockResolvedValue({ ...DATASET, video_version: 'v1' });
    await openAndLoaded();
    await datasetBecomes({ ...DATASET, video_version: 'v1', video_status: 'error' }, GOOD);
    expect(await screen.findByText(/video was replaced since/)).toBeInTheDocument();
  });

  // With nothing unsaved, the banner only says what happened to the video and
  // does not mention unsaved shapes.
  it.each([
    [
      'replaced',
      { ...DATASET, video_filename: 'take2.mp4' },
      "This sample's video was replaced since this page loaded it. Reload to work on the new video.",
    ],
    [
      'retimed',
      { ...DATASET, fps: 15, frame_count: 300 },
      "This dataset's video was re-timed to another frame rate since this page loaded it. Reload to work on the new frames.",
    ],
  ] as const)('with nothing unsaved, says only what happened (%s)', async (_, now, text) => {
    await openAndLoaded();
    await datasetBecomes(now);
    expect(await screen.findByText(text)).toBeInTheDocument();
    await waitFor(() => expect(useAnnotationStore.getState().readOnly).toBe(true));
  });

  it('describes a re-timed video as re-timed in every message', async () => {
    await openAndLoaded();
    act(() => useAnnotationStore.setState({ annotations: [DRAWN], isDirty: true }));
    await datasetBecomes({ ...DATASET, fps: 15, frame_count: 300 });
    expect(await screen.findByText(/drawn on the old frames/)).toBeInTheDocument();
    await waitFor(() =>
      expect(useAnnotationStore.getState().readOnlyMessage).toBe(
        "This dataset's video was re-timed to another frame rate. Reload the page to work on it.",
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('save-error')).toHaveTextContent(
        'Not saved: the video was re-timed to another frame rate. Reload the page.',
      ),
    );
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(ask).toHaveBeenCalledWith(expect.stringContaining('drawn on the old frames'));
    ask.mockRestore();
  });

  it('does not offer work on a video that failed', async () => {
    api.fetchDataset.mockResolvedValue(NO_VIDEO);
    await openAndLoaded();
    act(() => useAnnotationStore.setState({ annotations: [DRAWN], isDirty: true }));
    api.fetchDataset.mockResolvedValue({ ...NO_VIDEO, video_status: 'error' });
    await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
    const banner = await screen.findByText(/after this page opened/);
    expect(banner).toHaveTextContent(/cannot be saved onto it\.$/);
    expect(banner).not.toHaveTextContent('Reload to work');
  });

  it('keeps a dataset with no video uploaded drawable', async () => {
    api.fetchDataset.mockResolvedValue(NO_VIDEO);
    await openAndLoaded();
    expect(useAnnotationStore.getState().readOnly).toBe(false);
    expect(screen.queryByText(/still being processed/)).not.toBeInTheDocument();
    // There is nothing to load, so the player does not expect a stream. The
    // page fetches the dataset every ten seconds, so a video uploaded in the
    // meantime is picked up soon.
    expect(playerStarts.expected).toBe(false);
    expect(refetchEvery()).toBe(10_000);
  });
});

describe('the editor, when a detection run ends', () => {
  const going = {
    id: 'run1',
    sample_id: 's1',
    created_by_id: 'me',
    status: 'running',
    model_id: 'm1',
    model_name: 'Street',
    classes: [{ class: 0, label_id: 'l1' }],
    start_frame: 0,
    end_frame: 599,
    step: 1,
    confidence: 0.5,
    frontier: 99,
    frames_total: 600,
    frames_done: 100,
    boxes: 3,
    seconds_detecting: 5,
    stop_requested: false,
    error: null,
    waiting_for: null,
    created_at: '2026-11-04T00:00:00Z',
    started_at: null,
    finished_at: null,
  };
  const done = { ...going, status: 'done', frames_done: 600, boxes: 7 };
  const box = {
    id: 'b1',
    sample_id: 's1',
    label_id: 'l1',
    frame_number: 4,
    annotation_type: 'bounding_box' as const,
    geometry: { x: 1, y: 1, width: 5, height: 5 },
    source: 'detected' as const,
    confidence: 0.9,
    created_by_id: 'me',
    created_at: '2026-11-04T00:00:00Z',
    updated_at: '2026-11-04T00:00:00Z',
  };

  beforeEach(() => {
    api.fetchLabels.mockResolvedValue([
      { id: 'l1', name: 'Car', color: '#0f0', workspace_id: 'ws1', label_type: 'shape' },
    ]);
    api.fetchSampleDetection.mockResolvedValue(going);
  });

  /** Lets the page see the run in progress, then makes the server report it as finished. */
  async function runEnds() {
    await waitFor(() => expect(api.fetchSampleDetection).toHaveBeenCalled());
    await flushPending();
    api.fetchSampleDetection.mockResolvedValue(done);
    await act(() => queryClient.invalidateQueries({ queryKey: ['detection', 's1'] }));
    await flushPending();
  }

  it('loads the boxes at once when nothing is unsaved', async () => {
    await openAndLoaded();
    const loads = api.listAnnotations.mock.calls.length;
    api.listAnnotations.mockResolvedValue([box]);
    await runEnds();
    await waitFor(() => expect(api.listAnnotations.mock.calls.length).toBeGreaterThan(loads));
    await waitFor(() =>
      expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['b1']),
    );
  });

  it('keeps unsaved work, says the boxes wait for a save, and loads them after it', async () => {
    await openAndLoaded();
    act(() => {
      useAnnotationStore.setState({ annotations: [DRAWN], isDirty: true });
      useEditorUIStore.setState({ workspaceMode: 'standard', detectionOpen: true });
    });
    const loads = api.listAnnotations.mock.calls.length;
    await runEnds();
    expect(await screen.findByTestId('unseen-boxes')).toHaveTextContent('7');
    expect(api.listAnnotations.mock.calls.length).toBe(loads);
    expect(useAnnotationStore.getState().annotations).toEqual([DRAWN]);

    api.listAnnotations.mockResolvedValue([box]);
    fireEvent.click(screen.getByRole('button', { name: 'Save and show them' }));
    await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['b1']),
    );
    expect(screen.getByTestId('unseen-boxes')).toHaveTextContent('');
  });
});

describe('leaving the editor', () => {
  function renderWithElsewhere() {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(
      [
        { path: '/editor/:sampleId', element: <AnnotationEditorPage /> },
        { path: '/assignments', element: <div>My Assignments page</div> },
      ],
      { initialEntries: ['/editor/s1'] },
    );
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    return router;
  }

  // Leaving the editor stops a running Propagate, so the user is asked first.
  it('asks first while a Propagate is running, as for unsaved work', async () => {
    const router = renderWithElsewhere();
    await screen.findByRole('button', { name: 'Save' });
    act(() => useEditorUIStore.setState({ propagationRunning: true }));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await act(async () => {
      // A navigation that proceeds fails in jsdom (its AbortSignal is not the
      // one fetch expects); only whether the user was asked matters here.
      await router.navigate('/assignments').catch(() => {});
    });
    expect(confirm).toHaveBeenCalledWith(
      'Propagate is still running. Leaving stops it. Leave anyway?',
    );
    expect(screen.queryByText('My Assignments page')).not.toBeInTheDocument();
    // Closing or reloading the tab also asks first.
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    confirm.mockRestore();
    act(() => useEditorUIStore.setState({ propagationRunning: false }));
  });
});

describe('the "Drawing" badge', () => {
  // The badge is hidden with the Select tool and in Events mode.
  it('shows only while a drawing tool is active', async () => {
    await openAndLoaded();
    act(() =>
      useEditorUIStore.setState({
        workspaceMode: 'standard',
        activeTool: 'rectangle',
        activeLabelId: 'l1',
        activeLabelName: 'Tool',
        activeLabelColor: '#f00',
      }),
    );
    expect(screen.getByText('Drawing: Tool')).toBeInTheDocument();
    act(() => useEditorUIStore.setState({ activeTool: 'select' }));
    expect(screen.queryByText(/Drawing:/)).not.toBeInTheDocument();
    act(() =>
      useEditorUIStore.setState({
        workspaceMode: 'events',
        activeTool: 'select',
        activeLabelName: 'Incision',
      }),
    );
    expect(screen.queryByText(/Drawing:/)).not.toBeInTheDocument();
    act(() =>
      useEditorUIStore.setState({
        workspaceMode: 'standard',
        activeTool: 'select',
        activeLabelId: null,
      }),
    );
  });
});

describe('the label prompt', () => {
  // The prompt names the tool as the toolbar does ("AI Segment"), not by its
  // internal id (ai_tools).
  it('names the tool as the toolbar does', async () => {
    useEditorUIStore.setState({ workspaceMode: 'standard', activeTool: 'select' });
    await openAndLoaded();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', bubbles: true }));
    });
    expect(screen.getByText(/for AI Segment/)).toBeInTheDocument();
    expect(screen.queryByText(/ai_tools/)).not.toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
  });
});

describe('AI Segment while a model is being trained', () => {
  const press = (key: string) =>
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });

  // A training waits for the people using AI (the AI service pauses it), so the editor no
  // longer says anything about it.
  it('is picked with its keys and left with Escape, with nothing said about the training', async () => {
    api.fetchLabels.mockResolvedValue([
      { id: 'l1', name: 'Car', color: '#0f0', workspace_id: 'ws1', label_type: 'shape' },
    ]);
    systemStats.training = true;
    try {
      useEditorUIStore.setState({ workspaceMode: 'standard', activeTool: 'select' });
      await openAndLoaded();
      // 3 picks AI Segment, then 1 its label.
      press('3');
      press('1');
      expect(useEditorUIStore.getState().activeTool).toBe('ai_tools');
      expect(screen.getByText('AI Segment (SAM2)')).toBeInTheDocument();
      expect(screen.queryByText(/being trained|slower/)).not.toBeInTheDocument();
      press('Escape');
      expect(useEditorUIStore.getState().activeTool).toBe('select');
    } finally {
      systemStats.training = false;
    }
  });
});

describe('the keyboard shortcut list', () => {
  it('opens and closes on F1 and on ?', async () => {
    await openAndLoaded();
    const press = (key: string) =>
      act(() => {
        // Dispatched from the focused element, as a real key press would be.
        fireEvent.keyDown(document.activeElement ?? document.body, { key });
      });
    for (const key of ['F1', '?']) {
      press(key);
      expect(screen.getByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeInTheDocument();
      press(key);
      expect(screen.queryByRole('dialog', { name: 'Keyboard Shortcuts' })).not.toBeInTheDocument();
    }
  });
});

describe('where a sample opens', () => {
  // A sample reopened in the same tab opens on the frame where the user left it
  // (88, from the fresh fetch), not on the frame in the copy cached from the
  // earlier visit (70).
  it('opens on the last frame from the fresh sample, not from the cached copy', async () => {
    let answer: (s: Sample) => void = () => {};
    api.fetchSample.mockImplementation(() => new Promise<Sample>((r) => (answer = r)));
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['sample', 's1'], sample({ last_frame: 70 }));
    const router = createMemoryRouter(
      [{ path: '/editor/:sampleId', element: <AnnotationEditorPage /> }],
      { initialEntries: ['/editor/s1'] },
    );
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('button', { name: 'Save' });
    act(() => answer(sample({ last_frame: 88 })));
    await flushPending();
    await waitFor(() => expect(usePlaybackStore.getState().currentFrame).toBe(88));
  });
});

describe("the browser tab's title", () => {
  it('names the sample and its dataset, as other pages name theirs', async () => {
    await openAndLoaded();
    await waitFor(() => expect(document.title).toBe('Sample One - Clips - Annotate HQ'));
  });
});

describe('Re-open Review in the Sample panel', () => {
  const FINAL = {
    rule: 'majority',
    sample_rule: null,
    workspace_rule: 'majority',
    built: true,
    built_at: '2026-10-11T10:00:00Z',
    built_rule: 'majority',
    stale: false,
    final_shapes: 3,
    final_events: 0,
    final_texts: 0,
    tracked_left: 0,
    holder_id: 'me',
    holder_name: 'Me',
    annotators: [{ id: 'a1', full_name: 'Ann', annotations: 3 }],
  };

  // The Sample panel offers Re-open Review to the same people as the dataset
  // page does.
  it('is offered to a reviewer of an approved sample, as on the dataset page', async () => {
    const asReviewer = { assignments: [{ user_id: 'me', role: 'reviewer' }] as never };
    api.fetchSample.mockResolvedValue(sample({ status: 'approved', ...asReviewer }));
    api.listAssignments.mockResolvedValue([{ user_id: 'me', role: 'reviewer' }]);
    api.fetchFinalSet.mockResolvedValue(FINAL);
    api.updateSampleStatus.mockResolvedValue(sample({ status: 'review', ...asReviewer }));
    await openAndLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Sample details' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Re-open Review' }));
    await waitFor(() => expect(api.updateSampleStatus).toHaveBeenCalledWith('s1', 'review'));
  });

  it('is offered to a manager who does not annotate it', async () => {
    api.fetchOrganizations.mockResolvedValue([
      { id: 'o1', slug: 'org-a', name: 'Org', my_role: 'manager' },
    ]);
    api.fetchSample.mockResolvedValue(sample({ status: 'approved', assignments: [] }));
    api.listAssignments.mockResolvedValue([]);
    api.fetchFinalSet.mockResolvedValue(FINAL);
    await openAndLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Sample details' }));
    expect(await screen.findByRole('button', { name: 'Re-open Review' })).toBeInTheDocument();
  });

  // Nothing is saved on an approved sample, not even into the reviewer's own
  // layer: the page says so before any save, as it does for annotators.
  it("locks a reviewer's page once the sample is approved, saying how to change it", async () => {
    const asReviewer = { assignments: [{ user_id: 'me', role: 'reviewer' }] as never };
    api.fetchSample.mockResolvedValue(sample({ status: 'review', ...asReviewer }));
    api.listAssignments.mockResolvedValue([{ user_id: 'me', role: 'reviewer' }]);
    api.fetchFinalSet.mockResolvedValue(FINAL);
    api.updateSampleStatus.mockImplementation(async () => {
      const approved = sample({ status: 'approved', ...asReviewer });
      api.fetchSample.mockResolvedValue(approved);
      return approved;
    });
    await openAndLoaded();
    expect(useAnnotationStore.getState().readOnly).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Sample details' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.updateSampleStatus).toHaveBeenCalledWith('s1', 'approved'));
    await waitFor(() => expect(useAnnotationStore.getState().readOnly).toBe(true));
    expect(useAnnotationStore.getState().readOnlyMessage).toBe(
      'This sample is approved, so it is read-only. To change it, use Re-open Review in the Sample panel.',
    );
    expect(screen.getAllByText(/To change it, use Re-open Review/).length).toBeGreaterThan(0);
    // A save asked for anyway (the Save button is off in the real header) sends nothing.
    drawSomething();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await flushPending();
    expect(api.saveAllAnnotations).not.toHaveBeenCalled();
  });

  it('re-opens the review with unsaved work, which can be saved afterwards', async () => {
    const asReviewer = { assignments: [{ user_id: 'me', role: 'reviewer' }] as never };
    api.fetchSample.mockResolvedValue(sample({ status: 'approved', ...asReviewer }));
    api.listAssignments.mockResolvedValue([{ user_id: 'me', role: 'reviewer' }]);
    api.fetchFinalSet.mockResolvedValue(FINAL);
    api.updateSampleStatus.mockResolvedValue(sample({ status: 'review', ...asReviewer }));
    await openAndLoaded();
    drawSomething();
    fireEvent.click(screen.getByRole('button', { name: 'Sample details' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Re-open Review' }));
    await waitFor(() => expect(api.updateSampleStatus).toHaveBeenCalledWith('s1', 'review'));
    expect(api.saveAllAnnotations).not.toHaveBeenCalled();
    expect(useAnnotationStore.getState().isDirty).toBe(true);
  });

  it('is not offered to a manager who annotates it (the dataset page does not either)', async () => {
    api.fetchOrganizations.mockResolvedValue([
      { id: 'o1', slug: 'org-a', name: 'Org', my_role: 'manager' },
    ]);
    api.fetchSample.mockResolvedValue(sample({ status: 'approved' }));
    renderEditor();
    await screen.findByRole('button', { name: 'Save' });
    fireEvent.click(screen.getByRole('button', { name: 'Sample details' }));
    expect(await screen.findByText('Sample Details')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Re-open Review' })).not.toBeInTheDocument();
  });
});

describe('playing the video', () => {
  it('does not render the page again on every frame', async () => {
    api.fetchLabels.mockResolvedValue([
      { id: 'l1', name: 'Car', color: '#0f0', workspace_id: 'ws1', label_type: 'event' },
    ]);
    api.listAnnotations.mockResolvedValue([
      {
        id: 't1',
        sample_id: 's1',
        label_id: 'l1',
        frame_number: 5,
        annotation_type: 'tag',
        geometry: {},
        source: 'manual',
        created_by_id: 'me',
        created_at: '2026-11-01T00:00:00Z',
        updated_at: '2026-11-01T00:00:00Z',
      },
    ]);
    useEditorUIStore.setState({ workspaceMode: 'events' });
    try {
      await openAndLoaded();
      await flushPending();
      const renders = headerRenders.count;
      for (let frame = 1; frame <= 30; frame++) {
        act(() => usePlaybackStore.getState().setCurrentFrame(frame));
        // The tag on frame 5 still appears and disappears as the frame changes.
        if (frame === 5) expect(screen.getByText('Car')).toBeInTheDocument();
        if (frame === 6) expect(screen.queryByText('Car')).not.toBeInTheDocument();
      }
      expect(headerRenders.count).toBe(renders);
    } finally {
      useEditorUIStore.setState({ workspaceMode: 'standard' });
    }
  });
});

describe("the time clock's tick", () => {
  it('does not render the page again every second', async () => {
    await openAndLoaded();
    await flushPending();
    const renders = headerRenders.count;
    for (let second = 1; second <= 30; second++) {
      act(() => useEditorUIStore.getState().setSessionSeconds((s) => s + 1));
    }
    expect(useEditorUIStore.getState().sessionSeconds).toBeGreaterThanOrEqual(30);
    expect(headerRenders.count).toBe(renders);
  });
});

describe('measurements on a CT scan', () => {
  it('are saved with the work, the user’s own only, and not again when unchanged', async () => {
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      media_kind: 'ct',
      scan_meta: {
        version: 2,
        shape: [4, 2, 3],
        spacing: [0.7, 0.7, 2.5],
        origin: [0, 0, 100],
        orientation: 'LPI',
        direction: [1, 0, 0, 0, 1, 0, 0, 0, -1],
        hounsfield: true,
        modality: 'CT',
        description: null,
        window: { center: 40, width: 400 },
        presets: [],
        range: [-1000, 500],
        notes: [],
      },
    });
    const stored = (id: string, by: string) => ({
      id,
      kind: 'length',
      plane: null,
      z: 1,
      points: [
        [0, 0],
        [1, 1],
      ],
      created_by_id: by,
    });
    api.getScanMeasures.mockResolvedValue([stored('r1', 'me'), stored('r2', 'other')]);
    try {
      await openAndLoaded();
      await waitFor(() => expect(useScanStore.getState().measures).toHaveLength(2));
      expect(api.getScanMeasures).toHaveBeenCalledWith('s1');
      expect(useAnnotationStore.getState().isDirty).toBe(false);
      act(() =>
        useScanStore.getState().addMeasure({
          id: 'new',
          kind: 'ellipse',
          z: 0,
          plane: 'coronal',
          a: [0, 0],
          b: [2, 1],
        }),
      );
      expect(useAnnotationStore.getState().isDirty).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.saveScanMeasures).toHaveBeenCalledTimes(1));
      expect(api.saveScanMeasures).toHaveBeenCalledWith('s1', [
        {
          kind: 'length',
          plane: null,
          z: 1,
          points: [
            [0, 0],
            [1, 1],
          ],
        },
        {
          kind: 'ellipse',
          plane: 'coronal',
          z: 0,
          points: [
            [0, 0],
            [2, 1],
          ],
        },
      ]);
      await waitFor(() => expect(useAnnotationStore.getState().isDirty).toBe(false));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await flushPending();
      expect(api.saveScanMeasures).toHaveBeenCalledTimes(1);
    } finally {
      useScanStore.getState().reset();
    }
  });

  it('are not asked for on a video', async () => {
    await openAndLoaded();
    expect(api.getScanMeasures).not.toHaveBeenCalled();
  });
});

describe('an event range begun on a CT scan', () => {
  it('names the slice as the scan counts them, from 1', async () => {
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      media_kind: 'ct',
      scan_meta: {
        version: 2,
        shape: [4, 2, 3],
        spacing: [0.7, 0.7, 2.5],
        origin: [0, 0, 100],
        orientation: 'LPI',
        direction: [1, 0, 0, 0, 1, 0, 0, 0, -1],
        hounsfield: true,
        modality: 'CT',
        description: null,
        window: { center: 40, width: 400 },
        presets: [],
        range: [-1000, 500],
        notes: [],
      },
    });
    try {
      await openAndLoaded();
      act(() => useEditorUIStore.setState({ workspaceMode: 'events', eventRangeStart: 4 }));
      expect(screen.getByText(/^Slice range start: slice 5/)).toBeInTheDocument();
    } finally {
      useEditorUIStore.setState({ workspaceMode: 'standard', eventRangeStart: null });
      useScanStore.getState().reset();
    }
  });
});

describe("the person's Track run on the sample", () => {
  it('locks the shapes with its reason and leaves the shape tool until it ends', async () => {
    await openAndLoaded();
    act(() => useEditorUIStore.setState({ activeTool: 'polygon' }));
    try {
      const run = { id: 'r1', created_by_id: 'me', start_frame: 0, end_frame: 9 };
      act(() => useTrackingStore.setState({ runs: [{ ...run, status: 'running' } as never] }));
      expect(useAnnotationStore.getState().shapesLocked).toBe(shapesLockedWords(false));
      expect(useEditorUIStore.getState().activeTool).toBe('select');
      act(() => useTrackingStore.setState({ runs: [{ ...run, status: 'done' } as never] }));
      expect(useAnnotationStore.getState().shapesLocked).toBeNull();
    } finally {
      act(() => {
        useTrackingStore.setState({ runs: [] });
        useEditorUIStore.setState({ activeTool: 'select' });
      });
    }
  });

  it('leaves a shape tool, with the reason, only when its label is one the run tracks', async () => {
    await openAndLoaded();
    act(() => useEditorUIStore.setState({ activeTool: 'ai_tools', activeLabelId: 'l2' }));
    const clock = vi.spyOn(Date, 'now');
    try {
      const run = { id: 'r1', created_by_id: 'me', start_frame: 0, end_frame: 9 };
      act(() =>
        useTrackingStore.setState({
          runs: [{ ...run, status: 'running', label_ids: ['l1'] } as never],
        }),
      );
      expect(useAnnotationStore.getState().lockedLabelIds).toEqual(['l1']);
      expect(useEditorUIStore.getState().activeTool).toBe('ai_tools');
      // The notice is shown at most once every 3 seconds.
      clock.mockReturnValue(new Date().getTime() + 10_000);
      useToastStore.setState({ toasts: [] });
      // The tracked label, picked for AI Segment: back to Select before a click.
      act(() => useEditorUIStore.setState({ activeLabelId: 'l1' }));
      expect(useEditorUIStore.getState().activeTool).toBe('select');
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
        useAnnotationStore.getState().shapesLocked,
      ]);
    } finally {
      clock.mockRestore();
      act(() => {
        useTrackingStore.setState({ runs: [] });
        useEditorUIStore.setState({ activeTool: 'select', activeLabelId: null });
      });
      useToastStore.setState({ toasts: [] });
    }
  });

  // On a CT scan the reason and the strip over the picture said "Events and
  // Text can be used".
  it('names slice marks, not events, on a CT scan', async () => {
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      media_kind: 'ct',
      scan_meta: {
        version: 2,
        shape: [4, 2, 3],
        spacing: [0.7, 0.7, 2.5],
        origin: [0, 0, 100],
        orientation: 'LPI',
        direction: [1, 0, 0, 0, 1, 0, 0, 0, -1],
        hounsfield: true,
        modality: 'CT',
        description: null,
        window: { center: 40, width: 400 },
        presets: [],
        range: [-1000, 500],
        notes: [],
      },
    });
    try {
      await openAndLoaded();
      const run = { id: 'r1', created_by_id: 'me', start_frame: 0, end_frame: 3 };
      act(() => useTrackingStore.setState({ runs: [{ ...run, status: 'running' } as never] }));
      expect(useAnnotationStore.getState().shapesLocked).toBe(shapesLockedWords(true));
      expect(screen.getByText(/Slice marks and Text can be used/)).toBeInTheDocument();
      expect(screen.queryByText(/Events and Text/)).toBeNull();
    } finally {
      act(() => useTrackingStore.setState({ runs: [] }));
      useScanStore.getState().reset();
    }
  });
});

describe('the mouse wheel over a CT scan', () => {
  it('moves one slice per notch, and one slice once small trackpad moves add up', async () => {
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      media_kind: 'ct',
      scan_meta: {
        version: 2,
        shape: [4, 2, 3],
        spacing: [0.7, 0.7, 2.5],
        origin: [0, 0, 100],
        orientation: 'LPI',
        direction: [1, 0, 0, 0, 1, 0, 0, 0, -1],
        hounsfield: true,
        modality: 'CT',
        description: null,
        window: { center: 40, width: 400 },
        presets: [],
        range: [-1000, 500],
        notes: [],
      },
    });
    try {
      await openAndLoaded();
      act(() => {
        useScanStore.setState({ datasetId: 'd1' });
        usePlaybackStore.setState({ totalFrames: 4, currentFrame: 0 });
      });
      const area = document.querySelector<HTMLElement>('[data-axial-area] [style*="brightness"]')!;
      const wheel = (deltaY: number) => {
        const event = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true });
        act(() => void area.dispatchEvent(event));
        return event;
      };
      expect(wheel(100).defaultPrevented).toBe(true);
      expect(usePlaybackStore.getState().currentFrame).toBe(1);
      wheel(15);
      wheel(15);
      expect(usePlaybackStore.getState().currentFrame).toBe(1);
      wheel(15);
      expect(usePlaybackStore.getState().currentFrame).toBe(2);
      wheel(-100);
      expect(usePlaybackStore.getState().currentFrame).toBe(1);
    } finally {
      useScanStore.getState().reset();
    }
  });
});

describe('moving to another sample inside the editor', () => {
  // A data router builds a fetch Request for each navigation with jsdom's
  // AbortSignal, which Node's Request refuses; this page has no loaders, so
  // the signal is left out.
  class RequestWithoutSignal extends Request {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, { ...init, signal: undefined });
    }
  }
  beforeAll(() => vi.stubGlobal('Request', RequestWithoutSignal));
  afterAll(() => vi.unstubAllGlobals());

  /** Renders the editor on s1. Other samples can be opened; each has the fields given in `over`. */
  function renderSamples(over: Record<string, Partial<Sample>>) {
    api.fetchSample.mockImplementation(async (id: string) =>
      sample({ id, name: `Sample ${id}`, ...over[id] }),
    );
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(
      [{ path: '/editor/:sampleId', element: <AnnotationEditorPage /> }],
      { initialEntries: ['/editor/s1'] },
    );
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    return router;
  }

  /** Opens another sample in the editor (a path), or goes back in history (-1). */
  async function goTo(router: ReturnType<typeof renderSamples>, to: string | -1) {
    await act(async () => {
      await (to === -1 ? router.navigate(-1) : router.navigate(to));
    });
    await flushPending();
  }

  it('closes Create clips, and does not open it again on coming back', async () => {
    api.fetchOrganizations.mockResolvedValue([
      { id: 'o1', slug: 'org-a', name: 'Org', my_role: 'manager' },
    ]);
    const router = renderSamples({});
    fireEvent.click(await screen.findByRole('button', { name: 'Create clips' }));
    expect(screen.getByText('Create clips of Sample s1')).toBeInTheDocument();
    // Open the clip the dialog created (another sample), then go back.
    await goTo(router, '/editor/s2');
    await waitFor(() => expect(router.state.location.pathname).toBe('/editor/s2'));
    expect(screen.queryByText(/^Create clips of/)).not.toBeInTheDocument();
    await goTo(router, -1);
    await waitFor(() => expect(router.state.location.pathname).toBe('/editor/s1'));
    await screen.findByRole('button', { name: 'Create clips' });
    expect(screen.queryByText(/^Create clips of/)).not.toBeInTheDocument();
  });

  it('offers to start a pending sample again on coming back to it', async () => {
    const router = renderSamples({ s1: { status: 'pending' } });
    const prompt = await screen.findByRole('dialog');
    expect(prompt).toHaveTextContent('This sample is currently Pending');
    fireEvent.click(within(prompt).getByRole('button', { name: 'Keep Current' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // A sample with nothing to start, then back to the pending one.
    await goTo(router, '/editor/s2');
    await waitFor(() => expect(router.state.location.pathname).toBe('/editor/s2'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await goTo(router, '/editor/s1');
    expect(await screen.findByRole('dialog')).toHaveTextContent('This sample is currently Pending');
  });

  it("does not show the previous sample's save time", async () => {
    const router = renderSamples({});
    await screen.findByRole('button', { name: 'Save' });
    await waitFor(() =>
      expect(screen.queryByText(/Loading saved annotations/)).not.toBeInTheDocument(),
    );
    drawSomething();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByTestId('saved-at')).toHaveTextContent('Saved'));
    await goTo(router, '/editor/s2');
    await waitFor(() => expect(router.state.location.pathname).toBe('/editor/s2'));
    expect(screen.getByTestId('saved-at')).toHaveTextContent('');
  });

  // A video replaced under one sample is detected against the video that sample loaded; the
  // next sample loads the video as it is now.
  it("does not keep the previous sample's replaced video", async () => {
    const router = renderSamples({});
    await screen.findByRole('button', { name: 'Save' });
    await waitFor(() =>
      expect(screen.queryByText(/Loading saved annotations/)).not.toBeInTheDocument(),
    );
    api.fetchDataset.mockResolvedValue({ ...DATASET, frame_count: 300 });
    await act(() => queryClient.invalidateQueries({ queryKey: ['dataset', 'd1'] }));
    expect(
      await screen.findByText(/video was replaced since this page loaded it/),
    ).toBeInTheDocument();
    await goTo(router, '/editor/s2');
    await waitFor(() => expect(router.state.location.pathname).toBe('/editor/s2'));
    await waitFor(() =>
      expect(screen.queryByText(/Loading saved annotations/)).not.toBeInTheDocument(),
    );
    expect(screen.queryByText(/video was replaced/)).not.toBeInTheDocument();
  });

  it("stores a status change's answer under its own sample once another one is open", async () => {
    const router = renderSamples({ s1: { status: 'pending' } });
    let answer: (s: Sample) => void = () => {};
    api.updateSampleStatus.mockImplementationOnce(
      () => new Promise<Sample>((resolve) => (answer = resolve)),
    );
    const prompt = await screen.findByRole('dialog');
    fireEvent.click(within(prompt).getByRole('button', { name: 'Start Working' }));
    await waitFor(() => expect(api.updateSampleStatus).toHaveBeenCalledWith('s1', 'in_progress'));
    await goTo(router, '/editor/s2');
    await waitFor(() =>
      expect(queryClient.getQueryData<Sample>(['sample', 's2'])?.name).toBe('Sample s2'),
    );
    // Every record ever stored under the second sample's key, including those
    // a refetch replaces a moment later.
    const storedForS2: string[] = [];
    const stop = queryClient.getQueryCache().subscribe((event) => {
      const data = event.query.state.data as Sample | undefined;
      const [kind, id] = event.query.queryKey as readonly unknown[];
      if (kind === 'sample' && id === 's2' && data) {
        storedForS2.push(data.id);
      }
    });
    await act(async () => answer(sample({ id: 's1', name: 'Sample s1', status: 'in_progress' })));
    await flushPending();
    stop();
    expect(storedForS2.filter((id) => id !== 's2')).toEqual([]);
    expect(queryClient.getQueryData<Sample>(['sample', 's1'])?.status).toBe('in_progress');
  });
});

describe('a status change during a save', () => {
  it('waits for the save under way, then changes the status', async () => {
    api.updateSampleStatus.mockResolvedValue(sample({ status: 'completed' }));
    await openAndLoaded();
    drawSomething();
    let answer: (rows: unknown[]) => void = () => {};
    api.saveAllAnnotations.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve)),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Sample details' }));
    fireEvent.click(await screen.findByRole('button', { name: /Mark Complete/ }));
    await flushPending();
    expect(api.updateSampleStatus).not.toHaveBeenCalled();
    await act(async () => answer([{ id: 'srv-1', created_by_id: 'me', updated_at: 't1' }]));
    await waitFor(() => expect(api.updateSampleStatus).toHaveBeenCalledWith('s1', 'completed'));
    // The save in progress stored the work, so no second save is sent.
    expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1);
  });
});

describe('a panel that stops because of an error', () => {
  afterEach(() => {
    sidebarCrash.on = false;
    vi.restoreAllMocks();
  });

  it('keeps the unsaved work, which can be saved, then the editor comes back', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await openAndLoaded();
    drawSomething();
    sidebarCrash.on = true;
    // Any change that renders the page again makes the stand-in throw.
    fireEvent.click(screen.getByRole('button', { name: 'Sample details' }));
    expect(
      await screen.findByText('Part of the editor stopped because of an error'),
    ).toBeInTheDocument();
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveAllAnnotations).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText(/Your changes are saved/)).toBeInTheDocument());
    sidebarCrash.on = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Sidebar')).toBeInTheDocument();
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });

  it('says to reload the page when trying again stops at the same error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await openAndLoaded();
    sidebarCrash.on = true;
    fireEvent.click(screen.getByRole('button', { name: 'Sample details' }));
    await screen.findByText('Part of the editor stopped because of an error');
    expect(screen.queryByRole('button', { name: 'Reload the page' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('It stopped again at the same place.')).toBeInTheDocument();
    expect(screen.getByText(/To go on working, reload the page\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload the page' })).toBeInTheDocument();
  });
});
