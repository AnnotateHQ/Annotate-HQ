import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, type RouteObject } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import AppShell from './AppShell';
import { useAuthStore } from '@/stores/authStore';
import { useUploadStore } from '@/stores/uploadStore';
import { useToastStore } from '@/stores/toastStore';
import { testQueryClient } from '../../test/render';

const { fetchOrganization } = vi.hoisted(() => ({ fetchOrganization: vi.fn() }));
vi.mock('@/api/organizations', () => ({
  fetchOrganizations: vi.fn().mockResolvedValue([]),
  fetchOrganization,
}));
const { fetchWorkspaces, fetchDatasets } = vi.hoisted(() => ({
  fetchWorkspaces: vi.fn(),
  fetchDatasets: vi.fn(),
}));
vi.mock('@/api/workspaces', () => ({ fetchWorkspaces }));
vi.mock('@/api/datasets', () => ({ fetchDatasets }));
const { fetchMyEnrichedSamples } = vi.hoisted(() => ({ fetchMyEnrichedSamples: vi.fn() }));
vi.mock('@/api/samples', () => ({ fetchMyEnrichedSamples }));
beforeEach(() => {
  fetchWorkspaces.mockResolvedValue([]);
  fetchDatasets.mockResolvedValue([]);
  fetchMyEnrichedSamples.mockResolvedValue([]);
});

// A data router builds a fetch Request for each navigation with jsdom's
// AbortSignal, which Node's Request refuses; these pages load nothing, so the
// signal is left out.
class RequestWithoutSignal extends Request {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, { ...init, signal: undefined });
  }
}
vi.stubGlobal('Request', RequestWithoutSignal);

const HOME: RouteObject = { index: true, element: <p>Home page</p> };

/** The shell at `path`, with these pages inside it, as App.tsx's data router has it. */
function renderShellAt(path: string, pages: RouteObject[], qc = testQueryClient()) {
  const router = createMemoryRouter(
    [
      { path: '/', element: <AppShell />, children: pages },
      { path: '/login', element: <p>Sign-in page</p> },
    ],
    { initialEntries: [path] },
  );
  return render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

function renderShell() {
  return renderShellAt('/', [HOME]);
}

const STATS_PAGE: RouteObject = {
  path: 'org/:orgSlug/stats',
  element: <p>Statistics page</p>,
  handle: { crumb: 'Statistics' },
};

describe('AppShell sign out', () => {
  const logout = vi.fn();
  beforeEach(() => {
    logout.mockReset().mockResolvedValue(null);
    useToastStore.setState({ toasts: [] });
    useAuthStore.setState({
      status: 'authenticated',
      accessToken: 't',
      user: { id: 'u1', email: 'a@example.com', full_name: 'A', is_superuser: false } as never,
      logout,
    });
    useUploadStore.setState({ sending: {}, failed: {} });
  });

  it('signs out straight away when nothing is uploading', async () => {
    renderShell();
    fireEvent.click(screen.getByText('Sign out'));
    expect(logout).toHaveBeenCalled();
    expect(await screen.findByText('Sign-in page')).toBeInTheDocument();
  });

  it('shows the warning of a server that could not end the session', async () => {
    logout.mockResolvedValue('Signed out here only.');
    renderShell();
    fireEvent.click(screen.getByText('Sign out'));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
        'Signed out here only.',
      ),
    );
  });

  // Signing out stops the uploads this tab is sending (uploadStore), so the person is asked
  // first rather than losing a long upload without warning.
  it('asks first while a video is uploading, naming it', async () => {
    useUploadStore.setState({ sending: { 'ds-1': { fileName: 'surgery-04.mp4', progress: 40 } } });
    renderShell();
    fireEvent.click(screen.getByText('Sign out'));
    expect(screen.getByText('A file is still uploading')).toBeInTheDocument();
    expect(screen.getByText(/surgery-04\.mp4/)).toBeInTheDocument();
    expect(logout).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(logout).not.toHaveBeenCalled();
    expect(screen.getByText('Home page')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Sign out'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out and stop' }));
    expect(logout).toHaveBeenCalled();
    expect(await screen.findByText('Sign-in page')).toBeInTheDocument();
  });
});

// When an organization is deleted elsewhere while someone has its pages open, those pages
// must not stay on screen with every action failing as "Workspace not found".
describe('an organization deleted while its pages are open', () => {
  beforeEach(() => {
    useAuthStore.setState({
      status: 'authenticated',
      accessToken: 't',
      user: { id: 'u1', email: 'a@example.com', full_name: 'A', is_superuser: false } as never,
    });
    useUploadStore.setState({ sending: {}, failed: {} });
    useToastStore.setState({ toasts: [] });
  });

  it('says it was deleted and goes back to the organization list', async () => {
    fetchOrganization.mockResolvedValueOnce({ id: 'o1', slug: 'lab', name: 'Lab', members: [] });
    const qc = testQueryClient();
    renderShellAt('/org/lab/stats', [HOME, STATS_PAGE], qc);
    expect(await screen.findByText('Statistics page')).toBeInTheDocument();
    await screen.findAllByText('Lab');
    fetchOrganization.mockRejectedValue({
      isAxiosError: true,
      response: { status: 404, data: { detail: 'Organization not found' } },
    });
    await act(() => qc.invalidateQueries({ queryKey: ['organization'] }));
    expect(await screen.findByText('Home page')).toBeInTheDocument();
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
      'The organization Lab has been deleted.',
    );
  });

  // An action on the stale page (such as New dataset's Create) may already have shown its own
  // "Workspace not found" error. Only the deletion warning must remain.
  it('says it only once when an action on the stale page found it gone', async () => {
    fetchOrganization.mockResolvedValueOnce({ id: 'o1', slug: 'lab', name: 'Lab', members: [] });
    const qc = testQueryClient();
    renderShellAt('/org/lab/stats', [HOME, STATS_PAGE], qc);
    await screen.findAllByText('Lab');
    fetchOrganization.mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 404,
        data: { detail: 'Organization not found', code: 'organization_not_found' },
      },
    });
    // The error toast the action's page shows for its own refusal, found by
    // the code of the error it reports; a toast with the same words and no
    // such code stays.
    act(() => {
      useToastStore.getState().add('error', 'Workspace not found', {
        cause: { response: { status: 404, data: { code: 'workspace_not_found' } } },
      });
      useToastStore.getState().add('error', 'Dataset not found');
    });
    await act(() => qc.invalidateQueries({ queryKey: ['organization'] }));
    expect(await screen.findByText('Home page')).toBeInTheDocument();
    const said = useToastStore.getState().toasts.map((t) => t.message);
    expect(said).toContain('The organization Lab has been deleted.');
    expect(said).not.toContain('Workspace not found');
    expect(said).toContain('Dataset not found');
  });
});

describe('AppShell chrome', () => {
  beforeEach(() => {
    useAuthStore.setState({
      status: 'authenticated',
      accessToken: 't',
      user: { id: 'u1', email: 'zoe@example.com', full_name: 'Ann', is_superuser: false } as never,
    });
    useUploadStore.setState({ sending: {}, failed: {} });
  });

  // A full name made only of spaces must not leave an empty avatar.
  it('falls back to the email for a name that shows nothing', () => {
    useAuthStore.setState({
      user: { id: 'u1', email: 'zoe@example.com', full_name: '   ', is_superuser: false } as never,
    });
    renderShell();
    const account = screen.getByRole('link', { name: /zoe@example.com/ });
    expect(account).toHaveTextContent('Z');
    expect(account).toHaveTextContent('User');
  });

  it('marks the sidebar link of the page shown for screen readers', async () => {
    fetchOrganization.mockResolvedValue({ id: 'o1', slug: 'lab', name: 'Lab', members: [] });
    renderShellAt('/org/lab/stats', [HOME, STATS_PAGE]);
    const stats = await screen.findByRole('link', { name: 'Organization statistics' });
    expect(stats).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Settings' })).not.toHaveAttribute('aria-current');
  });

  it('names the page in the browser tab', () => {
    renderShell();
    expect(document.title).toBe('Organizations - Annotate HQ');
  });

  it('shows the full version under the name, as the sign-in page does', () => {
    renderShell();
    expect(screen.getByText(`V${__APP_VERSION__} - Research`)).toBeInTheDocument();
  });

  it("names a page in the breadcrumbs and the tab from its route's handle", async () => {
    fetchOrganization.mockResolvedValue({ id: 'o1', slug: 'lab', name: 'Lab', members: [] });
    renderShellAt('/org/lab/stats', [HOME, STATS_PAGE]);
    await waitFor(() => expect(document.title).toBe('Statistics - Lab - Annotate HQ'));
  });

  // Dataset names made by "One dataset per series" can differ only at their end, so the
  // sidebar shows the full name on hover.
  it("gives a dataset's full name on hover in the sidebar", async () => {
    const long = 'v3-ce40-ui · CT ABDOMEN (series 4, axial, 5 mm)';
    fetchOrganization.mockResolvedValue({ id: 'o1', slug: 'lab', name: 'Lab', members: [] });
    fetchWorkspaces.mockResolvedValue([{ id: 'w1', name: 'Scans', kind: 'ct', color: null }]);
    fetchDatasets.mockResolvedValue([{ id: 'd1', name: long, video_status: 'ready' }]);
    renderShellAt('/org/lab/ws/w1', [
      { path: 'org/:orgSlug/ws/:workspaceId', element: <p>Workspace page</p> },
    ]);
    const link = (await screen.findByText(long)).closest('a');
    expect(link).toHaveAttribute('title', long);
  });

  // Beside each dataset of the open workspace: whether the person annotates or
  // reviews samples in it, in the roles' colours, or nothing.
  it('says beside each dataset whether the person annotates or reviews in it', async () => {
    fetchOrganization.mockResolvedValue({ id: 'o1', slug: 'lab', name: 'Lab', members: [] });
    fetchWorkspaces.mockResolvedValue([{ id: 'w1', name: 'Surgery', kind: 'video', color: null }]);
    fetchDatasets.mockResolvedValue([
      { id: 'd1', name: 'Annotated', video_status: 'ready' },
      { id: 'd2', name: 'Reviewed', video_status: 'ready' },
      { id: 'd3', name: 'Both', video_status: 'ready' },
      { id: 'd4', name: 'Neither', video_status: 'ready' },
    ]);
    const mine = (id: string, dataset: string, roles: string[], ws = 'w1') => ({
      id,
      dataset_id: dataset,
      workspace_id: ws,
      my_roles: roles,
    });
    fetchMyEnrichedSamples.mockResolvedValue([
      mine('s1', 'd1', ['annotator']),
      mine('s2', 'd2', ['reviewer']),
      mine('s3', 'd3', ['annotator']),
      mine('s4', 'd3', ['reviewer']),
      // A sample of another workspace says nothing here.
      mine('s5', 'd4', ['reviewer'], 'w2'),
    ]);
    renderShellAt('/org/lab/ws/w1', [
      { path: 'org/:orgSlug/ws/:workspaceId', element: <p>Workspace page</p> },
    ]);
    const roles = async (name: string) =>
      (await screen.findByText(name))
        .closest('a')!
        .querySelector('[data-testid="dataset-my-roles"]');
    await waitFor(async () => expect(await roles('Annotated')).toHaveTextContent('Annotator'));
    expect(await roles('Reviewed')).toHaveTextContent(/^Reviewer$/);
    expect(await roles('Both')).toHaveTextContent('Annotator + Reviewer');
    expect(await roles('Neither')).toBeNull();
    // In the roles' colours: grey for annotator, purple for reviewer.
    const reviewed = (await roles('Reviewed'))!;
    expect(reviewed.querySelector('.text-purple-700')).toHaveTextContent('Reviewer');
    const annotated = (await roles('Annotated'))!;
    expect(annotated.querySelector('.text-brand-600')).toHaveTextContent('Annotator');
  });

  // Every member has Insights: an annotator sees its Workspace statistics tab only.
  it('offers Insights in the open workspace to every member', async () => {
    fetchWorkspaces.mockResolvedValue([{ id: 'w1', name: 'Surgery', kind: 'video', color: null }]);
    const page = { path: 'org/:orgSlug/ws/:workspaceId', element: <p>Workspace page</p> };
    fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'lab',
      name: 'Lab',
      members: [],
      my_role: 'annotator',
    });
    renderShellAt('/org/lab/ws/w1', [page]);
    await screen.findByRole('link', { name: 'Labels' });
    expect(screen.getByRole('link', { name: 'AI Models' })).toHaveAttribute(
      'href',
      '/org/lab/ws/w1/models',
    );
    expect(screen.getByRole('link', { name: 'Insights' })).toHaveAttribute(
      'href',
      '/org/lab/ws/w1/insights',
    );
  });

  it("sets the workspace's own pages apart above its datasets, marked on any of their tabs", async () => {
    fetchWorkspaces.mockResolvedValue([{ id: 'w1', name: 'Surgery', kind: 'video', color: null }]);
    fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'lab',
      name: 'Lab',
      members: [],
      my_role: 'manager',
    });
    const page = {
      path: 'org/:orgSlug/ws/:workspaceId/models/:section?/:view?',
      element: <p>Models page</p>,
    };
    fetchDatasets.mockResolvedValue([{ id: 'd1', name: 'Case 1', video_status: 'ready' }]);
    renderShellAt('/org/lab/ws/w1/models/shapes/train', [page]);
    const pages = await screen.findByTestId('workspace-pages');
    expect(
      within(pages)
        .getAllByRole('link')
        .map((l) => l.textContent),
    ).toEqual(['Labels', 'AI Models', 'Insights']);
    expect(within(pages).getByRole('link', { name: 'AI Models' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(pages).getByRole('link', { name: 'Labels' })).not.toHaveAttribute('aria-current');
    // The datasets follow, below the pages.
    const dataset = await screen.findByRole('link', { name: 'Case 1' });
    expect(pages).not.toContainElement(dataset);
    expect(pages.compareDocumentPosition(dataset) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says whether the sidebar is open, and closes it from the menu button', () => {
    renderShell();
    const toggle = screen.getByRole('button', { name: 'Toggle sidebar' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('My Assignments')).not.toBeInTheDocument();
    fireEvent.click(toggle);
  });
});
