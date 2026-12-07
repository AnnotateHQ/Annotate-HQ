import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import type { OrganizationDetail } from '@/types';

const { adminDeleteOrganization } = vi.hoisted(() => ({ adminDeleteOrganization: vi.fn() }));
vi.mock('@/api/admin', () => ({ adminDeleteOrganization }));

import DeleteOrgModal from './DeleteOrgModal';
import { flushPending, renderWithProviders } from '../../test/render';

const ORG = { id: 'o1', slug: 'lab', name: 'Lab', members: [] } as unknown as OrganizationDetail;

beforeEach(() => adminDeleteOrganization.mockReset());

// A double click on "Delete organization" must send the delete only once, so the audit log
// gets a single entry.
describe('deleting an organization from the Admin Panel with a double click', () => {
  it('sends the delete once, and again after a refusal', async () => {
    let answer: (v: unknown) => void = () => {};
    adminDeleteOrganization.mockReturnValueOnce(
      new Promise((_resolve, reject) => (answer = reject)),
    );
    renderWithProviders(<DeleteOrgModal org={ORG} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText(/Type the name/), { target: { value: 'LAB' } });
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'pw' } });
    const send = screen.getByRole('button', { name: /Delete organization/ });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(adminDeleteOrganization).toHaveBeenCalled());
    await flushPending();
    expect(adminDeleteOrganization).toHaveBeenCalledTimes(1);
    // After a refusal (a wrong password, for example), the delete can be sent again.
    answer({ response: { status: 403, data: { detail: 'Incorrect password' } } });
    expect(await screen.findByText('Incorrect password')).toBeInTheDocument();
    adminDeleteOrganization.mockResolvedValue(undefined);
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'pw2' } });
    fireEvent.click(screen.getByRole('button', { name: /Delete organization/ }));
    await waitFor(() => expect(adminDeleteOrganization).toHaveBeenCalledTimes(2));
  });
});
