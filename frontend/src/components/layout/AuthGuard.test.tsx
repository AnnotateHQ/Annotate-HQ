import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import AuthGuard from './AuthGuard';
import { useAuthStore } from '@/stores/authStore';
import type { User } from '@/types';

const { mockBootstrap, mockEstablish, mockLogin, mockLogout, mockFetchMeWith } = vi.hoisted(() => ({
  mockBootstrap: vi.fn(),
  mockEstablish: vi.fn(),
  mockLogin: vi.fn(),
  mockLogout: vi.fn(),
  mockFetchMeWith: vi.fn(),
}));
vi.mock('@/api/session', () => ({
  bootstrapSession: mockBootstrap,
  establishSession: mockEstablish,
}));
vi.mock('@/api/auth', () => ({
  login: mockLogin,
  logout: mockLogout,
  fetchMeWith: mockFetchMeWith,
}));

const ann = { id: 'u1', email: 'ann@example.com', full_name: 'Ann' } as User;

/** A page with unsaved work of its own, as the editor has. */
function Draft() {
  const [text, setText] = useState('');
  return <input aria-label="draft" value={text} onChange={(e) => setText(e.target.value)} />;
}

function renderDraft() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route
          path="/"
          element={
            <AuthGuard>
              <Draft />
            </AuthGuard>
          }
        />
        <Route path="/login" element={<p>the login page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderGuarded() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route
          path="/"
          element={
            <AuthGuard>
              <p>the protected page</p>
            </AuthGuard>
          }
        />
        <Route path="/login" element={<p>the login page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('AuthGuard', () => {
  beforeEach(() => {
    mockBootstrap.mockReset().mockResolvedValue(undefined);
    useAuthStore.setState({
      status: 'booting',
      unreachable: false,
      rateLimited: false,
      accessToken: null,
      user: null,
      lostUser: null,
    });
  });

  it('while booting, asks the session to resume and decides nothing yet', () => {
    renderGuarded();
    expect(mockBootstrap).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('the protected page')).toBeNull();
    // Sending someone to the login page before the server has answered would
    // flash it at every returning visitor, then take them away again.
    expect(screen.queryByText('the login page')).toBeNull();
  });

  it('once anonymous, redirects to the login page', () => {
    useAuthStore.setState({ status: 'anonymous' });
    renderGuarded();
    expect(screen.getByText('the login page')).toBeInTheDocument();
  });

  it('once authenticated, renders the page', () => {
    useAuthStore.setState({ status: 'authenticated', accessToken: 'tok' });
    renderGuarded();
    expect(screen.getByText('the protected page')).toBeInTheDocument();
  });

  it('follows the boot outcome: loader first, the page once the session resumes', async () => {
    mockBootstrap.mockImplementation(async () => {
      useAuthStore.setState({ status: 'authenticated', accessToken: 'tok' });
    });
    renderGuarded();
    expect(await screen.findByText('the protected page')).toBeInTheDocument();
  });

  it('when the server could not answer, offers to try again instead of the login page', () => {
    useAuthStore.setState({ status: 'anonymous', unreachable: true });
    renderGuarded();
    expect(screen.getByText(/cannot reach its server/)).toBeTruthy();
    expect(screen.queryByText('the login page')).toBeNull();
    screen.getByText('Try again').click();
    expect(useAuthStore.getState().status).toBe('booting');
    expect(mockBootstrap).toHaveBeenCalledTimes(2);
  });

  it('when the server refused for too many requests, says to wait a minute', () => {
    useAuthStore.setState({ status: 'anonymous', unreachable: true, rateLimited: true });
    renderGuarded();
    expect(screen.getByText(/Too many requests/)).toBeTruthy();
    expect(screen.getByText(/Wait a minute/)).toBeTruthy();
    expect(screen.queryByText(/cannot reach its server/)).toBeNull();
    screen.getByText('Try again').click();
    expect(useAuthStore.getState().status).toBe('booting');
    expect(useAuthStore.getState().rateLimited).toBe(false);
  });

  it('a refused session still goes to the login page', () => {
    useAuthStore.setState({ status: 'anonymous', unreachable: false });
    renderGuarded();
    expect(screen.getByText('the login page')).toBeTruthy();
  });
});

describe('a session that ends while the page is open', () => {
  beforeEach(() => {
    mockBootstrap.mockReset().mockResolvedValue(undefined);
    mockLogin.mockReset().mockResolvedValue({ access_token: 'new' });
    mockLogout.mockReset().mockResolvedValue(undefined);
    mockFetchMeWith.mockReset().mockResolvedValue(ann);
    mockEstablish.mockReset().mockImplementation(async (token: string) => {
      useAuthStore.getState().signIn(token, ann);
      return ann;
    });
    useAuthStore.setState({
      status: 'authenticated',
      unreachable: false,
      accessToken: 'tok',
      user: ann,
      lostUser: null,
    });
  });

  // Sending the page to /login would unmount the editor and lose its unsaved work.
  it('keeps the page hidden, and the same person continues after signing in', async () => {
    renderDraft();
    fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'unsaved work' } });
    act(() => useAuthStore.getState().endSession()); // signed out in another tab
    expect(screen.getByText('Your session has ended')).toBeInTheDocument();
    expect(screen.getByText('ann@example.com')).toBeInTheDocument();
    expect(screen.queryByText('the login page')).toBeNull();
    // The page is still mounted behind the panel, and cannot be reached meanwhile.
    expect(screen.getByDisplayValue('unsaved work').closest('[inert]')).not.toBeNull();

    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    });
    expect(mockLogin).toHaveBeenCalledWith('ann@example.com', 'pw');
    expect(screen.queryByText('Your session has ended')).toBeNull();
    expect(screen.getByDisplayValue('unsaved work').closest('[inert]')).toBeNull();
  });

  it('a wrong password says so and keeps the page', async () => {
    mockLogin.mockRejectedValueOnce(new Error('Invalid email or password'));
    renderDraft();
    act(() => useAuthStore.getState().endSession());
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'nope' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid email or password');
    expect(screen.getByText('Your session has ended')).toBeInTheDocument();
  });

  it('signing in as someone else asks first, then gives the page up', () => {
    renderDraft();
    act(() => useAuthStore.getState().endSession());
    fireEvent.click(screen.getByRole('button', { name: 'Sign in as someone else' }));
    expect(screen.getByText(/will be lost/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByText('Your session has ended')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in as someone else' }));
    fireEvent.click(screen.getByRole('button', { name: 'Leave this page' }));
    expect(screen.getByText('the login page')).toBeInTheDocument();
  });

  it('signing out here goes straight to the login page', () => {
    renderDraft();
    act(() => void useAuthStore.getState().logout());
    expect(screen.queryByText('Your session has ended')).toBeNull();
    expect(screen.getByText('the login page')).toBeInTheDocument();
  });
});

/** Opens the panel over a page with unsaved work, as after a sign-out in another tab. */
function endWithUnsavedWork() {
  renderDraft();
  fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'unsaved work' } });
  act(() => useAuthStore.getState().endSession());
}

async function signInOnPanel(password = 'pw') {
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  });
}

describe('signing in again on the panel, checked by account', () => {
  const annRenamed = { ...ann, email: 'ann@new.example.com' };

  beforeEach(() => {
    mockBootstrap.mockReset().mockResolvedValue(undefined);
    mockLogin.mockReset().mockResolvedValue({ access_token: 'new' });
    mockLogout.mockReset().mockResolvedValue(undefined);
    mockFetchMeWith.mockReset();
    mockEstablish.mockReset().mockImplementation(async (token: string) => {
      useAuthStore.getState().signIn(token, annRenamed);
      return annRenamed;
    });
    useAuthStore.setState({
      status: 'authenticated',
      unreachable: false,
      accessToken: 'tok',
      user: ann,
      lostUser: null,
    });
  });

  // The email can change in another tab, or by an admin, while this page is open. The same
  // account signs in with its new email and continues.
  it('the same account with a new email resumes, and the page with it', async () => {
    mockFetchMeWith.mockResolvedValue(annRenamed);
    endWithUnsavedWork();
    fireEvent.click(screen.getByRole('button', { name: 'Changed your email?' }));
    fireEvent.change(screen.getByLabelText('Email'), {
      target: { value: ' ann@new.example.com ' },
    });
    await signInOnPanel();

    expect(mockLogin).toHaveBeenCalledWith('ann@new.example.com', 'pw');
    // The app checks whose account the new token belongs to before anything uses it.
    expect(mockFetchMeWith).toHaveBeenCalledWith('new');
    expect(mockEstablish).toHaveBeenCalledWith('new');
    expect(mockLogout).not.toHaveBeenCalled();
    expect(screen.queryByText('Your session has ended')).toBeNull();
    // The page is still mounted, with its content, and usable again.
    const draft = screen.getByDisplayValue('unsaved work');
    expect(draft.closest('[inert]')).toBeNull();
    expect(useAuthStore.getState().user?.email).toBe('ann@new.example.com');
  });

  // Someone else's password on the panel must not sign them in over Ann's page, which has
  // Ann's unsaved work.
  it('a different account is signed out again and refused, and the page stays', async () => {
    mockFetchMeWith.mockResolvedValue({ id: 'u2', email: 'bob@example.com', full_name: 'Bob' });
    endWithUnsavedWork();
    fireEvent.click(screen.getByRole('button', { name: 'Changed your email?' }));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'bob@example.com' } });
    await signInOnPanel();

    expect(mockLogout).toHaveBeenCalledTimes(1);
    expect(mockEstablish).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('That is a different account');
    expect(screen.getByText('Your session has ended')).toBeInTheDocument();
    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(useAuthStore.getState().lostUser?.id).toBe('u1');
    // The page is still there, hidden and out of reach, with Ann's work.
    expect(screen.getByDisplayValue('unsaved work').closest('[inert]')).not.toBeNull();
  });

  it('an address that is not a full one is said on the panel, without asking the server', async () => {
    endWithUnsavedWork();
    fireEvent.click(screen.getByRole('button', { name: 'Changed your email?' }));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@b' } });
    await signInOnPanel();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Enter a full email address, like name@example.com.',
    );
    expect(mockLogin).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('unsaved work')).toBeInTheDocument();
  });
});
