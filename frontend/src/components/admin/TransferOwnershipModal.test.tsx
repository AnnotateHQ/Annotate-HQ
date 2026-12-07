import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { useToastStore } from '@/stores/toastStore';
import type { OrganizationDetail } from '@/types';

const { adminTransferOwnership } = vi.hoisted(() => ({ adminTransferOwnership: vi.fn() }));
vi.mock('@/api/admin', () => ({ adminTransferOwnership }));

import TransferOwnershipModal from './TransferOwnershipModal';
import { renderWithProviders } from '../../test/render';

const ORG = {
  id: 'o1',
  slug: 'lab',
  name: 'The Lab',
  description: null,
  logo_url: null,
  created_at: '2026-10-01T00:00:00Z',
  my_role: null,
  members: [
    { id: 'm1', user_id: 'u-owner', role: 'owner', full_name: 'Olga', email: 'o@example.com' },
    { id: 'm2', user_id: 'u-admin', role: 'admin', full_name: 'Adam', email: 'a@example.com' },
    { id: 'm3', user_id: 'u-ann', role: 'annotator', full_name: null, email: 'n@example.com' },
  ],
} as OrganizationDetail;

function renderModal(org: OrganizationDetail = ORG) {
  const onClose = vi.fn();
  renderWithProviders(<TransferOwnershipModal org={org} onClose={onClose} />);
  return { onClose };
}

beforeEach(() => {
  adminTransferOwnership.mockReset().mockResolvedValue(undefined);
  useToastStore.setState({ toasts: [] });
});

// The platform administrator can transfer ownership, so an organization whose owner has left
// can still get a new owner.
describe('transferring ownership from the Admin Panel', () => {
  it('offers the members who are not the owner, and says what happens to the owner', () => {
    renderModal();
    const options = Array.from(screen.getByLabelText<HTMLSelectElement>('New owner').options).map(
      (o) => o.textContent,
    );
    expect(options).toEqual([
      'Select a member…',
      'Adam, a@example.com (Admin)',
      'n@example.com (Annotator)',
    ]);
    expect(screen.getByText(/The current owner, Olga, becomes an admin\./)).toBeInTheDocument();
  });

  // Two members with the same name must be told apart in the list, so each option also shows
  // the email.
  it('tells two members of the same name apart by their email', () => {
    renderModal({
      ...ORG,
      members: [
        ORG.members[0]!,
        {
          id: 'm4',
          user_id: 'u-s1',
          role: 'annotator',
          full_name: 'Sam Lee',
          email: 's1@example.com',
        },
        {
          id: 'm5',
          user_id: 'u-s2',
          role: 'annotator',
          full_name: 'Sam Lee',
          email: 's2@example.com',
        },
      ],
    });
    const options = Array.from(screen.getByLabelText<HTMLSelectElement>('New owner').options).map(
      (o) => o.textContent,
    );
    expect(options).toEqual([
      'Select a member…',
      'Sam Lee, s1@example.com (Annotator)',
      'Sam Lee, s2@example.com (Annotator)',
    ]);
  });

  it("sends the chosen person's user id and the admin's own password", async () => {
    const { onClose } = renderModal();
    const send = screen.getByRole('button', { name: 'Transfer ownership' });
    expect(send).toBeDisabled();
    fireEvent.change(screen.getByLabelText('New owner'), { target: { value: 'u-admin' } });
    expect(send).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'MyOwnPass123' } });
    fireEvent.click(send);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(adminTransferOwnership).toHaveBeenCalledTimes(1);
    expect(adminTransferOwnership).toHaveBeenCalledWith('lab', 'u-admin', 'MyOwnPass123');
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      'Adam is now the owner of The Lab',
    ]);
  });

  it('Enter in the password box sends it', async () => {
    renderModal();
    fireEvent.change(screen.getByLabelText('New owner'), { target: { value: 'u-ann' } });
    const pw = screen.getByLabelText('Your password');
    fireEvent.change(pw, { target: { value: 'MyOwnPass123' } });
    fireEvent.submit(pw.closest('form')!);
    await waitFor(() =>
      expect(adminTransferOwnership).toHaveBeenCalledWith('lab', 'u-ann', 'MyOwnPass123'),
    );
  });

  it('shows a refusal in the dialog and keeps it open', async () => {
    adminTransferOwnership.mockRejectedValue({
      response: { status: 403, data: { detail: 'Incorrect password. This change was refused.' } },
    });
    const { onClose } = renderModal();
    fireEvent.change(screen.getByLabelText('New owner'), { target: { value: 'u-admin' } });
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Transfer ownership' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Incorrect password. This change was refused.',
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it('an organization with no owner left says so', () => {
    renderModal({ ...ORG, members: ORG.members.slice(1) });
    expect(screen.getByText(/It has no owner now\./)).toBeInTheDocument();
  });

  it('an organization with nobody else to choose says how to add someone', () => {
    renderModal({ ...ORG, members: ORG.members.slice(0, 1) });
    expect(screen.getByText(/no other member to make owner/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Your password')).not.toBeInTheDocument();
  });
});
