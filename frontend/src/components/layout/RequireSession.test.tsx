import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import RequireSession from './RequireSession';
import { useAuthStore } from '@/stores/authStore';

const { mockBootstrap } = vi.hoisted(() => ({ mockBootstrap: vi.fn() }));
vi.mock('@/api/session', () => ({ bootstrapSession: mockBootstrap }));
vi.mock('@/api/auth', () => ({ logout: vi.fn().mockResolvedValue(undefined) }));

function LoginProbe() {
  const { search } = useLocation();
  return <p>login page {search}</p>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/org/:orgSlug/ws/:workspaceId"
          element={
            <RequireSession>
              <p>the protected page</p>
            </RequireSession>
          }
        />
        <Route path="/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('RequireSession', () => {
  beforeEach(() => {
    mockBootstrap.mockReset().mockResolvedValue(undefined);
    useAuthStore.setState({
      status: 'booting',
      unreachable: false,
      accessToken: null,
      user: null,
      lostUser: null,
    });
  });

  // Signing in from a deep link returns to that page, not the home page.
  it('sends a signed-out visitor to sign in with the page asked for kept', () => {
    renderAt('/org/lab/ws/w1?tab=models');
    expect(screen.queryByText(/login page/)).toBeNull(); // still booting: nothing decided
    act(() => useAuthStore.setState({ status: 'anonymous' }));
    expect(screen.getByText(/login page/)).toHaveTextContent(
      'login page ?next=%2Forg%2Flab%2Fws%2Fw1%3Ftab%3Dmodels',
    );
  });

  // After a sign-out, the next person to sign in on that computer must not land on the page
  // the previous person had left, which they may not be allowed to see.
  it('a sign-out here goes to the login page without the page that was open', () => {
    useAuthStore.setState({
      status: 'authenticated',
      accessToken: 't',
      user: { id: 'u' } as never,
    });
    renderAt('/org/lab/ws/w1');
    act(() => void useAuthStore.getState().logout());
    expect(screen.getByText(/login page/)).toHaveTextContent(/^login page$/);
  });

  it('shows the page to a signed-in person', () => {
    useAuthStore.setState({
      status: 'authenticated',
      accessToken: 't',
      user: { id: 'u' } as never,
    });
    renderAt('/org/lab/ws/w1');
    expect(screen.getByText('the protected page')).toBeInTheDocument();
  });

  it('leaves the "cannot reach the server" offer to AuthGuard', () => {
    useAuthStore.setState({ status: 'anonymous', unreachable: true });
    renderAt('/org/lab/ws/w1');
    expect(screen.getByText(/cannot reach its server/)).toBeInTheDocument();
  });

  it('leaves a page kept for a session that ended on its own to AuthGuard', () => {
    useAuthStore.setState({
      status: 'anonymous',
      lostUser: { id: 'u1', email: 'ann@example.com', full_name: 'Ann' },
    });
    renderAt('/org/lab/ws/w1');
    expect(screen.queryByText(/login page/)).toBeNull();
    expect(screen.getByText('Your session has ended')).toBeInTheDocument();
  });
});
