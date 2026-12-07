import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/api/media', () => ({ uploadVideo: vi.fn() }));

import { uploadVideo } from '@/api/media';
import { useUploadStore, UploadStopped } from './uploadStore';
import { useAuthStore } from './authStore';
import { useToastStore } from './toastStore';
import { installSessionEffects } from '@/sessionEffects';

// Installs the session effects as main.tsx does, so that session changes in
// these tests reach the other stores.
installSessionEffects();

/** Keeps the upload pending until the test decides how it ends. */
function controlledUpload() {
  const ctl: {
    report: (pct: number) => void;
    finish: () => void;
    fail: (err: unknown) => void;
  } = { report: () => {}, finish: () => {}, fail: () => {} };
  vi.mocked(uploadVideo).mockImplementationOnce(
    (_id, _file, _quality, onProgress) =>
      new Promise<void>((resolve, reject) => {
        ctl.report = (pct) => onProgress?.(pct);
        ctl.finish = resolve;
        ctl.fail = reject;
      }),
  );
  return ctl;
}

const video = () => new File(['x'], 'clip.mp4', { type: 'video/mp4' });

/** Whether the browser would ask before closing or reloading the tab. */
function asksBeforeLeaving() {
  const e = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
}

describe('uploadStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUploadStore.setState({ sending: {}, failed: {}, interrupted: {} });
  });

  it('lists an upload with its progress while it sends, and drops it once done', async () => {
    const ctl = controlledUpload();
    const done = useUploadStore.getState().send('ds-1', video(), '720p', null);
    expect(useUploadStore.getState().sending['ds-1']).toEqual({
      fileName: 'clip.mp4',
      progress: 0,
    });

    ctl.report(40);
    expect(useUploadStore.getState().sending['ds-1']?.progress).toBe(40);

    ctl.finish();
    await done;
    expect(useUploadStore.getState().sending).toEqual({});
    expect(useUploadStore.getState().failed).toEqual({});
  });

  // The page reads the sending list, so a new list at each progress event with the same
  // percent made it render many times a second.
  it('keeps the same list while the percent does not change', async () => {
    const ctl = controlledUpload();
    const done = useUploadStore.getState().send('ds-1', video(), '720p', null);
    ctl.report(40);
    const before = useUploadStore.getState().sending;
    ctl.report(40);
    expect(useUploadStore.getState().sending).toBe(before);
    ctl.report(41);
    expect(useUploadStore.getState().sending).not.toBe(before);
    ctl.finish();
    await done;
  });

  it('keeps the reason of a failed upload, until the next attempt there', async () => {
    const ctl = controlledUpload();
    const done = useUploadStore.getState().send('ds-1', video(), '720p', null);
    ctl.fail({ response: { data: { detail: 'File too large (max 20 GB)' } } });
    await expect(done).rejects.toBeTruthy();
    expect(useUploadStore.getState().sending).toEqual({});
    expect(useUploadStore.getState().failed['ds-1']).toBe('File too large (max 20 GB)');

    controlledUpload();
    void useUploadStore.getState().send('ds-1', video(), '720p', null);
    expect(useUploadStore.getState().failed['ds-1']).toBeUndefined();
  });

  it('keeps uploads to different datasets apart', async () => {
    const a = controlledUpload();
    const doneA = useUploadStore.getState().send('ds-a', video(), '720p', null);
    const b = controlledUpload();
    const doneB = useUploadStore.getState().send('ds-b', video(), '720p', null);
    a.report(70);
    b.report(10);
    expect(useUploadStore.getState().sending['ds-a']?.progress).toBe(70);
    expect(useUploadStore.getState().sending['ds-b']?.progress).toBe(10);

    a.finish();
    await doneA;
    expect(Object.keys(useUploadStore.getState().sending)).toEqual(['ds-b']);
    b.finish();
    await doneB;
  });

  it('asks before the tab is closed while anything is still sending, and not after', async () => {
    expect(asksBeforeLeaving()).toBe(false);
    const a = controlledUpload();
    const doneA = useUploadStore.getState().send('ds-a', video(), '720p', null);
    const b = controlledUpload();
    const doneB = useUploadStore.getState().send('ds-b', video(), '720p', null);
    expect(asksBeforeLeaving()).toBe(true);

    a.finish();
    await doneA;
    expect(asksBeforeLeaving()).toBe(true);

    b.fail(new Error('network'));
    await expect(doneB).rejects.toBeTruthy();
    expect(asksBeforeLeaving()).toBe(false);
  });

  // A large upload started by mistake can be stopped without closing the tab,
  // which would stop every other upload too.
  it('cancels one upload, leaves the others running, and records no failure', async () => {
    const stoppable = () =>
      vi.mocked(uploadVideo).mockImplementationOnce(
        (_id, _file, _quality, _onProgress, _fps, signal) =>
          new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('canceled')));
          }),
      );
    stoppable();
    const a = useUploadStore.getState().send('ds-a', video(), '720p', null);
    stoppable();
    const b = useUploadStore.getState().send('ds-b', video(), '720p', null);

    useUploadStore.getState().cancel('ds-a');
    await expect(a).rejects.toBeInstanceOf(UploadStopped);
    // The other upload continues: it is still listed (for the sign-out warning
    // and the cards' badge), and the tab still asks before closing.
    expect(Object.keys(useUploadStore.getState().sending)).toEqual(['ds-b']);
    expect(useUploadStore.getState().failed).toEqual({});
    expect(asksBeforeLeaving()).toBe(true);

    useUploadStore.getState().cancel('ds-b');
    await expect(b).rejects.toBeInstanceOf(UploadStopped);
    expect(useUploadStore.getState().sending).toEqual({});
    expect(asksBeforeLeaving()).toBe(false);
    // Cancelling a dataset with no upload does nothing.
    expect(() => useUploadStore.getState().cancel('ds-none')).not.toThrow();
  });

  // The next person to sign in at the same computer must not inherit the
  // previous person's uploads, nor their messages.
  it('stops every upload when the session ends, reporting none as failed', async () => {
    useAuthStore.setState({
      status: 'authenticated',
      accessToken: 't',
      user: { id: 'u1' } as never,
    });
    const stoppable = () =>
      vi.mocked(uploadVideo).mockImplementationOnce(
        (_id, _file, _quality, _onProgress, _fps, signal) =>
          new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('canceled')));
          }),
      );
    stoppable();
    const a = useUploadStore.getState().send('ds-a', video(), '720p', null);
    stoppable();
    const b = useUploadStore.getState().send('ds-b', video(), '720p', null);
    useUploadStore.setState((s) => ({ failed: { ...s.failed, 'ds-old': 'an earlier failure' } }));
    expect(Object.keys(useUploadStore.getState().sending)).toHaveLength(2);

    useAuthStore.getState().endSession();
    await expect(a).rejects.toBeInstanceOf(UploadStopped);
    await expect(b).rejects.toBeInstanceOf(UploadStopped);
    expect(useUploadStore.getState().sending).toEqual({});
    expect(useUploadStore.getState().failed).toEqual({});
    expect(asksBeforeLeaving()).toBe(false);
  });
});

/**
 * The session ends in another tab while a file is sending, and this page is
 * kept behind the "Your session has ended" panel. The upload stops; once the
 * same user signs in again, they are told to start it again.
 */
describe('an upload cut off by the session ending elsewhere', () => {
  const stoppable = () =>
    vi.mocked(uploadVideo).mockImplementationOnce(
      (_id, _file, _quality, _onProgress, _fps, signal) =>
        new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('canceled')));
        }),
    );
  const me = { id: 'u1', email: 'a@b.c', full_name: 'Ann' } as never;

  beforeEach(() => {
    vi.clearAllMocks();
    useUploadStore.setState({ sending: {}, failed: {}, interrupted: {} });
    useToastStore.setState({ toasts: [] });
    useAuthStore.setState({ status: 'authenticated', accessToken: 't', user: me, lostUser: null });
  });

  it('is reported once the same user signs in again, and the panel keeps showing it', async () => {
    stoppable();
    const sent = useUploadStore.getState().send('ds-a', video(), '720p', null);
    useAuthStore.getState().endSession();
    await expect(sent).rejects.toBeInstanceOf(UploadStopped);
    expect(useAuthStore.getState().lostUser).not.toBeNull();
    expect(useUploadStore.getState().interrupted).toEqual({ 'ds-a': 'clip.mp4' });
    expect(useToastStore.getState().toasts).toHaveLength(0);

    useAuthStore.getState().signIn('t2', me);
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      "Your upload of clip.mp4 was interrupted when your session ended, and nothing of it was kept. Start it again from the dataset's page.",
    ]);
    // Kept for the dataset's panel until the next upload attempt there.
    expect(useUploadStore.getState().interrupted).toEqual({ 'ds-a': 'clip.mp4' });
    controlledUpload();
    void useUploadStore.getState().send('ds-a', video(), '720p', null);
    expect(useUploadStore.getState().interrupted).toEqual({});
  });

  it('is not remembered after signing out here', async () => {
    stoppable();
    const sent = useUploadStore.getState().send('ds-a', video(), '720p', null);
    useAuthStore.getState().endSession({ signedOut: true });
    await expect(sent).rejects.toBeInstanceOf(UploadStopped);
    expect(useUploadStore.getState().interrupted).toEqual({});
  });

  it('is forgotten when the kept page is given up', async () => {
    stoppable();
    const sent = useUploadStore.getState().send('ds-a', video(), '720p', null);
    useAuthStore.getState().endSession();
    await expect(sent).rejects.toBeInstanceOf(UploadStopped);
    useAuthStore.getState().abandonLostSession();
    expect(useUploadStore.getState().interrupted).toEqual({});
  });
});
