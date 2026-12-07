import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('@/api/admin', () => ({
  adminCreateUser: vi.fn().mockResolvedValue({}),
}));

import { adminCreateUser } from '@/api/admin';
import CreateUserModal from './CreateUserModal';
import { flushPending, renderWithProviders } from '../../test/render';

function renderModal() {
  return renderWithProviders(<CreateUserModal onClose={() => {}} />);
}

function fill(label: RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

// Enter submits every create dialog in the app, and Create user must behave the same way.
describe('CreateUserModal and Enter', () => {
  beforeEach(() => vi.mocked(adminCreateUser).mockClear());

  it('creates the user when Enter is pressed in a box', async () => {
    renderModal();
    fill(/Full name/, 'Jane Doe');
    fill(/^Email/, 'jane@example.com');
    fill(/^Password/, 'Abcdefgh1234');
    fill(/Your own password/, 'Admin1234567');
    fireEvent.submit(screen.getByLabelText(/Full name/).closest('form')!);
    await waitFor(() => expect(adminCreateUser).toHaveBeenCalledTimes(1));
  });

  it('creates nothing while a box is empty', () => {
    renderModal();
    fill(/Full name/, 'Jane Doe');
    fill(/^Email/, 'jane@example.com');
    fill(/^Password/, 'Abcdefgh1234');
    const form = screen.getByLabelText(/Full name/).closest('form');
    expect(form).not.toBeNull();
    fireEvent.submit(form!);
    expect(adminCreateUser).not.toHaveBeenCalled();
  });
});

// A double click on "Create user" must send the request only once. A second request would
// fail with 409 because the email is already taken.
describe('CreateUserModal and a double click', () => {
  beforeEach(() => vi.mocked(adminCreateUser).mockClear());

  it('creates the user once', async () => {
    vi.mocked(adminCreateUser).mockReturnValueOnce(new Promise(() => {}));
    renderModal();
    fill(/Full name/, 'Jane Doe');
    fill(/^Email/, 'jane@example.com');
    fill(/^Password/, 'Abcdefgh1234');
    fill(/Your own password/, 'Admin1234567');
    const send = screen.getByRole('button', { name: 'Create user' });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(adminCreateUser).toHaveBeenCalled());
    await flushPending();
    expect(adminCreateUser).toHaveBeenCalledTimes(1);
  });
});
