import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import DatasetDetailPage from './DatasetDetailPage';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { useUploadStore } from '@/stores/uploadStore';
import type { Sample } from '@/types';
import { flushPending, testQueryClient } from '../../test/render';

const { api } = vi.hoisted(() => ({
  api: {
    fetchDataset: vi.fn(),
    deleteDataset: vi.fn(),
    renameDataset: vi.fn(),
    fetchOrganization: vi.fn(),
    fetchOrganizations: vi.fn(),
    fetchWorkspace: vi.fn(),
    fetchSamples: vi.fn(),
    createSample: vi.fn(),
    setSampleAssignments: vi.fn(),
    updateSampleStatus: vi.fn(),
    deleteSample: vi.fn(),
    updateSample: vi.fn(),
    downloadExport: vi.fn(),
    uploadVideo: vi.fn(),
    reprocessVideo: vi.fn(),
    resetVideoStatus: vi.fn(),
    fetchFinalSet: vi.fn(),
  },
}));
vi.mock('@/api/datasets', () => ({
  fetchDataset: api.fetchDataset,
  deleteDataset: api.deleteDataset,
  renameDataset: api.renameDataset,
}));
vi.mock('@/api/organizations', () => ({
  fetchOrganization: api.fetchOrganization,
  fetchOrganizations: api.fetchOrganizations,
}));
vi.mock('@/api/workspaces', () => ({ fetchWorkspace: api.fetchWorkspace }));
vi.mock('@/api/samples', () => ({
  fetchSamples: api.fetchSamples,
  createSample: api.createSample,
  setSampleAssignments: api.setSampleAssignments,
  updateSampleStatus: api.updateSampleStatus,
  deleteSample: api.deleteSample,
  updateSample: api.updateSample,
}));
vi.mock('@/api/exports', () => ({ downloadExport: api.downloadExport }));
vi.mock('@/api/finalSet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/finalSet')>()),
  fetchFinalSet: api.fetchFinalSet,
}));
vi.mock('@/api/media', () => ({
  uploadVideo: api.uploadVideo,
  reprocessVideo: api.reprocessVideo,
  resetVideoStatus: api.resetVideoStatus,
}));
// Thumbnails fetch authenticated blobs; irrelevant to page logic under test.
vi.mock('@/hooks/useThumbnail', () => ({ useThumbnail: () => null }));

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

const DATASET = {
  id: 'd1',
  workspace_id: 'ws1',
  name: 'Cholecystectomy 12',
  description: null,
  video_filename: 'chole12.mp4',
  duration_seconds: 120,
  fps: 30,
  frame_count: 3600,
  width: 1920,
  height: 1080,
  video_status: 'ready',
  video_error: null,
  video_error_retryable: true,
  video_warning: null,
  video_version: null,
  media_kind: 'video',
  created_at: '2026-01-01T00:00:00Z',
};

function renderPage(at = '/org/org-a/ws/ws1/ds/d1', qc = testQueryClient()) {
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[at]}>
        <Routes>
          <Route
            path="/org/:orgSlug/ws/:workspaceId/ds/:datasetId"
            element={
              <>
                <DatasetDetailPage />
                <Where />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The current address, for the redirect tests. */
function Where() {
  const { pathname } = useLocation();
  return <p data-testid="where">{pathname}</p>;
}

// By default the address's workspace exists, is open to the person, and
// belongs to the organization in the address.
beforeEach(() => {
  api.fetchWorkspace.mockResolvedValue({ id: 'ws1', organization_id: 'o1', name: 'Main WS' });
  api.fetchOrganizations.mockResolvedValue([{ id: 'o1', slug: 'org-a', name: 'Org Alpha' }]);
});

describe('DatasetDetailPage', () => {
  beforeEach(() => {
    api.fetchDataset.mockResolvedValue(DATASET);
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [{ id: 'm1', user_id: 'u1', role: 'annotator', full_name: 'Alice', email: null }],
    });
    api.fetchSamples.mockResolvedValue([
      sample({ id: 's1', name: 'Full Pass', status: 'in_progress' }),
      sample({ id: 's2', name: 'Frames 0-100', status: 'completed', end_frame: 100 }),
    ]);
    useAuthStore.setState({
      user: { id: 'u9', full_name: 'Owner', is_superuser: false } as never,
    });
  });

  it('renders the dataset header and its samples', async () => {
    renderPage();
    expect(await screen.findByText('Cholecystectomy 12')).toBeInTheDocument();
    expect(await screen.findByText('Full Pass')).toBeInTheDocument();
    expect(screen.getByText('Frames 0-100')).toBeInTheDocument();
  });

  // A manager or above renames any dataset, whoever created it.
  it('renames the dataset', async () => {
    api.renameDataset.mockResolvedValue({ ...DATASET, name: 'Case 12' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Rename dataset' }));
    const box = screen.getByLabelText('Dataset name');
    expect(box).toHaveValue('Cholecystectomy 12');
    // A blank name is not sent.
    fireEvent.change(box, { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(box, { target: { value: 'Case 12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.renameDataset).toHaveBeenCalledWith('d1', 'Case 12'));
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain('Dataset renamed');
  });

  it('leaves the name as it was on Escape', async () => {
    api.renameDataset.mockReset();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Rename dataset' }));
    fireEvent.change(screen.getByLabelText('Dataset name'), { target: { value: 'Other' } });
    fireEvent.keyDown(screen.getByLabelText('Dataset name'), { key: 'Escape' });
    expect(screen.queryByLabelText('Dataset name')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Cholecystectomy 12' })).toBeInTheDocument();
    expect(api.renameDataset).not.toHaveBeenCalled();
  });

  it('offers no rename to an annotator', async () => {
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'annotator',
      members: [],
    });
    renderPage();
    expect(await screen.findByText('Cholecystectomy 12')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rename dataset' })).not.toBeInTheDocument();
  });

  it("links the sample counts to the workspace's statistics in Insights", async () => {
    renderPage();
    const details = await screen.findByRole('link', { name: /Details/ });
    expect(details).toHaveAttribute('href', '/org/org-a/ws/ws1/insights');
  });

  // Otherwise, back on the workspace page, the card would request the deleted
  // dataset's thumbnail once (a 404) before the list is fetched again.
  it('takes a deleted dataset out of the workspace list before going back to it', async () => {
    api.deleteDataset.mockResolvedValue(undefined);
    const qc = testQueryClient();
    qc.setQueryData(['datasets', 'ws1'], [DATASET, { ...DATASET, id: 'd2', name: 'Other' }]);
    renderPage(undefined, qc);
    fireEvent.click(await screen.findByTitle('Delete this dataset and its video'));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Type the name of the dataset/), {
      target: { value: 'CHOLECYSTECTOMY 12' },
    });
    fireEvent.change(within(dialog).getByLabelText('Your password'), {
      target: { value: 'typed-in-test' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete dataset' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/org/org-a/ws/ws1'));
    expect(qc.getQueryData<{ id: string }[]>(['datasets', 'ws1'])?.map((d) => d.id)).toEqual([
      'd2',
    ]);
  });

  // A dataset that never received a file was said to lose its video file,
  // in the dialog and in the button's tooltip.
  it.each([
    [
      'ready',
      2,
      'This removes the video file, 2 samples, and all their annotations from disk',
      'Delete this dataset and its video',
    ],
    [
      'pending',
      2,
      'It has no video file yet. This removes its 2 samples and all their annotations',
      'Delete this dataset',
    ],
    ['pending', 0, 'It has no video file and no samples yet.', 'Delete this dataset'],
  ] as const)(
    'says what deleting a %s dataset with %i samples removes',
    async (video_status, count, words, tooltip) => {
      api.fetchDataset.mockResolvedValue({ ...DATASET, video_status });
      api.fetchSamples.mockResolvedValue(
        Array.from({ length: count }, (_, i) => sample({ id: `s${i}`, name: `S${i}` })),
      );
      renderPage();
      fireEvent.click(await screen.findByTitle(tooltip));
      expect(within(screen.getByRole('dialog')).getByText(new RegExp(words))).toBeInTheDocument();
    },
  );

  // Times under a minute show seconds: "51s logged" rather than "0m logged",
  // and "45s" rather than "0m 45s".
  it('gives times under a minute in seconds', async () => {
    api.fetchDataset.mockResolvedValue({ ...DATASET, duration_seconds: 45 });
    api.fetchSamples.mockResolvedValue([
      sample({ id: 's1', name: 'Full Pass', time_spent_seconds: 51 }),
      sample({ id: 's2', name: 'Second', time_spent_seconds: 119 }),
    ]);
    renderPage();
    expect(await screen.findByText('51s logged')).toBeInTheDocument();
    expect(screen.getByText('1m 59s logged')).toBeInTheDocument();
    expect(screen.getByText('45s')).toBeInTheDocument();
  });

  // The sample column shrinks so that the table fits its box at 1280 px, with
  // Actions on screen, and the row details wrap between items, never inside one
  // (such as "51s logged").
  it('lets the sample column give way, and wraps its details between items', async () => {
    api.fetchSamples.mockResolvedValue([
      sample({ id: 's1', name: 'Full Pass', time_spent_seconds: 51 }),
    ]);
    renderPage();
    const logged = await screen.findByText('51s logged');
    expect(logged).toHaveClass('whitespace-nowrap');
    expect(logged.parentElement).toHaveClass('flex-wrap');
    expect(screen.getByText('Full Pass').closest('td')).toHaveClass('max-w-0', 'w-full');
  });

  it('ready video shows no processing or error panel', async () => {
    renderPage();
    await screen.findByText('Full Pass');
    expect(screen.queryByText(/processing video/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/processing failed/i)).not.toBeInTheDocument();
  });

  it('surfaces a processing state while the video transcodes', async () => {
    api.fetchDataset.mockResolvedValue({ ...DATASET, video_status: 'processing' });
    renderPage();
    expect(await screen.findByText(/processing video/i)).toBeInTheDocument();
  });

  it('surfaces the error state with the reprocess action', async () => {
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      video_status: 'error',
      video_error: 'ffprobe failed: boom',
    });
    renderPage();
    expect(await screen.findByText(/processing failed/i)).toBeInTheDocument();
    expect(screen.getByText(/ffprobe failed: boom/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reprocess/i })).toBeInTheDocument();
  });

  // A scan over the slice limit fails the same way on every attempt, so no
  // Reprocess is offered for it.
  it('offers no Reprocess for a file that can never be read', async () => {
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      media_kind: 'ct',
      video_status: 'error',
      video_error: 'The scan has 4,001 slices, more than the 4,000 that can be read.',
      video_error_retryable: false,
    });
    renderPage();
    expect(await screen.findByText(/more than the 4,000/)).toBeInTheDocument();
    expect(screen.getByText('Reading the scan failed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /reprocess/i })).not.toBeInTheDocument();
  });
});

describe('the sampling rate field', () => {
  beforeEach(() => {
    api.fetchDataset.mockResolvedValue(DATASET);
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [],
    });
    api.fetchSamples.mockResolvedValue([]);
    api.createSample.mockResolvedValue(sample({ id: 's9' }));
    useAuthStore.setState({
      user: { id: 'u9', full_name: 'Owner', is_superuser: false } as never,
    });
  });

  /** Open the create dialog on Reduce fps and hand back its rate box. */
  async function openFpsField() {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /new sample/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Reduce fps' }));
    return screen.getByLabelText('Frames per second');
  }

  // The box keeps the raw text while typing and normalises it only on blur.
  // Clamping on every keystroke would turn an emptied box into the 0.1 minimum,
  // and the next digit would extend "0.1" (0.12, 0.15, ...).
  it('can be cleared and retyped', async () => {
    const fps = await openFpsField();
    expect(fps).toHaveValue(5);
    fireEvent.change(fps, { target: { value: '' } });
    expect(fps).toHaveValue(null);
    fireEvent.change(fps, { target: { value: '2' } });
    expect(fps).toHaveValue(2);
  });

  it('accepts a multi-digit rate one keystroke at a time', async () => {
    const fps = await openFpsField();
    fireEvent.change(fps, { target: { value: '' } });
    fireEvent.change(fps, { target: { value: '1' } });
    fireEvent.change(fps, { target: { value: '12' } });
    expect(fps).toHaveValue(12);
  });

  it('normalises an out-of-range rate on blur', async () => {
    const fps = await openFpsField();
    fireEvent.change(fps, { target: { value: '900' } });
    fireEvent.blur(fps);
    expect(fps).toHaveValue(240);
  });

  it('an empty box falls back to the default rather than sticking', async () => {
    const fps = await openFpsField();
    fireEvent.change(fps, { target: { value: '' } });
    fireEvent.blur(fps);
    expect(fps).toHaveValue(5);
  });

  it('submits the typed rate', async () => {
    const fps = await openFpsField();
    fireEvent.change(fps, { target: { value: '' } });
    fireEvent.change(fps, { target: { value: '2' } });
    fireEvent.change(screen.getByPlaceholderText(/e.g. Phase A/i), {
      target: { value: 'KF Sample' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(api.createSample).toHaveBeenCalled());
    expect(api.createSample.mock.calls[0]?.[1]).toMatchObject({
      sample_type: 'reduced_fps',
      sampling_mode: 'fps',
      sampling_fps: 2,
    });
  });

  // A sample can use a reduced frame rate (for example 1 fps), with no frames
  // in between.
  it('makes a sample at a reduced frame rate, between Frame range and Sampled', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /new sample/i }));
    const types = ['Full video', 'Frame range', 'Reduce fps', 'Sampled'].map((name) =>
      screen.getByRole('button', { name }),
    );
    for (let i = 1; i < types.length; i++) {
      expect(
        types[i - 1]!.compareDocumentPosition(types[i]!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Reduce fps' }));
    const fps = screen.getByLabelText('Frames per second');
    fireEvent.change(fps, { target: { value: '1' } });
    // 30 fps to 1 fps: every 30th of the 3,600 frames.
    expect(
      screen.getByText(/Keeps every 30th frame \(1 fps\): 120 of 3,600 frames/),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(/e.g. Phase A/i), {
      target: { value: 'One a second' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(api.createSample).toHaveBeenCalled());
    expect(api.createSample.mock.calls.at(-1)?.[1]).toMatchObject({
      sample_type: 'reduced_fps',
      sampling_mode: 'fps',
      sampling_fps: 1,
    });
  });
});

// A lost reply: the server did the work, but the page was told it could not
// be reached. The page then reads the list again, so Create is not repeated
// (which would make a second sample of the same name) and a deleted sample
// does not stay listed (where a second Delete would get "Sample not found").
describe('after a lost reply', () => {
  const lost = Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' });

  beforeEach(() => {
    api.fetchDataset.mockResolvedValue(DATASET);
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [],
    });
    api.createSample.mockReset();
    api.deleteSample.mockReset();
    useToastStore.setState({ toasts: [] });
    useAuthStore.setState({
      user: { id: 'u9', full_name: 'Owner', is_superuser: false } as never,
    });
  });

  it('takes a sample made despite the lost reply as made, not to be made again', async () => {
    api.fetchSamples.mockResolvedValue([]);
    api.createSample.mockRejectedValue(lost);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /new sample/i }));
    fireEvent.change(screen.getByPlaceholderText(/e.g. Phase A/i), { target: { value: 'Pass 2' } });
    // The server made it: the list now has it.
    api.fetchSamples.mockResolvedValue([sample({ id: 's7', name: 'Pass 2' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toContain('Sample created'),
    );
    expect(screen.queryByPlaceholderText(/e.g. Phase A/i)).not.toBeInTheDocument();
    expect(api.createSample).toHaveBeenCalledTimes(1);
  });

  it('says it failed when the list has no new sample of that name', async () => {
    api.fetchSamples.mockResolvedValue([sample({ id: 's1', name: 'Pass 2' })]);
    api.createSample.mockRejectedValue(lost);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /new sample/i }));
    fireEvent.change(screen.getByPlaceholderText(/e.g. Phase A/i), { target: { value: 'Pass 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.type)).toContain('error'),
    );
    expect(screen.getByPlaceholderText(/e.g. Phase A/i)).toBeInTheDocument();
  });

  it('lists the samples again after a delete that seemed to fail, and says one already gone', async () => {
    api.fetchSamples.mockResolvedValue([sample({ id: 's1', name: 'Old pass' })]);
    api.deleteSample.mockRejectedValue({
      response: { status: 404, data: { detail: 'Sample not found' } },
    });
    renderPage();
    fireEvent.click(await screen.findByTitle('Delete sample'));
    fireEvent.change(screen.getByLabelText(/to confirm/i), { target: { value: 'OLD PASS' } });
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'pw' } });
    const calls = api.fetchSamples.mock.calls.length;
    api.fetchSamples.mockResolvedValue([]);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
        'This sample was already deleted.',
      ),
    );
    await waitFor(() => expect(api.fetchSamples.mock.calls.length).toBeGreaterThan(calls));
    await waitFor(() => expect(screen.queryByText('Old pass')).not.toBeInTheDocument());
  });

  // The reply to a delete is cut after the server has deleted the sample. Once
  // the row is gone, the red "The server could not be reached. Check your
  // connection, then try again." toast goes too.
  describe('a delete whose reply was lost', () => {
    const cut = Object.assign(new Error('Network Error'), {
      isAxiosError: true,
      code: 'ERR_NETWORK',
    });
    async function deleteOldPass() {
      renderPage();
      fireEvent.click(await screen.findByTitle('Delete sample'));
      fireEvent.change(screen.getByLabelText(/to confirm/i), { target: { value: 'OLD PASS' } });
      fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'pw' } });
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    }

    it('takes the red toast away once the list is read without the sample', async () => {
      api.fetchSamples.mockResolvedValue([sample({ id: 's1', name: 'Old pass' })]);
      api.deleteSample.mockImplementation(async () => {
        // Deleted on the server; the reply never came.
        api.fetchSamples.mockResolvedValue([]);
        throw cut;
      });
      await deleteOldPass();
      await waitFor(() => expect(screen.queryByText('Old pass')).not.toBeInTheDocument());
      await waitFor(() => expect(useToastStore.getState().toasts).toEqual([]));
    });

    it('keeps it when the sample is still there', async () => {
      api.fetchSamples.mockResolvedValue([sample({ id: 's1', name: 'Old pass' })]);
      api.deleteSample.mockRejectedValue(cut);
      await deleteOldPass();
      await waitFor(() =>
        expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
          'The server could not be reached. Check your connection, then try again.',
        ]),
      );
      await flushPending();
      expect(useToastStore.getState().toasts).toHaveLength(1);
      expect(screen.getByText('Old pass')).toBeInTheDocument();
    });
  });
});

/**
 * The frame range boxes keep text, not numbers, so the start box can be
 * emptied and retyped. (Read as numbers, an emptied box snaps back to "0" and
 * typing appends to it: "-5" becomes 05, and "1e3" sends 3.) The dialog checks
 * 0 <= start <= end <= last frame before it offers Create.
 */
describe('the frame range fields', () => {
  beforeEach(() => {
    api.fetchDataset.mockResolvedValue(DATASET); // 3600 frames: the last is 3599
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [],
    });
    api.fetchSamples.mockResolvedValue([]);
    api.createSample.mockReset();
    api.createSample.mockResolvedValue(sample({ id: 's9' }));
    useAuthStore.setState({
      user: { id: 'u9', full_name: 'Owner', is_superuser: false } as never,
    });
  });

  async function openRange(name = 'Range') {
    fireEvent.click(await screen.findByRole('button', { name: /new sample/i }));
    fireEvent.change(screen.getByPlaceholderText(/e.g. Phase A/i), { target: { value: name } });
    fireEvent.click(screen.getByRole('button', { name: 'Frame range' }));
    return {
      start: screen.getByLabelText('Start frame'),
      end: screen.getByLabelText('End frame'),
      create: screen.getByRole('button', { name: 'Create' }),
    };
  }

  it('the start box can be emptied and retyped', async () => {
    renderPage();
    const { start } = await openRange();
    expect(start).toHaveValue(0);
    fireEvent.change(start, { target: { value: '' } });
    expect(start).toHaveValue(null);
    fireEvent.change(start, { target: { value: '12' } });
    expect(start).toHaveValue(12);
  });

  it('refuses a negative start, with a message', async () => {
    renderPage();
    const { start, create } = await openRange();
    fireEvent.change(start, { target: { value: '-5' } });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The start frame must be a whole number, 0 or more.',
    );
    expect(create).toBeDisabled();
  });

  it('refuses frames past the last one of the video', async () => {
    renderPage();
    const { start, end, create } = await openRange();
    fireEvent.change(end, { target: { value: '3600' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/end frame can be 3,?599 at most/);
    expect(create).toBeDisabled();
    fireEvent.change(end, { target: { value: '' } });
    fireEvent.change(start, { target: { value: '1e4' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/start frame can be 3,?599 at most/);
  });

  it('refuses a start after the end', async () => {
    renderPage();
    const { start, end, create } = await openRange();
    fireEvent.change(start, { target: { value: '200' } });
    fireEvent.change(end, { target: { value: '100' } });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The start frame cannot come after the end frame.',
    );
    expect(create).toBeDisabled();
  });

  it('submits the typed range', async () => {
    renderPage();
    const { start, end, create } = await openRange();
    fireEvent.change(start, { target: { value: '' } });
    fireEvent.change(start, { target: { value: '1e3' } });
    fireEvent.change(end, { target: { value: '2000' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(create);
    await waitFor(() => expect(api.createSample).toHaveBeenCalled());
    expect(api.createSample.mock.calls[0]?.[1]).toMatchObject({
      sample_type: 'frame_range',
      start_frame: 1000,
      end_frame: 2000,
    });
  });

  it('an empty end means up to the last frame', async () => {
    renderPage();
    const { start, create } = await openRange('Tail');
    fireEvent.change(start, { target: { value: '3000' } });
    fireEvent.click(create);
    await waitFor(() => expect(api.createSample).toHaveBeenCalled());
    expect(api.createSample.mock.calls[0]?.[1]).toMatchObject({ start_frame: 3000 });
    expect(api.createSample.mock.calls[0]?.[1].end_frame).toBeUndefined();
  });

  it('will not create a sample whose name shows nothing', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /new sample/i }));
    fireEvent.change(screen.getByPlaceholderText(/e.g. Phase A/i), {
      target: { value: String.fromCharCode(0x200b, 0x200b) },
    });
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });
});

/** A new sample of a CT scan speaks of slices, counted from 1, and offers no
 *  frame rate. */
describe('a new sample of a CT scan', () => {
  beforeEach(() => {
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      media_kind: 'ct',
      frame_count: 120,
      fps: 1,
      duration_seconds: null,
    });
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [],
    });
    api.fetchSamples.mockResolvedValue([]);
    api.createSample.mockReset();
    api.createSample.mockResolvedValue(sample({ id: 's9' }));
    useAuthStore.setState({
      user: { id: 'u9', full_name: 'Owner', is_superuser: false } as never,
    });
  });

  async function openDialog() {
    fireEvent.click(await screen.findByRole('button', { name: /new sample/i }));
    fireEvent.change(screen.getByPlaceholderText(/e.g. Phase A/i), { target: { value: 'Liver' } });
  }

  it('offers no fps, only slices', async () => {
    renderPage();
    await openDialog();
    expect(screen.getByRole('button', { name: 'Whole scan' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /reduce fps/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sampled' }));
    expect(screen.queryByRole('button', { name: /target fps/i })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Percent of slices')).toBeInTheDocument();
    expect(screen.getByText(/of 120 slices/)).toBeInTheDocument();
    expect(screen.queryByText(/\bfps\b/i)).not.toBeInTheDocument();
  });

  // A scan of one slice says "1 slice", not "1 slices".
  it('counts the scan’s slices, one in the singular', async () => {
    const meta = {
      shape: [1, 512, 512],
      spacing: [0.7, 0.7, 5],
      modality: 'CT',
      description: null,
    };
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      media_kind: 'ct',
      frame_count: 1,
      scan_meta: meta,
    });
    const view = renderPage();
    expect(await screen.findByTestId('scan-info')).toHaveTextContent(/^1 slice·/);
    view.unmount();
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      media_kind: 'ct',
      frame_count: 120,
      scan_meta: { ...meta, shape: [120, 512, 512] },
    });
    renderPage();
    expect(await screen.findByTestId('scan-info')).toHaveTextContent(/^120 slices·/);
  });

  it('numbers slices from 1 and sends the frames they name', async () => {
    renderPage();
    await openDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Slice range' }));
    const start = screen.getByLabelText('Start slice');
    const end = screen.getByLabelText('End slice');
    expect(start).toHaveValue(1);
    expect(end).toHaveAttribute('placeholder', '120');
    expect(screen.getByText('Total slices: 120')).toBeInTheDocument();
    fireEvent.change(start, { target: { value: '0' } });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The start slice must be a whole number, 1 or more.',
    );
    fireEvent.change(start, { target: { value: '10' } });
    fireEvent.change(end, { target: { value: '121' } });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The end slice can be 120 at most, the last slice of the scan.',
    );
    fireEvent.change(end, { target: { value: '20' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(api.createSample).toHaveBeenCalled());
    expect(api.createSample.mock.calls[0]?.[1]).toMatchObject({
      sample_type: 'frame_range',
      start_frame: 9,
      end_frame: 19,
    });
  });
});

// After a lost reply to "One dataset per series", the dataset is read again,
// so the chooser goes away once the server has read the scan.
describe('a zip waiting for its series', () => {
  const WAITING = {
    ...DATASET,
    media_kind: 'ct',
    video_status: 'pending',
    scan_meta: {
      choose_series: [
        {
          uid: 'ax',
          number: 2,
          description: 'Abdomen',
          modality: 'CT',
          images: 80,
          plane: 'axial',
          thickness: 2.5,
          rows: 512,
          columns: 512,
        },
      ],
      suggested: 'ax',
    },
  };
  beforeEach(() => {
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [],
    });
    api.fetchSamples.mockResolvedValue([]);
    useAuthStore.setState({
      user: { id: 'u9', full_name: 'Owner', is_superuser: false } as never,
    });
  });

  it('is read again, so a series chosen elsewhere takes the chooser away', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      api.fetchDataset.mockResolvedValue(WAITING);
      renderPage();
      expect(await screen.findByText('This zip has 1 series')).toBeInTheDocument();
      api.fetchDataset.mockResolvedValue({
        ...WAITING,
        video_status: 'processing',
        scan_meta: null,
      });
      await vi.advanceTimersByTimeAsync(10_500);
      await waitFor(() =>
        expect(screen.queryByText('This zip has 1 series')).not.toBeInTheDocument(),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * A deep link to a dataset that cannot be opened shows a problem page, not an
 * empty header over a working upload zone. A dataset opened under another
 * workspace's address moves to its own workspace, so the breadcrumb is right.
 */
describe('a dataset address that does not fit', () => {
  beforeEach(() => {
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [],
    });
    api.fetchSamples.mockResolvedValue([]);
    useAuthStore.setState({
      user: { id: 'u9', full_name: 'Owner', is_superuser: false } as never,
    });
  });

  it.each([403, 404, 422])('says so for a %s, with no upload zone', async (status) => {
    api.fetchDataset.mockRejectedValue({ response: { status } });
    renderPage();
    expect(
      await screen.findByText('This dataset does not exist or you do not have access to it.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/upload a video/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /new sample/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to your organizations' })).toHaveAttribute(
      'href',
      '/',
    );
  });

  it('moves to the workspace the dataset is really in', async () => {
    api.fetchDataset.mockResolvedValue({ ...DATASET, workspace_id: 'ws2' });
    api.fetchWorkspace.mockImplementation(async (id: string) => ({
      id,
      organization_id: 'o1',
      name: id === 'ws2' ? 'Other WS' : 'Main WS',
    }));
    renderPage('/org/org-a/ws/ws1/ds/d1');
    await waitFor(() =>
      expect(screen.getByTestId('where')).toHaveTextContent('/org/org-a/ws/ws2/ds/d1'),
    );
    expect(await screen.findByText('Cholecystectomy 12')).toBeInTheDocument();
  });
});

/**
 * Assigning sends only the role being edited, with the roster this page
 * showed. Sending the whole roster from a table loaded earlier could unassign
 * a colleague's reviewer (PUT replaces the full set), and the server refuses a
 * change based on a roster that has changed since then (409).
 */
describe('assigning from the samples table', () => {
  beforeEach(() => {
    api.fetchDataset.mockResolvedValue(DATASET);
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [
        { id: 'm1', user_id: 'u1', role: 'annotator', full_name: 'Alice', email: null },
        { id: 'm2', user_id: 'u2', role: 'annotator', full_name: 'Kai', email: null },
      ],
    });
    api.fetchSamples.mockReset();
    api.fetchSamples.mockResolvedValue([
      sample({
        id: 's1',
        name: 'Full Pass',
        status: 'in_progress',
        assignments: [{ user_id: 'u2', role: 'annotator' }],
      }),
    ]);
    api.setSampleAssignments.mockReset();
    useToastStore.setState({ toasts: [] });
    useAuthStore.setState({
      user: { id: 'u9', full_name: 'Owner', is_superuser: false } as never,
    });
  });

  it('sends the role edited and the roster the page saw, not the whole roster', async () => {
    api.setSampleAssignments.mockResolvedValue(
      sample({
        id: 's1',
        name: 'Full Pass',
        status: 'in_progress',
        assignments: [
          { user_id: 'u2', role: 'annotator' },
          { user_id: 'u1', role: 'reviewer' },
        ],
      }),
    );
    renderPage();
    await screen.findByText('Full Pass');
    fireEvent.change(screen.getByLabelText('Add reviewer'), { target: { value: 'u1' } });
    await waitFor(() => expect(api.setSampleAssignments).toHaveBeenCalled());
    expect(api.setSampleAssignments).toHaveBeenCalledWith('s1', {
      reviewer_ids: ['u1'],
      based_on: { annotator_ids: ['u2'], reviewer_ids: [] },
    });
    expect(api.setSampleAssignments.mock.calls[0]![1]).not.toHaveProperty('annotator_ids');
  });

  // Two quick changes: the second must be based on the result of the first.
  // Based on the roster from before the first change ([u2, u3] based on [u2]
  // right after adding u1), it would be refused as if someone else had changed
  // the roster.
  it('sends a second change once the first is answered, built on its answer', async () => {
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [
        { id: 'm1', user_id: 'u1', role: 'annotator', full_name: 'Alice', email: null },
        { id: 'm2', user_id: 'u2', role: 'annotator', full_name: 'Kai', email: null },
        { id: 'm3', user_id: 'u3', role: 'annotator', full_name: 'Mo', email: null },
      ],
    });
    let answerFirst: (s: Sample) => void = () => {};
    api.setSampleAssignments
      .mockImplementationOnce(() => new Promise<Sample>((resolve) => (answerFirst = resolve)))
      .mockImplementationOnce(async () =>
        sample({
          id: 's1',
          name: 'Full Pass',
          status: 'in_progress',
          assignments: [
            { user_id: 'u2', role: 'annotator' },
            { user_id: 'u1', role: 'annotator' },
            { user_id: 'u3', role: 'annotator' },
          ],
        }),
      );
    renderPage();
    await screen.findByText('Full Pass');
    const add = screen.getByLabelText('Add annotator');
    // Both picked from the row as it was first drawn, before either answer.
    fireEvent.change(add, { target: { value: 'u1' } });
    fireEvent.change(add, { target: { value: 'u3' } });
    await waitFor(() => expect(api.setSampleAssignments).toHaveBeenCalledTimes(1));
    expect(api.setSampleAssignments.mock.calls[0]![1]).toEqual({
      annotator_ids: ['u2', 'u1'],
      based_on: { annotator_ids: ['u2'], reviewer_ids: [] },
    });
    const afterFirst = sample({
      id: 's1',
      name: 'Full Pass',
      status: 'in_progress',
      assignments: [
        { user_id: 'u2', role: 'annotator' },
        { user_id: 'u1', role: 'annotator' },
      ],
    });
    // The server has the first change from now on, in a fresh list too.
    api.fetchSamples.mockResolvedValue([afterFirst]);
    answerFirst(afterFirst);
    await waitFor(() => expect(api.setSampleAssignments).toHaveBeenCalledTimes(2));
    expect(api.setSampleAssignments.mock.calls[1]![1]).toEqual({
      annotator_ids: ['u2', 'u1', 'u3'],
      based_on: { annotator_ids: ['u2', 'u1'], reviewer_ids: [] },
    });
  });

  // A refusal because the review has started shows the server's message, not
  // the "someone changed the assignments, make your change again" message.
  it('on a 409 for a sample gone to review, says so in the server words', async () => {
    const detail =
      'This sample is under review, so its annotators cannot be changed. Send it back first.';
    api.setSampleAssignments.mockRejectedValue({
      response: { status: 409, data: { detail, code: 'sample_in_review' } },
    });
    renderPage();
    await screen.findByText('Full Pass');
    const fetchesBefore = api.fetchSamples.mock.calls.length;
    fireEvent.change(screen.getByLabelText('Add reviewer'), { target: { value: 'u1' } });
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([detail]),
    );
    expect(api.fetchSamples.mock.calls.length).toBeGreaterThan(fetchesBefore);
  });

  it('on a 409 for an approved sample, says so in the server words', async () => {
    const detail = 'This sample is approved. Re-open its review first.';
    api.setSampleAssignments.mockRejectedValue({
      response: { status: 409, data: { detail, code: 'sample_approved' } },
    });
    renderPage();
    await screen.findByText('Full Pass');
    fireEvent.change(screen.getByLabelText('Add reviewer'), { target: { value: 'u1' } });
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([detail]),
    );
  });

  it('on a 409, fetches the roster again, then says the table shows it', async () => {
    api.setSampleAssignments.mockRejectedValue({
      response: {
        status: 409,
        data: {
          detail:
            "Someone changed this sample's assignments since your page loaded them. Reload to see them, then try again.",
        },
      },
    });
    const detail =
      "Someone changed this sample's assignments meanwhile. The table now shows them: make your change again.";
    renderPage();
    await screen.findByText('Full Pass');
    const fetchesBefore = api.fetchSamples.mock.calls.length;
    // Meanwhile a colleague added Alice as an annotator: the next fetch has her.
    api.fetchSamples.mockResolvedValue([
      sample({
        id: 's1',
        name: 'Full Pass',
        status: 'in_progress',
        assignments: [
          { user_id: 'u2', role: 'annotator' },
          { user_id: 'u1', role: 'annotator' },
        ],
      }),
    ]);
    fireEvent.change(screen.getByLabelText('Add reviewer'), { target: { value: 'u1' } });
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(detail),
    );
    await waitFor(() => expect(api.fetchSamples.mock.calls.length).toBeGreaterThan(fetchesBefore));
    // The table shows the roster as it now is: Alice an annotator, no reviewer.
    await waitFor(() => expect(screen.getByLabelText('Remove Alice')).toBeInTheDocument());
    expect(screen.getAllByLabelText('Remove Alice')).toHaveLength(1);
  });
});

/** A double click on Create (0 ms apart) makes one sample, not two or three. */
describe('creating a sample', () => {
  beforeEach(() => {
    api.fetchDataset.mockResolvedValue(DATASET);
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [],
    });
    api.fetchSamples.mockReset();
    api.fetchSamples.mockResolvedValue([]);
    api.createSample.mockReset();
    useAuthStore.setState({
      user: { id: 'u9', full_name: 'Owner', is_superuser: false } as never,
    });
  });

  // Enter in the name field submits the dialog, like clicking Create.
  it('Enter in the name creates the sample', async () => {
    api.createSample.mockReturnValue(new Promise(() => {}));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /new sample/i }));
    const box = screen.getByPlaceholderText(/e.g. Phase A/i);
    fireEvent.change(box, { target: { value: 'Phase A' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(api.createSample).toHaveBeenCalledTimes(1));
  });

  it('sends one request for a double click, and allows another once it is answered', async () => {
    let answer: (s: Sample) => void = () => {};
    api.createSample.mockImplementation(() => new Promise<Sample>((resolve) => (answer = resolve)));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /new sample/i }));
    fireEvent.change(screen.getByPlaceholderText(/e.g. Phase A/i), { target: { value: 'One' } });
    const create = screen.getByRole('button', { name: 'Create' });
    fireEvent.click(create);
    fireEvent.click(create);
    fireEvent.click(create);
    await waitFor(() => expect(api.createSample).toHaveBeenCalled());
    await flushPending();
    expect(api.createSample).toHaveBeenCalledTimes(1);
    answer(sample({ id: 's9' }));
    await waitFor(() => expect(screen.queryByText('New Sample')).not.toBeInTheDocument());
    api.createSample.mockResolvedValue(sample({ id: 's10' }));
    fireEvent.click(screen.getByRole('button', { name: /new sample/i }));
    fireEvent.change(screen.getByPlaceholderText(/e.g. Phase A/i), { target: { value: 'Two' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(api.createSample).toHaveBeenCalledTimes(2));
  });
});

// Approving a sample whose final set is empty ("0 shapes, 0 events") while the
// annotators drew shapes asks for confirmation first.
describe('approving from the samples table', () => {
  beforeEach(() => {
    api.fetchDataset.mockResolvedValue(DATASET);
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [],
    });
    api.fetchSamples.mockResolvedValue([sample({ id: 's1', name: 'Full Pass', status: 'review' })]);
    api.updateSampleStatus.mockReset();
    api.updateSampleStatus.mockResolvedValue(sample({ id: 's1', status: 'approved' }));
    useAuthStore.setState({ user: { id: 'u9', full_name: 'Owner', is_superuser: false } as never });
  });

  const finalSet = (shapes: number, trackedLeft = 0) => ({
    rule: 'majority',
    sample_rule: null,
    workspace_rule: 'majority',
    built: true,
    built_at: '2026-10-11T10:00:00Z',
    built_rule: 'majority',
    stale: false,
    final_shapes: shapes,
    final_events: 0,
    final_texts: 0,
    tracked_left: trackedLeft,
    holder_id: 'u9',
    holder_name: 'Owner',
    annotators: [{ id: 'a1', full_name: 'Ann', annotations: 180 }],
  });

  it('asks first when the final set is empty while the annotators drew', async () => {
    api.fetchFinalSet.mockResolvedValue(finalSet(0));
    renderPage();
    await screen.findByText('Full Pass');
    fireEvent.click(screen.getByText('Approve'));
    expect(
      await screen.findByText(
        "The final set is empty: nothing reached the rule's threshold. Approve anyway?",
      ),
    ).toBeInTheDocument();
    expect(api.updateSampleStatus).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Approve anyway' }));
    await waitFor(() => expect(api.updateSampleStatus).toHaveBeenCalledWith('s1', 'approved'));
  });

  it('approves at once when the final set has something', async () => {
    api.fetchFinalSet.mockResolvedValue(finalSet(12));
    renderPage();
    await screen.findByText('Full Pass');
    fireEvent.click(screen.getByText('Approve'));
    await waitFor(() => expect(api.updateSampleStatus).toHaveBeenCalledWith('s1', 'approved'));
    expect(screen.queryByText(/The final set is empty/)).not.toBeInTheDocument();
  });

  it('asks first while tracked shapes of the final set are not in it yet', async () => {
    api.fetchFinalSet.mockResolvedValue(finalSet(12, 40));
    renderPage();
    await screen.findByText('Full Pass');
    fireEvent.click(screen.getByText('Approve'));
    expect(await screen.findByText('Tracked shapes not added yet')).toBeInTheDocument();
    expect(
      screen.getByText(/Tracked shapes on 40 frames are not in the final set yet/),
    ).toBeInTheDocument();
    // Cancel changes nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByText('Tracked shapes not added yet')).not.toBeInTheDocument(),
    );
    expect(api.updateSampleStatus).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Approve'));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve anyway' }));
    await waitFor(() => expect(api.updateSampleStatus).toHaveBeenCalledWith('s1', 'approved'));
  });

  it('asks about an empty final set after the tracked shapes', async () => {
    api.fetchFinalSet.mockResolvedValue(finalSet(0, 3));
    renderPage();
    await screen.findByText('Full Pass');
    fireEvent.click(screen.getByText('Approve'));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve anyway' }));
    expect(await screen.findByText(/The final set is empty/)).toBeInTheDocument();
    expect(api.updateSampleStatus).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Approve anyway' }));
    await waitFor(() => expect(api.updateSampleStatus).toHaveBeenCalledWith('s1', 'approved'));
  });
});

/** A dataset in a CT scans workspace that has no scan yet still reports
 *  "video" as its media kind, so the page follows the workspace's kind. */
describe('an empty dataset of a CT scans workspace', () => {
  beforeEach(() => {
    api.fetchWorkspace.mockResolvedValue({
      id: 'ws1',
      organization_id: 'o1',
      name: 'Radiology',
      kind: 'ct',
    });
    api.fetchDataset.mockResolvedValue({
      ...DATASET,
      video_status: 'pending',
      video_filename: null,
      frame_count: null,
      fps: null,
    });
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'owner',
      members: [],
    });
    api.fetchSamples.mockResolvedValue([]);
    useAuthStore.setState({
      user: { id: 'u9', full_name: 'Owner', is_superuser: false } as never,
    });
  });

  it('speaks of a scan', async () => {
    renderPage();
    expect(await screen.findByText('Upload a CT scan to this dataset')).toBeInTheDocument();
    // It has no scan yet, so deleting it removes none.
    expect(screen.getByTitle('Delete this dataset')).toBeInTheDocument();
  });

  // Like its card, the header shows the CT scan icon (not a film reel) until a
  // thumbnail exists.
  it('shows the scan icon of the CT cards while it has no thumbnail', async () => {
    const { container } = renderPage();
    await screen.findByTitle('Delete this dataset');
    expect(container.querySelector('.lucide-scan')).toBeInTheDocument();
    expect(container.querySelector('.lucide-film')).not.toBeInTheDocument();
  });

  // At 100%, the upload progress stays on screen until the refetched dataset
  // replaces it, so the empty upload zone does not flash in between.
  it('keeps the upload on screen until the dataset read again replaces it', async () => {
    useUploadStore.setState({ sending: {}, ended: {} });
    api.uploadVideo.mockResolvedValue(undefined);
    renderPage();
    await screen.findByText('Upload a CT scan to this dataset');
    // The read after the upload is slow to answer.
    let answer: (d: unknown) => void = () => {};
    api.fetchDataset
      .mockResolvedValueOnce({ ...DATASET, video_status: 'pending' })
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['x'], 'chest.nii.gz');
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(api.uploadVideo).toHaveBeenCalled());
    expect(await screen.findByText('Uploading… 100%')).toBeInTheDocument();
    expect(screen.queryByText('Upload a CT scan to this dataset')).not.toBeInTheDocument();
    expect(screen.getByText('uploading')).toBeInTheDocument();
    answer({ ...DATASET, video_status: 'uploading', video_filename: 'chest.nii.gz' });
    expect(await screen.findByText(/Waiting to read the scan…/)).toBeInTheDocument();
    expect(screen.queryByText(/Uploading…/)).not.toBeInTheDocument();
  });
});
