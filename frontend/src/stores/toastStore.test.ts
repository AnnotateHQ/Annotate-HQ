import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useToastStore } from './toastStore';
import { useAuthStore } from './authStore';
import { installSessionEffects } from '@/sessionEffects';

// Installs the session effects as main.tsx does, so that session changes in
// these tests reach the other stores.
installSessionEffects();

describe('toastStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useToastStore.setState({ toasts: [] });
  });
  afterEach(() => vi.useRealTimers());

  it('stacks toasts and auto-expires them (errors linger longer)', () => {
    useToastStore.getState().add('success', 'saved');
    useToastStore.getState().add('error', 'boom');
    expect(useToastStore.getState().toasts).toHaveLength(2);
    vi.advanceTimersByTime(4500); // success gone, error still visible
    expect(useToastStore.getState().toasts.map((t) => t.type)).toEqual(['error']);
    vi.advanceTimersByTime(2000);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  // An error from the ended session (such as "Token invalidated by password
  // change") must not stay over the page once the user is signed back in.
  it('removes the errors of an ended session once the user signs in again', () => {
    useAuthStore.setState({ status: 'authenticated' });
    useToastStore.getState().add('error', 'Failed to update status: something else');
    // Found by what it reports, not by its words: a refusal of the session...
    useToastStore.getState().add('error', 'Could not save: your session ended.', {
      cause: { response: { status: 401, data: { code: 'not_authenticated' } } },
    });
    // ...or a toast about the session not being renewed.
    useToastStore.getState().add('error', 'No answer from the server.', { aboutSession: true });
    // The same words without either stay.
    useToastStore
      .getState()
      .add('error', 'Your session could not be renewed. Sign in again to continue.');
    useAuthStore.setState({ status: 'anonymous' });
    useToastStore.getState().add('error', 'The save was refused');
    useToastStore.getState().add('success', 'Copied');
    useAuthStore.setState({ status: 'authenticated' });
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      'Failed to update status: something else',
      'Your session could not be renewed. Sign in again to continue.',
      'Copied',
    ]);
  });

  it('keeps the code of the error a toast reports, so it can be found by it', () => {
    useToastStore.getState().add('error', 'Workspace not found', {
      cause: { response: { status: 404, data: { code: 'workspace_not_found' } } },
    });
    useToastStore.getState().add('error', 'Something else');
    expect(useToastStore.getState().toasts.map((t) => t.code)).toEqual([
      'workspace_not_found',
      undefined,
    ]);
  });

  it('shows an identical toast only once and restarts its timer', () => {
    useToastStore.getState().add('error', 'Your session could not be renewed just now.');
    vi.advanceTimersByTime(5000);
    useToastStore.getState().add('error', 'Your session could not be renewed just now.');
    useToastStore.getState().add('error', 'Your session could not be renewed just now.');
    expect(useToastStore.getState().toasts).toHaveLength(1);
    vi.advanceTimersByTime(5000);
    expect(useToastStore.getState().toasts).toHaveLength(1);
    vi.advanceTimersByTime(1500);
    expect(useToastStore.getState().toasts).toHaveLength(0);
    // A toast of another type with the same text is a separate toast.
    useToastStore.getState().add('error', 'Saved');
    useToastStore.getState().add('success', 'Saved');
    expect(useToastStore.getState().toasts).toHaveLength(2);
  });

  it('remove dismisses a specific toast', () => {
    useToastStore.getState().add('info', 'one');
    const id = useToastStore.getState().toasts[0]!.id;
    useToastStore.getState().remove(id);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
