import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import LoginPage from './LoginPage';
import RegisterPage from './RegisterPage';
import { useAuthStore } from '@/stores/authStore';

const { api } = vi.hoisted(() => ({
  api: {
    login: vi.fn(),
    register: vi.fn(),
    fetchAuthStatus: vi.fn(),
    establishSession: vi.fn(),
    bootstrapSession: vi.fn(),
  },
}));
vi.mock('@/api/auth', () => ({
  login: api.login,
  register: api.register,
  fetchAuthStatus: api.fetchAuthStatus,
}));
vi.mock('@/api/session', () => ({
  establishSession: api.establishSession,
  bootstrapSession: api.bootstrapSession,
}));

function Where() {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{pathname + search}</p>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

const signedIn = () =>
  useAuthStore.setState({ status: 'authenticated', accessToken: 't', user: { id: 'u' } as never });

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ status: 'anonymous', unreachable: false, accessToken: null, user: null });
  api.fetchAuthStatus.mockResolvedValue({ registration_open: true });
  api.bootstrapSession.mockResolvedValue(undefined);
  api.login.mockResolvedValue({ access_token: 'tok' });
  api.register.mockResolvedValue({ id: 'u' });
  // Like the real establishSession, the mock ends by marking the store as
  // signed in.
  api.establishSession.mockImplementation(async () => signedIn());
});

async function signInWithForm() {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@example.com' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  });
}

describe('LoginPage', () => {
  // The version shown is the frontend's (package.json), and the server's
  // (pyproject.toml) must be the same.
  it('shows the version, the same as the server’s', async () => {
    renderAt('/login');
    expect(await screen.findByText(`Version ${__APP_VERSION__} - Research`)).toBeInTheDocument();
    expect(__APP_VERSION__).toMatch(/^\d+\.\d+\.\d+$/);
    const pyproject = readFileSync(
      path.resolve(__dirname, '../../../../backend/pyproject.toml'),
      'utf8',
    );
    expect(pyproject).toMatch(new RegExp(`^version = "${__APP_VERSION__}"$`, 'm'));
  });

  it('goes back to the page that was asked for', async () => {
    renderAt('/login?next=%2Forg%2Flab%2Fws%2Fw1%3Ftab%3Dmodels');
    await signInWithForm();
    expect(screen.getByTestId('where')).toHaveTextContent('/org/lab/ws/w1?tab=models');
  });

  it('goes home when nothing was asked for', async () => {
    renderAt('/login');
    await signInWithForm();
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/$/);
  });

  it('never leaves the site, whatever ?next= says', async () => {
    renderAt('/login?next=%2F%2Fevil.example%2Fsteal');
    await signInWithForm();
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/$/);
  });

  it('takes someone already signed in on, without the form', () => {
    signedIn();
    renderAt('/login?next=%2Fassignments');
    expect(screen.getByTestId('where')).toHaveTextContent('/assignments');
    expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument();
  });

  it('asks the server whether a session can be resumed', () => {
    renderAt('/login');
    expect(api.bootstrapSession).toHaveBeenCalled();
  });

  it('keeps the page asked for on the way to registering', async () => {
    renderAt('/login?next=%2Fassignments');
    expect(await screen.findByRole('link', { name: 'Register' })).toHaveAttribute(
      'href',
      '/register?next=%2Fassignments',
    );
  });

  it('names itself in the browser tab', () => {
    renderAt('/login');
    expect(document.title).toBe('Sign in - Annotate HQ');
  });

  it('lets a password manager fill in the saved sign-in', () => {
    renderAt('/login');
    expect(screen.getByLabelText('Email')).toHaveAttribute('autocomplete', 'username');
    expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'current-password');
  });

  // Without these checks, both would come back as the server's validation
  // text: "value is not a valid email address: ..." and "String should have at
  // most 128 characters".
  it.each([
    [
      'an address without a domain',
      'a@b',
      'secret',
      'Enter a full email address, like name@example.com.',
    ],
    [
      'a password over 128 characters',
      'a@example.com',
      'x'.repeat(129),
      'Passwords are at most 128 characters.',
    ],
  ])(
    'says what is wrong with %s, without asking the server',
    async (_what, email, password, text) => {
      renderAt('/login');
      fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } });
      fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
      await act(async () => {
        fireEvent.submit(screen.getByRole('button', { name: 'Sign in' }).closest('form')!);
      });
      expect(screen.getByRole('alert')).toHaveTextContent(text);
      expect(api.login).not.toHaveBeenCalled();
    },
  );
});

describe('RegisterPage', () => {
  it('takes someone already signed in on, without the form', () => {
    signedIn();
    renderAt('/register');
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/$/);
  });

  it('keeps the page asked for when registration is closed', async () => {
    api.fetchAuthStatus.mockResolvedValue({ registration_open: false });
    render(
      <MemoryRouter initialEntries={['/register?next=%2Fassignments']}>
        <Routes>
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/login" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId('where')).toHaveTextContent('/login?next=%2Fassignments');
  });

  it('asks the browser for a new password, not a saved one', () => {
    renderAt('/register');
    expect(screen.getByLabelText('Email')).toHaveAttribute('autocomplete', 'username');
    expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'new-password');
  });

  // `required` lets a name of spaces through.
  it.each([
    ['spaces', '   '],
    ['invisible characters', String.fromCharCode(0x200b, 0x200b)],
  ])('refuses a full name of %s', async (_what, value) => {
    renderAt('/register');
    fireEvent.change(screen.getByLabelText('Full name'), { target: { value } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'Abcdefghijk1' } });
    await act(async () => {
      fireEvent.submit(screen.getByRole('button', { name: 'Create account' }).closest('form')!);
    });
    expect(screen.getByText('Enter your full name.')).toBeInTheDocument();
    expect(api.register).not.toHaveBeenCalled();
  });

  it('registers with the name trimmed, then goes to the page asked for', async () => {
    renderAt('/register?next=%2Fassignments');
    fireEvent.change(screen.getByLabelText('Full name'), { target: { value: ' Ann ' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'Abcdefghijk1' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    });
    expect(api.register).toHaveBeenCalledWith('a@example.com', 'Abcdefghijk1', 'Ann');
    expect(screen.getByTestId('where')).toHaveTextContent('/assignments');
  });
});
