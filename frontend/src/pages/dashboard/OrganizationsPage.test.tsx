import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import OrganizationsPage from './OrganizationsPage';
import { useAuthStore } from '@/stores/authStore';
import { flushPending } from '../../test/render';

const { api } = vi.hoisted(() => ({
  api: { fetchOrganizations: vi.fn(), createOrganization: vi.fn() },
}));
vi.mock('@/api/organizations', () => ({
  fetchOrganizations: api.fetchOrganizations,
  createOrganization: api.createOrganization,
}));

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <OrganizationsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: 'u1', email: 'new@example.com' } as never });
});

describe('OrganizationsPage, for someone in no organization', () => {
  // How to be added comes first, so a new annotator does not make an empty
  // organization instead of joining the team's.
  it('says first how to be added to the team, with the email to give', async () => {
    api.fetchOrganizations.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText('You are not in an organization yet')).toBeInTheDocument();
    expect(screen.getByText(/ask one of its managers to add you/)).toBeInTheDocument();
    expect(screen.getByText('new@example.com')).toBeInTheDocument();
    // Creating one is the second offer, and the only one.
    expect(screen.queryByRole('button', { name: /new organization/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /create an organization/i }));
    expect(screen.getByLabelText('Organization name')).toBeInTheDocument();
  });

  // On a fresh install there is nobody to ask, so the first administrator is
  // told to create the organization rather than to ask a manager.
  it('tells a platform administrator to create the organization', async () => {
    useAuthStore.setState({
      user: { id: 'u1', email: 'admin@example.com', is_superuser: true } as never,
    });
    api.fetchOrganizations.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText('You are not in an organization yet')).toBeInTheDocument();
    expect(screen.queryByText(/ask one of its managers/)).not.toBeInTheDocument();
    expect(screen.getByText(/create your team.s organization/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /create an organization/i }));
    expect(screen.getByLabelText('Organization name')).toBeInTheDocument();
  });

  // The page polls, so "It appears here once you are added" comes true without
  // a reload.
  it('asks again every 25 s while there is none, and shows it once added', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      api.fetchOrganizations.mockResolvedValue([]);
      renderPage();
      expect(await screen.findByText('You are not in an organization yet')).toBeInTheDocument();
      api.fetchOrganizations.mockResolvedValue([
        { id: 'o1', slug: 'lab', name: 'Surgical Lab', my_role: 'annotator', member_count: 3 },
      ]);
      await act(() => vi.advanceTimersByTimeAsync(26_000));
      await waitFor(() =>
        expect(screen.queryByText('You are not in an organization yet')).not.toBeInTheDocument(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('fills the slug from a name with accents, keeping its letters', async () => {
    api.fetchOrganizations.mockResolvedValue([]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /create an organization/i }));
    fireEvent.change(screen.getByLabelText('Organization name'), {
      target: { value: 'Ünïcödé façade' },
    });
    expect(screen.getByLabelText('Slug')).toHaveValue('unicode-facade');
  });

  // Checked in the page, instead of showing the server's "String should match
  // pattern '^[a-z0-9]+(?:-[a-z0-9]+)*$'".
  it('says what a slug may contain, and will not send one the server would refuse', async () => {
    api.fetchOrganizations.mockResolvedValue([]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /create an organization/i }));
    fireEvent.change(screen.getByLabelText('Organization name'), { target: { value: 'Lab' } });
    fireEvent.change(screen.getByLabelText('Slug'), { target: { value: 'My--Lab' } });
    expect(screen.getByText(/lower-case letters, digits and single hyphens/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });
});

// A double click on Create (0 ms apart) makes one organization, with no second
// request failing with "already exists".
describe('creating an organization', () => {
  it('sends one request for a double click on Create', async () => {
    api.fetchOrganizations.mockResolvedValue([]);
    api.createOrganization.mockReturnValue(new Promise(() => {}));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /create an organization/i }));
    fireEvent.change(screen.getByLabelText('Organization name'), { target: { value: 'Lab' } });
    const create = screen.getByRole('button', { name: 'Create' });
    fireEvent.click(create);
    fireEvent.click(create);
    await waitFor(() => expect(api.createOrganization).toHaveBeenCalled());
    await flushPending();
    expect(api.createOrganization).toHaveBeenCalledTimes(1);
  });

  // Enter in the name field submits the dialog, like clicking Create.
  it('Enter in the name creates it, once the form is complete', async () => {
    api.fetchOrganizations.mockResolvedValue([]);
    api.createOrganization.mockReturnValue(new Promise(() => {}));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /create an organization/i }));
    const box = screen.getByLabelText('Organization name');
    fireEvent.keyDown(box, { key: 'Enter' });
    await flushPending();
    expect(api.createOrganization).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: 'Lab' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() =>
      expect(api.createOrganization).toHaveBeenCalledWith({ name: 'Lab', slug: 'lab' }),
    );
  });
});
