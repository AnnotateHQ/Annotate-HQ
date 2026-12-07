import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import ResourceProblem from './ResourceProblem';
import { useAuthStore } from '@/stores/authStore';

function show(error: unknown, onRetry = vi.fn()) {
  render(
    <MemoryRouter>
      <ResourceProblem kind="organization" error={error} onRetry={onRetry} />
    </MemoryRouter>,
  );
  return onRetry;
}

describe('ResourceProblem', () => {
  afterEach(() => vi.restoreAllMocks());

  // A request that got no response must not be shown as the organization not existing, or
  // as the person not being a member of it.
  it('says the server could not be reached for a request without an answer, and offers to retry', () => {
    const onRetry = show({ isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error' });
    expect(screen.getByText('The server could not be reached.')).toBeInTheDocument();
    expect(screen.queryByText(/does not exist/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('says the same when the browser is offline and the query never ran', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    show(null);
    expect(screen.getByText('The server could not be reached.')).toBeInTheDocument();
  });

  it('keeps "does not exist or you are not a member" for a real 403 or 404', () => {
    for (const status of [403, 404]) {
      const { unmount } = render(
        <MemoryRouter>
          <ResourceProblem kind="organization" error={{ response: { status } }} />
        </MemoryRouter>,
      );
      expect(
        screen.getByText('This organization does not exist or you are not a member.'),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      unmount();
    }
  });

  // After a failed renewal, the raw server text ("Invalid or expired token") must not be
  // shown.
  it('says the session could not be renewed, never the raw token text, and offers to sign in', () => {
    useAuthStore.setState({
      status: 'authenticated',
      user: { id: 'u1', email: 'a@example.com', full_name: 'Ann' } as never,
      lostUser: null,
    });
    show({ response: { status: 401, data: { detail: 'Invalid or expired token' } } });
    expect(screen.getByText('Your session could not be renewed.')).toBeInTheDocument();
    expect(screen.queryByText(/expired token/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    // The page is kept behind the sign-in panel for the same person.
    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(useAuthStore.getState().lostUser?.id).toBe('u1');
  });
});
