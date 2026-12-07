import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { User } from '@/types';

const { api } = vi.hoisted(() => ({
  api: {
    adminUserMemberships: vi.fn(),
    adminListOrganizations: vi.fn(),
    adminRemoveMember: vi.fn(),
  },
}));
vi.mock('@/api/admin', () => ({
  ADMIN_PAGE_SIZE: 50,
  adminAddMember: vi.fn(),
  adminUpdateMemberRole: vi.fn(),
  ...api,
}));

import ManageMembershipsModal from './ManageMembershipsModal';
import { renderWithProviders } from '../../test/render';

const ANN = { id: 'u1', full_name: 'Ann Smith', email: 'ann@example.com' } as User;

function renderModal() {
  renderWithProviders(<ManageMembershipsModal user={ANN} onClose={() => {}} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  api.adminUserMemberships.mockResolvedValue([
    {
      org: { id: 'o1', slug: 'lab', name: 'The Lab' },
      member: { id: 'm1', role: 'annotator' },
    },
  ]);
  api.adminListOrganizations.mockResolvedValue({ items: [], total: 0 });
  api.adminRemoveMember.mockResolvedValue(undefined);
});

describe('removing a membership from the admin Assign dialog', () => {
  // Removing a membership also removes the person's assignments, so the bin button asks for
  // confirmation first.
  it('asks first, saying what removal does', async () => {
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from The Lab' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      /Remove Ann Smith from The Lab\? .*except as an annotator of samples in review or approved: there their work still counts, until a sample is sent back\. A sample whose other annotators have all finished may then become complete\./,
    );
    expect(api.adminRemoveMember).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.adminRemoveMember).not.toHaveBeenCalled();
  });

  it('removes the membership once confirmed', async () => {
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from The Lab' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }),
    );
    await waitFor(() => expect(api.adminRemoveMember).toHaveBeenCalledWith('lab', 'm1'));
  });
});

describe('finding an organization in the admin Assign dialog', () => {
  it('limits the search box to the length the server accepts', async () => {
    renderModal();
    expect(await screen.findByLabelText('Find an organization by name or slug')).toHaveAttribute(
      'maxLength',
      '320',
    );
  });

  // A failed search must show an error, not "No organization to add matches this search".
  it('says when the search could not be run', async () => {
    api.adminListOrganizations.mockRejectedValue({ response: { status: 414 } });
    renderModal();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This search could not be run: That was too long for the server to take. Shorten it and try again.',
    );
    expect(screen.getByRole('option', { name: 'The search could not be run' })).toBeInTheDocument();
  });
});
