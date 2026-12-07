import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import WorkspacesPage from './WorkspacesPage';
import { flushPending, renderWithProviders } from '../../test/render';

const { api } = vi.hoisted(() => ({
  api: {
    fetchOrganization: vi.fn(),
    fetchWorkspaces: vi.fn(),
    createWorkspace: vi.fn(),
  },
}));
vi.mock('@/api/organizations', () => ({ fetchOrganization: api.fetchOrganization }));
vi.mock('@/api/workspaces', () => ({
  fetchWorkspaces: api.fetchWorkspaces,
  createWorkspace: api.createWorkspace,
}));

function renderPage() {
  return renderWithProviders(<WorkspacesPage />, { path: '/org/:orgSlug', at: '/org/lab' });
}

beforeEach(() => {
  vi.clearAllMocks();
  api.fetchOrganization.mockResolvedValue({ id: 'o1', slug: 'lab', name: 'Lab', my_role: 'owner' });
  api.fetchWorkspaces.mockResolvedValue([]);
});

describe('WorkspacesPage', () => {
  // A missing or inaccessible organization gets a problem page, not "No
  // workspaces yet" as if it existed and were empty.
  it.each([403, 404, 422])('says the organization cannot be opened on a %s', async (status) => {
    api.fetchOrganization.mockRejectedValue({ response: { status } });
    renderPage();
    expect(
      await screen.findByText('This organization does not exist or you are not a member.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('No workspaces yet')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /new workspace/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to your organizations' })).toHaveAttribute(
      'href',
      '/',
    );
  });

  // Annotators cannot create workspaces, so the empty state tells them who
  // creates them instead of "Create a workspace...".
  it('tells an annotator who creates the workspaces, not to create one', async () => {
    api.fetchOrganization.mockResolvedValue({
      id: 'o1',
      slug: 'lab',
      name: 'Lab',
      my_role: 'annotator',
    });
    renderPage();
    expect(await screen.findByText('No workspaces yet')).toBeInTheDocument();
    expect(screen.queryByText(/^Create a workspace/)).not.toBeInTheDocument();
    expect(
      screen.getByText('Workspaces appear here once an owner, admin or manager creates them.'),
    ).toBeInTheDocument();
  });

  it('shows an organization that exists and is empty as such', async () => {
    renderPage();
    expect(await screen.findByText('No workspaces yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /new workspace/i })).toBeInTheDocument();
  });

  // A double click on Create (0 ms apart) makes one workspace, with no second
  // request failing with "already exists".
  it('sends one request for a double click on Create', async () => {
    api.createWorkspace.mockReturnValue(new Promise(() => {}));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /new workspace/i }));
    fireEvent.click(screen.getByRole('radio', { name: /^Video/ }));
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Ward' } });
    const create = screen.getByRole('button', { name: 'Create' });
    fireEvent.click(create);
    fireEvent.click(create);
    await waitFor(() => expect(api.createWorkspace).toHaveBeenCalled());
    await flushPending();
    expect(api.createWorkspace).toHaveBeenCalledTimes(1);
  });

  // While no kind is chosen, a message says why Create is disabled.
  it('says a kind must be chosen while none is', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /new workspace/i }));
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Ward' } });
    const create = screen.getByRole('button', { name: 'Create' });
    expect(create).toBeDisabled();
    expect(screen.getByText(/Choose one to create the workspace\./)).toBeInTheDocument();
    expect(create).toHaveAttribute('title', 'Choose what the workspace is for first');
    fireEvent.click(screen.getByRole('radio', { name: /^Video/ }));
    expect(screen.queryByText(/Choose one to create the workspace\./)).not.toBeInTheDocument();
    expect(create).toBeEnabled();
    expect(create).not.toHaveAttribute('title');
  });

  // Enter in the name field submits the dialog, like clicking Create.
  it('Enter in the name creates it', async () => {
    api.createWorkspace.mockReturnValue(new Promise(() => {}));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /new workspace/i }));
    fireEvent.click(screen.getByRole('radio', { name: /^Video/ }));
    const box = screen.getByLabelText('Workspace name');
    fireEvent.change(box, { target: { value: 'Ward' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(api.createWorkspace).toHaveBeenCalledTimes(1));
  });

  it('will not create a workspace whose name shows nothing', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /new workspace/i }));
    fireEvent.click(screen.getByRole('radio', { name: /CT scans/ }));
    fireEvent.change(screen.getByLabelText('Workspace name'), {
      target: { value: String.fromCharCode(0x200b, 0x200b) },
    });
    fireEvent.change(screen.getByLabelText('Slug'), { target: { value: 'zw' } });
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });

  // A workspace is either for videos or for CT scans, and says which
  // wherever it is shown.
  describe('video and CT scans workspaces', () => {
    const both = [
      { id: 'w1', organization_id: 'o1', name: 'Laparoscopy', slug: 'lap', kind: 'video' },
      { id: 'w2', organization_id: 'o1', name: 'Radiology', slug: 'rad', kind: 'ct' },
    ];

    it('lists every workspace, each saying what it is for', async () => {
      api.fetchWorkspaces.mockResolvedValue(both);
      renderPage();
      const lap = (await screen.findByText('Laparoscopy')).closest('a')!;
      const rad = screen.getByText('Radiology').closest('a')!;
      expect(lap).toHaveTextContent('Video');
      expect(rad).toHaveTextContent('CT scans');
    });

    it('asks what a new workspace is for, and makes it so', async () => {
      api.createWorkspace.mockResolvedValue({ id: 'w9' });
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: /new workspace/i }));
      fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Abdomen' } });
      // Create stays disabled until a kind is chosen.
      expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
      fireEvent.click(screen.getByRole('radio', { name: /CT scans/ }));
      expect(screen.getByRole('radio', { name: /CT scans/ })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
      await waitFor(() =>
        expect(api.createWorkspace).toHaveBeenCalledWith(
          'o1',
          expect.objectContaining({ name: 'Abdomen', kind: 'ct' }),
        ),
      );
    });
  });
});
