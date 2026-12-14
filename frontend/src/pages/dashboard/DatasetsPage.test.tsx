import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import DatasetsPage from './DatasetsPage';
import { useUploadStore } from '@/stores/uploadStore';

const { api } = vi.hoisted(() => ({
  api: {
    fetchWorkspace: vi.fn(),
    deleteWorkspace: vi.fn(),
    fetchDatasets: vi.fn(),
    fetchOrganization: vi.fn(),
    fetchOrganizations: vi.fn(),
  },
}));
vi.mock('@/api/workspaces', () => ({
  fetchWorkspace: api.fetchWorkspace,
  deleteWorkspace: api.deleteWorkspace,
}));
vi.mock('@/api/datasets', () => ({
  fetchDatasets: api.fetchDatasets,
}));
vi.mock('@/api/organizations', () => ({
  fetchOrganization: api.fetchOrganization,
  fetchOrganizations: api.fetchOrganizations,
}));
vi.mock('@/hooks/useThumbnail', () => ({ useThumbnail: () => null }));

const dataset = (id: string, name: string, video_status: string) => ({
  id,
  workspace_id: 'ws1',
  name,
  description: null,
  video_filename: null,
  duration_seconds: null,
  fps: null,
  frame_count: null,
  width: null,
  height: null,
  video_status,
  video_error: null,
  video_warning: null,
  created_at: '2026-01-01T00:00:00Z',
});

/** The current address, for the redirect test. */
function Where() {
  const { pathname } = useLocation();
  return <p data-testid="where">{pathname}</p>;
}

function renderPage(at = '/org/org-a/ws/ws1') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[at]}>
        <Routes>
          <Route
            path="/org/:orgSlug/ws/:workspaceId"
            element={
              <>
                <DatasetsPage />
                <Where />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useUploadStore.setState({ sending: {}, failed: {} });
  api.fetchWorkspace.mockResolvedValue({ id: 'ws1', organization_id: 'o1', name: 'Lab videos' });
  api.fetchOrganization.mockImplementation(async (slug: string) =>
    slug === 'org-a'
      ? { id: 'o1', slug: 'org-a', name: 'Org Alpha', my_role: 'owner' }
      : Promise.reject(
          Object.assign(new Error('Request failed with status code 403'), {
            response: { status: 403 },
          }),
        ),
  );
  api.fetchOrganizations.mockResolvedValue([{ id: 'o1', slug: 'org-a', name: 'Org Alpha' }]);
  api.fetchDatasets.mockResolvedValue([
    dataset('ds-a', 'Video A', 'pending'),
    dataset('ds-b', 'Video B', 'pending'),
  ]);
});

// Annotators cannot create datasets, so an empty workspace tells them who
// creates them. A manager has the Upload button and needs no line.
describe('an empty workspace', () => {
  it('tells an annotator who creates the datasets, not to create one', async () => {
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'annotator',
    });
    api.fetchDatasets.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText('No datasets yet')).toBeInTheDocument();
    expect(
      screen.getByText('Datasets appear here once an owner, admin or manager creates them.'),
    ).toBeInTheDocument();
  });

  it('gives a manager the Upload button and no line', async () => {
    api.fetchDatasets.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText('No datasets yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload videos' })).toBeInTheDocument();
    expect(screen.queryByText(/Datasets appear here/)).not.toBeInTheDocument();
  });
});

describe('DatasetsPage cards', () => {
  // The server reports "pending" until it has the whole file. A card showing
  // "pending" while this tab sends the file would look as if nothing is
  // happening, so it shows the upload progress instead.
  it('shows how far an upload from this tab has got, instead of "pending"', async () => {
    useUploadStore.setState({ sending: { 'ds-a': { fileName: 'a.mp4', progress: 45 } } });
    renderPage();
    expect(await screen.findByText('uploading 45%')).toBeInTheDocument();
    // The other dataset has nothing on its way.
    expect(screen.getByText('pending')).toBeInTheDocument();
  });

  // A folder of videos sends more files than the server takes in a minute: a
  // file refused for that waits and is sent again, and says so.
  it('says when an upload waits for its turn, failed, or how far processing is', async () => {
    useUploadStore.setState({
      sending: { 'ds-a': { fileName: 'a.mp4', progress: 0, waiting: true } },
      failed: { 'ds-b': 'Too many uploads in the last minute.' },
    });
    api.fetchDatasets.mockResolvedValue([
      dataset('ds-a', 'Video A', 'pending'),
      dataset('ds-b', 'Video B', 'pending'),
      { ...dataset('ds-c', 'Video C', 'processing'), processing_progress: 0.42 },
    ]);
    renderPage();
    expect(await screen.findByText('waiting to upload')).toBeInTheDocument();
    expect(screen.getByText('upload failed')).toBeInTheDocument();
    expect(screen.getByText('processing 42%')).toBeInTheDocument();
  });

  it('says a video made of clips is joining them while the server makes it', async () => {
    api.fetchDatasets.mockResolvedValue([
      {
        ...dataset('ds-j', 'Smoke clips', 'uploading'),
        made_from: { event: 'Smoke', fps: 25, width: 640, height: 360, parts: [] },
      },
      dataset('ds-u', 'Uploaded', 'uploading'),
    ]);
    renderPage();
    expect(await screen.findByText('joining clips')).toBeInTheDocument();
    expect(screen.getByText('uploading')).toBeInTheDocument();
  });

  // The page lists datasets with a search box only, no buttons by status.
  it('has no status filter, and the search finds datasets by name', async () => {
    api.fetchDatasets.mockResolvedValue([
      dataset('ds-a', 'Video A', 'pending'),
      dataset('ds-b', 'Video B', 'uploading'),
    ]);
    renderPage();
    expect(await screen.findByText('Video A')).toBeInTheDocument();
    for (const name of [/^All/, /^Pending/, /^Uploading/, /^Ready/, /^Processing/, /^Error/])
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search datasets'), { target: { value: 'video b' } });
    expect(screen.queryByText('Video A')).not.toBeInTheDocument();
    expect(screen.getByText('Video B')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search datasets'), { target: { value: 'zzz' } });
    expect(screen.getByText('No matching datasets')).toBeInTheDocument();
  });

  // Slices 0.35 mm apart show "Spacing 0.35 mm", not a rounded "Thickness
  // 0.3 mm".
  it("gives a scan's spacing as precisely as it is, and calls it spacing", async () => {
    api.fetchDatasets.mockResolvedValue([
      {
        ...dataset('ds-c', 'Chest', 'ready'),
        media_kind: 'ct',
        scan_meta: { shape: [400, 512, 512], spacing: [0.6, 0.6, 0.35], modality: 'CT' },
      },
    ]);
    renderPage();
    expect(await screen.findByText('0.35 mm')).toBeInTheDocument();
    expect(screen.getByText('Spacing')).toBeInTheDocument();
    expect(screen.queryByText('Thickness')).not.toBeInTheDocument();
  });

  it('keeps a long name in its heading, whole on hover', async () => {
    const long = 'W'.repeat(200);
    api.fetchWorkspace.mockResolvedValue({ id: 'ws1', organization_id: 'o1', name: long });
    renderPage();
    const heading = await screen.findByRole('heading', { name: long });
    expect(heading).toHaveClass('truncate');
    expect(heading).toHaveAttribute('title', long);
  });
});

/**
 * A deep link to a workspace that cannot be opened shows a problem page, not a
 * fake empty workspace with "No datasets yet" and an upload button. A
 * workspace opened under another organization's address moves to its own
 * organization.
 */
describe('a workspace address that does not fit', () => {
  it.each([403, 404, 422])('says so for a %s, with no upload button', async (status) => {
    api.fetchWorkspace.mockRejectedValue({ response: { status } });
    api.fetchDatasets.mockRejectedValue({ response: { status } });
    renderPage();
    expect(
      await screen.findByText('This workspace does not exist or you do not have access to it.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('No datasets yet')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /upload/i })).not.toBeInTheDocument();
    // A way back: to the organization, which did open, and home.
    expect(screen.getByRole('link', { name: 'Back to Org Alpha' })).toHaveAttribute(
      'href',
      '/org/org-a',
    );
    expect(screen.getByRole('link', { name: 'Back to your organizations' })).toBeInTheDocument();
  });

  it('says the organization cannot be opened when neither can', async () => {
    api.fetchWorkspace.mockRejectedValue({ response: { status: 404 } });
    renderPage('/org/nope/ws/ws1');
    expect(
      await screen.findByText('This workspace does not exist or you do not have access to it.'),
    ).toBeInTheDocument();
  });

  it('moves a workspace to the organization it belongs to', async () => {
    renderPage('/org/someone-else/ws/ws1');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/org/org-a/ws/ws1'));
    expect(await screen.findByRole('heading', { name: 'Lab videos' })).toBeInTheDocument();
  });

  it('offers a server error a second try rather than calling it missing', async () => {
    api.fetchWorkspace.mockRejectedValue({ response: { status: 500 } });
    renderPage();
    expect(await screen.findByText('This workspace could not be loaded.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('the workspace header', () => {
  // Labels, AI Models and Insights are in the sidebar, so the header does not repeat them.
  it('has the workspace actions and Upload, and no page links', async () => {
    renderPage();
    expect(await screen.findByRole('button', { name: 'Workspace actions' })).toBeInTheDocument();
    for (const name of [/Insights/, /AI Models/, /Labels/])
      expect(screen.queryByRole('link', { name })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create clips' })).not.toBeInTheDocument();
    // Datasets are made by uploading: there is no New dataset, and Upload is the main button.
    expect(screen.queryByRole('button', { name: /new dataset/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload videos' })).toHaveClass('btn-primary');
    fireEvent.click(screen.getByRole('button', { name: 'Workspace actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create clips' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('has no workspace actions for an annotator', async () => {
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'org-a',
      name: 'Org Alpha',
      my_role: 'annotator',
    });
    renderPage();
    expect(await screen.findByText('Video A')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Workspace actions' })).not.toBeInTheDocument();
  });
});
