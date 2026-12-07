import { describe, it, expect, vi } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import type { User } from '@/types';

const { adminDeleteUser } = vi.hoisted(() => ({ adminDeleteUser: vi.fn() }));
vi.mock('@/api/admin', () => ({ adminUpdateUser: vi.fn(), adminDeleteUser }));

import EditUserModal from './EditUserModal';
import { flushPending, renderWithProviders } from '../../test/render';

const ANN = {
  id: 'u1',
  full_name: 'Ann Smith',
  email: 'ann@example.com',
  is_active: true,
  is_superuser: false,
} as User;

// A double click on "Confirm delete" must send the delete only once, so the audit log gets
// a single entry.
describe('deleting an account with a double click', () => {
  it('sends the delete once', async () => {
    adminDeleteUser.mockReturnValue(new Promise(() => {}));
    renderWithProviders(<EditUserModal user={ANN} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Delete this account/ }));
    const passwords = document.querySelectorAll<HTMLInputElement>('input[type="password"]');
    fireEvent.change(passwords[passwords.length - 1]!, { target: { value: 'pw' } });
    const send = screen.getByRole('button', { name: 'Confirm delete' });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(adminDeleteUser).toHaveBeenCalled());
    await flushPending();
    expect(adminDeleteUser).toHaveBeenCalledTimes(1);
  });
});
