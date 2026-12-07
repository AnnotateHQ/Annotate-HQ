import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/authStore';
import type { User } from '@/types';
import { installSessionEffects } from '@/sessionEffects';

vi.mock('@/api/session', () => ({ resumeLostSession: vi.fn() }));

installSessionEffects();

const user = { id: 'u1', email: 'a@example.com', full_name: 'A', is_superuser: false } as User;

/**
 * A page kept behind the "Your session has ended" panel sends nothing: its
 * periodic refetches and its refetches on focus wait until someone signs in.
 */
describe('a page kept behind the sign-in panel', () => {
  let client: QueryClient;
  let stop: () => void;
  const fetched = vi.fn(async () => 'data');

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    fetched.mockClear();
    useAuthStore.setState({ status: 'booting', accessToken: null, user: null, lostUser: null });
    useAuthStore.getState().signIn('a1', user);
    client = new QueryClient();
    client.mount();
    const observer = new QueryObserver(client, {
      queryKey: ['polled'],
      queryFn: fetched,
      refetchInterval: 1000,
      refetchOnWindowFocus: true,
      staleTime: 0,
    });
    stop = observer.subscribe(() => {});
  });
  afterEach(() => {
    stop();
    client.unmount();
    useAuthStore.setState({ status: 'booting', accessToken: null, user: null, lostUser: null });
    vi.useRealTimers();
  });

  /** What the browser sends when the tab is shown again. */
  const focusAgain = () => window.dispatchEvent(new Event('visibilitychange'));

  it('polls while signed in', async () => {
    await vi.advanceTimersByTimeAsync(3500);
    expect(fetched.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('neither polls nor refetches on focus while the session is over', async () => {
    await vi.advanceTimersByTimeAsync(10);
    useAuthStore.getState().endSession();
    expect(useAuthStore.getState().lostUser).not.toBeNull();
    const before = fetched.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    focusAgain();
    await vi.advanceTimersByTimeAsync(10);
    expect(fetched.mock.calls.length).toBe(before);
  });

  it('starts again once the person signs in on the panel', async () => {
    await vi.advanceTimersByTimeAsync(10);
    useAuthStore.getState().endSession();
    await vi.advanceTimersByTimeAsync(3000);
    const before = fetched.mock.calls.length;
    useAuthStore.getState().signIn('a2', user);
    await vi.advanceTimersByTimeAsync(2500);
    expect(fetched.mock.calls.length).toBeGreaterThan(before);
  });

  it('starts again once the page is left to sign in as someone else', async () => {
    await vi.advanceTimersByTimeAsync(10);
    useAuthStore.getState().endSession();
    useAuthStore.getState().abandonLostSession();
    const before = fetched.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2500);
    expect(fetched.mock.calls.length).toBeGreaterThan(before);
  });
});
