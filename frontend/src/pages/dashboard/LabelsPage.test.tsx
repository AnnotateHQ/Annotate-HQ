import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import LabelsPage from './LabelsPage';
import { useAuthStore } from '@/stores/authStore';
import type { Label } from '@/api/labels';
import { flushPending, renderWithProviders, testQueryClient } from '../../test/render';

const { api } = vi.hoisted(() => ({
  api: {
    fetchLabels: vi.fn(),
    fetchLabelUsage: vi.fn(),
    createLabel: vi.fn(),
    updateLabel: vi.fn(),
    deleteLabel: vi.fn(),
    fetchOrganization: vi.fn(),
    fetchOrganizations: vi.fn(),
    fetchWorkspace: vi.fn(),
  },
}));
vi.mock('@/api/labels', () => ({
  fetchLabels: api.fetchLabels,
  fetchLabelUsage: api.fetchLabelUsage,
  createLabel: api.createLabel,
  updateLabel: api.updateLabel,
  deleteLabel: api.deleteLabel,
  reorderLabels: vi.fn(),
}));
vi.mock('@/api/organizations', () => ({
  fetchOrganization: api.fetchOrganization,
  fetchOrganizations: api.fetchOrganizations,
}));
vi.mock('@/api/workspaces', () => ({ fetchWorkspace: api.fetchWorkspace }));
// The rule setting fetches on its own; not what is tested here.
vi.mock('@/components/dashboard/WorkspaceReviewSetting', () => ({
  default: () => <p>The workspace rule</p>,
}));

const ORGAN: Label = {
  id: 'l1',
  workspace_id: 'ws1',
  name: 'Organ',
  color: '#3b82f6',
  label_type: 'shape',
  description: null,
  sort_order: 0,
  free_text: false,
  category_id: 1,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

function renderPage(at = '/org/org-a/ws/ws1/labels') {
  return renderWithProviders(<LabelsPage />, {
    path: '/org/:orgSlug/ws/:workspaceId/labels/:section?',
    at: at,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: 'u1', is_superuser: false } as never });
  api.fetchLabels.mockResolvedValue([ORGAN]);
  api.fetchOrganization.mockResolvedValue({
    id: 'o1',
    slug: 'org-a',
    name: 'Org A',
    my_role: 'owner',
  });
  api.fetchOrganizations.mockResolvedValue([
    { id: 'o1', slug: 'org-a', name: 'Org A', my_role: 'owner' },
  ]);
  api.fetchWorkspace.mockResolvedValue({ id: 'ws1', organization_id: 'o1', name: 'Main WS' });
  api.updateLabel.mockImplementation(async (id: string, patch: Partial<Label>) => ({
    ...ORGAN,
    id,
    ...patch,
  }));
});

// Annotators cannot create labels, so a workspace with no labels tells them who
// creates them instead of "Create labels to categorize annotations".
describe('a workspace with no labels', () => {
  it('tells an annotator who creates them, not to create them', async () => {
    api.fetchLabels.mockResolvedValue([]);
    api.fetchOrganizations.mockResolvedValue([
      { id: 'o1', slug: 'org-a', name: 'Org A', my_role: 'annotator' },
    ]);
    renderPage();
    expect(
      await screen.findByText(
        'No shape labels yet. Labels appear here once an owner, admin or manager creates them.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /New label/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Final set at review/ })).not.toBeInTheDocument();
  });
});

describe('the tabs', () => {
  const PHASE: Label = { ...ORGAN, id: 'e1', name: 'Dissection', label_type: 'event' };

  it('has one for each kind of label, one for the ontology and one for the final set', async () => {
    api.fetchLabels.mockResolvedValue([ORGAN, PHASE]);
    renderPage();
    await screen.findByText('Organ');
    expect(screen.getAllByRole('tab').map((t) => t.textContent?.trim())).toEqual([
      'Shape1',
      'Event1',
      'Text',
      'Ontology',
      'Final set at review',
    ]);
    expect(screen.queryByText('Dissection')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /Event/ }));
    expect(await screen.findByText('Dissection')).toBeInTheDocument();
    expect(screen.queryByText('Organ')).not.toBeInTheDocument();
  });

  it('makes a new label of the kind of the tab', async () => {
    api.fetchLabels.mockResolvedValue([ORGAN, PHASE]);
    renderPage('/org/org-a/ws/ws1/labels/event');
    await screen.findByText('Dissection');
    fireEvent.click(screen.getByRole('button', { name: /New label/ }));
    expect(within(screen.getByRole('dialog')).getByLabelText<HTMLSelectElement>('Type').value).toBe(
      'event',
    );
  });

  it('shows every label with its description in the ontology', async () => {
    api.fetchLabels.mockResolvedValue([{ ...ORGAN, description: 'The gallbladder' }, PHASE]);
    renderPage('/org/org-a/ws/ws1/labels/ontology');
    expect(await screen.findByText('The gallbladder')).toBeInTheDocument();
    expect(screen.getByText('Dissection')).toBeInTheDocument();
    expect(screen.getByText('No description')).toBeInTheDocument();
    expect(screen.queryByText('The workspace rule')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /New label/ })).not.toBeInTheDocument();
  });

  it('has the rule of the final set in a tab of its own', async () => {
    api.fetchLabels.mockResolvedValue([ORGAN, PHASE]);
    renderPage('/org/org-a/ws/ws1/labels/ontology');
    await screen.findByText('Dissection');
    fireEvent.click(await screen.findByRole('tab', { name: /Final set at review/ }));
    expect(await screen.findByText('The workspace rule')).toBeInTheDocument();
    expect(screen.queryByText('Dissection')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /New label/ })).not.toBeInTheDocument();
  });

  it('opens the Models page from an old link to its tab', async () => {
    render(
      <QueryClientProvider client={testQueryClient()}>
        <MemoryRouter initialEntries={['/org/org-a/ws/ws1/labels?tab=export']}>
          <Routes>
            <Route path="/org/:orgSlug/ws/:workspaceId/labels/:section?" element={<LabelsPage />} />
            <Route path="/org/:orgSlug/ws/:workspaceId/models/*" element={<p>Models page</p>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Models page')).toBeInTheDocument();
  });
});

async function openEdit() {
  renderPage();
  await screen.findByText('Organ');
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  return screen.getByRole('dialog');
}

describe('a new label', () => {
  it('starts with a colour the workspace does not use yet', async () => {
    api.createLabel.mockResolvedValue({});
    // Red, the first preset colour, is already taken.
    api.fetchLabels.mockResolvedValue([{ ...ORGAN, color: '#ef4444' }]);
    renderPage();
    await screen.findByText('Organ');
    fireEvent.click(screen.getByRole('button', { name: /New label/ }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Liver' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(api.createLabel).toHaveBeenCalled());
    expect(api.createLabel.mock.calls[0]![0]).toMatchObject({ color: '#3b82f6' });
  });
});

// A double click on Create (0 ms apart) makes one label, with no second
// request failing with "already exists".
describe('creating a label', () => {
  // Enter in the name field submits the dialog, like clicking Create.
  it('Enter in the name creates it', async () => {
    api.createLabel.mockReturnValue(new Promise(() => {}));
    renderPage();
    await screen.findByText('Organ');
    fireEvent.click(screen.getByRole('button', { name: /New label/ }));
    const box = within(screen.getByRole('dialog')).getByLabelText('Name');
    fireEvent.change(box, { target: { value: 'Liver' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(api.createLabel).toHaveBeenCalledTimes(1));
  });

  it('sends one request for a double click on Create', async () => {
    api.createLabel.mockReturnValue(new Promise(() => {}));
    renderPage();
    await screen.findByText('Organ');
    fireEvent.click(screen.getByRole('button', { name: /New label/ }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Liver' } });
    const create = within(dialog).getByRole('button', { name: 'Create' });
    fireEvent.click(create);
    fireEvent.click(create);
    await waitFor(() => expect(api.createLabel).toHaveBeenCalled());
    await flushPending();
    expect(api.createLabel).toHaveBeenCalledTimes(1);
  });
});

/**
 * The edit form sends only the fields that were changed. Sending every field
 * would put back the old name if a colleague renamed the label while the form
 * was open.
 */
describe('editing a label', () => {
  it('sends only the fields that were changed', async () => {
    const dialog = await openEdit();
    fireEvent.change(within(dialog).getByLabelText('Description (optional)'), {
      target: { value: 'the gallbladder' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
    await waitFor(() => expect(api.updateLabel).toHaveBeenCalled());
    expect(api.updateLabel).toHaveBeenCalledWith('l1', { description: 'the gallbladder' });
  });

  it('sends a rename alone, trimmed', async () => {
    const dialog = await openEdit();
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: ' Liver ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
    await waitFor(() => expect(api.updateLabel).toHaveBeenCalled());
    expect(api.updateLabel).toHaveBeenCalledWith('l1', { name: 'Liver' });
  });

  it('sends nothing when nothing was changed', async () => {
    const dialog = await openEdit();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.updateLabel).not.toHaveBeenCalled();
  });

  it('will not save a name that shows nothing', async () => {
    const dialog = await openEdit();
    fireEvent.change(within(dialog).getByLabelText('Name'), {
      target: { value: String.fromCharCode(0x200b, 0x200b) },
    });
    expect(within(dialog).getByRole('button', { name: 'Update' })).toBeDisabled();
  });
});

describe('the row actions', () => {
  // The actions are hidden until hovered, so they must also show for someone
  // tabbing onto them.
  it('show while one of them has keyboard focus', async () => {
    renderPage();
    await screen.findByText('Organ');
    const actions = screen.getByRole('button', { name: 'Edit' }).parentElement!;
    expect(actions).toHaveClass('opacity-0', 'group-hover:opacity-100', 'focus-within:opacity-100');
  });
});

/**
 * A deep link to a workspace that cannot be opened shows a problem page, not
 * "No labels yet" and a New label button as if the workspace existed and were
 * empty.
 */
describe('a labels address that does not fit', () => {
  it.each([403, 404, 422])('says the workspace cannot be opened on a %s', async (status) => {
    api.fetchWorkspace.mockRejectedValue({ response: { status } });
    api.fetchLabels.mockRejectedValue({ response: { status } });
    renderPage();
    expect(
      await screen.findByText('This workspace does not exist or you do not have access to it.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('No labels yet')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /new label/i })).not.toBeInTheDocument();
  });

  it('says the organization cannot be opened when it is not theirs', async () => {
    api.fetchOrganization.mockRejectedValue({ response: { status: 403 } });
    api.fetchWorkspace.mockRejectedValue({ response: { status: 403 } });
    renderPage('/org/other/ws/ws9/labels');
    expect(
      await screen.findByText('This workspace does not exist or you do not have access to it.'),
    ).toBeInTheDocument();
  });
});

// The Free text label is always there for writing on frames. It cannot be
// deleted, because unsaved texts under it could then never be saved, and its
// type cannot change, because its texts would become shapes.
describe('Free text', () => {
  const FREE: Label = {
    ...ORGAN,
    id: 'f1',
    name: 'Free text',
    label_type: 'text',
    free_text: true,
  };

  it('can be renamed, not deleted, and keeps its type', async () => {
    api.fetchLabels.mockResolvedValue([FREE]);
    renderPage('/org/org-a/ws/ws1/labels/text');
    await screen.findByText('Free text');
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('Type')).toBeDisabled();
    expect(within(dialog).getByLabelText('Name')).not.toBeDisabled();
  });
});
