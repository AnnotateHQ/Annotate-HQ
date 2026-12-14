import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AccountPage from './AccountPage';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

const { api } = vi.hoisted(() => ({ api: { updateMe: vi.fn(), changePassword: vi.fn() } }));
vi.mock('@/api/auth', () => ({ updateMe: api.updateMe, changePassword: api.changePassword }));

const USER = {
  id: 'u1',
  email: 'ann@example.com',
  full_name: 'Ann Smith',
  is_active: true,
  is_superuser: false,
  created_at: '2026-01-01T00:00:00Z',
};

function renderPage() {
  const qc = new QueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <AccountPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: USER });
  // As the server: the whole user back, with what was sent changed.
  api.updateMe.mockImplementation(async (body: Record<string, string | undefined>) => ({
    ...useAuthStore.getState().user,
    ...(body.full_name !== undefined && { full_name: body.full_name }),
    ...(body.email !== undefined && { email: body.email }),
  }));
});

/**
 * A blank full name is refused before saving, with a clear message. A name of
 * spaces would leave an empty avatar in the sidebar, and the server answers an
 * empty one with the raw "String should have at least 1 character".
 */
describe('AccountPage full name', () => {
  it.each([
    ['spaces', '   '],
    ['nothing', ''],
    ['invisible characters', String.fromCharCode(0x200b, 0x200e)],
  ])('will not save a name of %s, and says why', (_what, value) => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Full Name'), { target: { value } });
    expect(screen.getByText('Your name cannot be empty.')).toBeInTheDocument();
    const save = screen.getByRole('button', { name: /save changes/i });
    expect(save).toBeDisabled();
    fireEvent.submit(save.closest('form')!);
    expect(api.updateMe).not.toHaveBeenCalled();
  });

  it('saves a real name, trimmed', async () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Full Name'), { target: { value: '  Ann Jones ' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(api.updateMe).toHaveBeenCalled());
    expect(api.updateMe.mock.calls[0]?.[0]).toMatchObject({ full_name: 'Ann Jones' });
  });
});

describe('AccountPage email', () => {
  // The server stores addresses in lower case, so the same address in other
  // capitals is not a change and does not ask for the password.
  it('the same address in other capitals is no change', () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: ' Ann@Example.COM ' } });
    expect(screen.queryByLabelText('Current password')).toBeNull();
    expect(screen.getByRole('button', { name: /save changes/i })).toBeDisabled();
  });

  // Checked in the page, instead of showing the server's "value is not a valid
  // email address: ...".
  it.each([
    ['empty', ''],
    ['without a domain', 'ann@example'],
  ])('an address that is %s is said under the field, and not sent', (_what, value) => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value } });
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pw' } });
    expect(
      screen.getByText('Enter a full email address, like name@example.com.'),
    ).toBeInTheDocument();
    const save = screen.getByRole('button', { name: /save changes/i });
    expect(save).toBeDisabled();
    fireEvent.submit(save.closest('form')!);
    expect(api.updateMe).not.toHaveBeenCalled();
  });

  it('a new address is sent trimmed, with the password', async () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: ' ann@new.example ' } });
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(api.updateMe).toHaveBeenCalled());
    expect(api.updateMe.mock.calls[0]?.[0]).toMatchObject({
      email: 'ann@new.example',
      current_password: 'pw',
    });
  });

  // A new email ends every session, as a new password does: the message says so.
  it('says to sign in again after a new address, and only then', async () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ann@new.example' } });
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((x) => x.message)).toContain(
        'Email changed. Sign in again with the new one.',
      ),
    );
    useToastStore.setState({ toasts: [] });
    fireEvent.change(screen.getByLabelText('Full Name'), { target: { value: 'Ann Jones' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((x) => x.message)).toEqual(['Profile updated']),
    );
  });
});

describe('AccountPage limits', () => {
  // The field stops at the server's limit of 200 characters, so the save is
  // not refused.
  it('stops the name at what the server takes', () => {
    renderPage();
    expect(screen.getByLabelText('Full Name')).toHaveAttribute('maxLength', '200');
  });

  // These addresses get a specific message rather than the general "Enter a
  // full email address".
  it.each([
    ['a..b@example.com', 'An email address cannot have two dots in a row.'],
    [
      'x@corp.test',
      'This domain cannot receive mail: it is kept for tests and private networks. Use an address that does.',
    ],
  ])('says what is wrong with %j in its own words', (value, text) => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value } });
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  // The message explains why the button stays disabled.
  it('says a new password is too short, under the field', () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Current Password'), { target: { value: 'old' } });
    fireEvent.change(screen.getByLabelText('New Password'), { target: { value: 'Short1' } });
    fireEvent.change(screen.getByLabelText('Confirm New Password'), {
      target: { value: 'Short1' },
    });
    expect(
      screen.getByText('A new password needs at least 12 characters (6 so far).'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /change password/i })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('New Password'), { target: { value: 'LongEnough123' } });
    expect(screen.queryByText(/needs at least 12 characters/)).not.toBeInTheDocument();
  });
});
