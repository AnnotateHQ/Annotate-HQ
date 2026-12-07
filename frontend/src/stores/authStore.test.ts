import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  useAuthStore,
  getAccessToken,
  hasRememberedSession,
  rememberSession,
  forgetSession,
} from './authStore';
import type { User } from '@/types';
import { installSessionEffects } from '@/sessionEffects';

// Installs the session effects as main.tsx does, so that session changes in
// these tests reach the other stores.
installSessionEffects();

const { mockResume } = vi.hoisted(() => ({ mockResume: vi.fn() }));
vi.mock('@/api/session', () => ({ resumeLostSession: mockResume }));

const user = { id: 'u1', email: 'a@example.com', full_name: 'A', is_superuser: false } as User;

/** All of localStorage as one string, to check that no token is ever stored there. */
function everythingStored(): string {
  return Object.keys(localStorage)
    .map((k) => `${k}=${localStorage.getItem(k)}`)
    .join('\n');
}

describe('authStore', () => {
  beforeEach(() => {
    localStorage.clear();
    useAuthStore.setState({ status: 'booting', accessToken: null, user: null });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts booting: nobody is signed in until the boot sequence has asked the server', () => {
    const s = useAuthStore.getState();
    expect(s.status).toBe('booting');
    expect(s.accessToken).toBeNull();
    expect(getAccessToken()).toBeNull();
  });

  it('signIn keeps the token in memory only and remembers that a session exists', () => {
    useAuthStore.getState().signIn('a1', user);
    const s = useAuthStore.getState();
    expect(s.status).toBe('authenticated');
    expect(s.accessToken).toBe('a1');
    expect(s.user).toEqual(user);
    // The whole point of the design: nothing that grants access is persisted.
    expect(everythingStored()).not.toContain('a1');
    expect(hasRememberedSession()).toBe(true);
  });

  it('the module-level accessor mirrors the store (used by HLS.js outside React)', () => {
    useAuthStore.getState().signIn('a2', user);
    expect(getAccessToken()).toBe('a2');
    useAuthStore.getState().setAccessToken('a2-rotated');
    expect(getAccessToken()).toBe('a2-rotated');
  });

  it('setAccessToken rotates the token without touching the rest of the session', () => {
    useAuthStore.getState().signIn('a3', user);
    useAuthStore.getState().setAccessToken('a3-rotated');
    const s = useAuthStore.getState();
    expect(s.accessToken).toBe('a3-rotated');
    expect(s.user).toEqual(user);
    expect(s.status).toBe('authenticated');
  });

  it('endSession clears the session and forgets it, without a server call', () => {
    useAuthStore.getState().signIn('a4', user);
    useAuthStore.getState().endSession();
    const s = useAuthStore.getState();
    expect(s.status).toBe('anonymous');
    expect(s.accessToken).toBeNull();
    expect(s.user).toBeNull();
    expect(hasRememberedSession()).toBe(false);
  });

  it('logout clears tokens and user, and the accessor goes null so HLS requests stop authenticating', () => {
    useAuthStore.getState().signIn('a5', user);
    void useAuthStore.getState().logout();
    const s = useAuthStore.getState();
    expect(s.status).toBe('anonymous');
    expect(s.accessToken).toBeNull();
    expect(s.user).toBeNull();
    expect(getAccessToken()).toBeNull();
    expect(hasRememberedSession()).toBe(false);
  });

  it('endSession can keep the hint when nothing was refused', () => {
    useAuthStore.getState().signIn('a6', user);
    useAuthStore.getState().endSession({ keepHint: true });
    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(useAuthStore.getState().accessToken).toBeNull();
    expect(hasRememberedSession()).toBe(true);
  });

  it('signing out in another tab ends the session in this one', () => {
    // Each tab keeps its own access token in memory. Without this, a second tab
    // would keep working, and keep showing the previous user's data, for up to
    // the token's fifteen minutes after someone signed out on a shared computer.
    useAuthStore.getState().signIn('a7', user);
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'annotatehq.session', oldValue: '1', newValue: null }),
    );
    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(getAccessToken()).toBeNull();
  });

  it('resumes a session remembered where an earlier version kept it', () => {
    localStorage.setItem('annotatehq-session', '1');
    expect(hasRememberedSession()).toBe(true);
    forgetSession();
    expect(localStorage.getItem('annotatehq-session')).toBeNull();
    expect(hasRememberedSession()).toBe(false);
  });

  it('a storage clear in another tab counts as signing out', () => {
    useAuthStore.getState().signIn('a8', user);
    localStorage.clear(); // done by the other tab; this tab only receives the event
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(useAuthStore.getState().status).toBe('anonymous');
  });

  it('a session that ends without a sign-out keeps the page for the same user; signing out does not', () => {
    useAuthStore.getState().signIn('a1', user);
    useAuthStore.getState().endSession();
    // The user is identified by account id, because the email may change before
    // they sign in again.
    expect(useAuthStore.getState().lostUser).toEqual({
      id: user.id,
      email: user.email,
      full_name: user.full_name,
    });
    // Signing back in resumes it.
    useAuthStore.getState().signIn('a2', user);
    expect(useAuthStore.getState().lostUser).toBeNull();
    // A sign-out here, or an unreachable server, keeps no page.
    void useAuthStore.getState().logout();
    expect(useAuthStore.getState().lostUser).toBeNull();
    useAuthStore.getState().signIn('a3', user);
    useAuthStore.getState().endSession({ keepHint: true, unreachable: true });
    expect(useAuthStore.getState().lostUser).toBeNull();
    // Nor does a session that never started (the boot sequence refused).
    useAuthStore.setState({ status: 'booting', user: null, lostUser: null });
    useAuthStore.getState().endSession();
    expect(useAuthStore.getState().lostUser).toBeNull();
  });

  // When the user signs in again on the panel in one tab, the other tabs that
  // show the panel resume too.
  it('a sign-in in another tab makes this tab try to resume, when it shows the panel', async () => {
    mockResume.mockReset();
    useAuthStore.getState().signIn('a1', user);
    // Each sign-in writes a new value, so that the other tabs receive a storage event.
    expect(localStorage.getItem('annotatehq.signedIn')).toMatch(/^\d+$/);
    const signedInElsewhere = () =>
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'annotatehq.signedIn', newValue: String(Date.now()) }),
      );
    // Signed in here: nothing to do.
    signedInElsewhere();
    await new Promise((r) => setTimeout(r, 0));
    expect(mockResume).not.toHaveBeenCalled();
    // Showing the panel (the session ended): try to resume.
    useAuthStore.getState().endSession();
    signedInElsewhere();
    await vi.waitFor(() => expect(mockResume).toHaveBeenCalledTimes(1));
  });

  it('other storage changes leave the session alone', () => {
    useAuthStore.getState().signIn('a9', user);
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'annotatehq.processingStart.123',
        oldValue: null,
        newValue: '5',
      }),
    );
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'annotatehq.session', oldValue: null, newValue: '1' }),
    );
    expect(useAuthStore.getState().status).toBe('authenticated');
  });

  it('the session hint degrades to "ask the server" in a browser that refuses storage', () => {
    // Private windows and blocked site data throw on access. The hint is a
    // convenience, so it must neither crash nor decide that nobody is signed
    // in: the cookie may well be there, and one refused request is cheaper
    // than sending a signed-in person to the login page on every reload.
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(() => rememberSession()).not.toThrow();
    expect(() => forgetSession()).not.toThrow();
    expect(hasRememberedSession()).toBe(true);
  });
});
