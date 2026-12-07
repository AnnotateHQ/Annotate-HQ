import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createElement, Suspense } from 'react';
import { lazyWithRetry, loadChunkWithReload, ServerUnreachableError } from './lazyRetry';
import { flushPending } from '../test/render';

const answers = () => Promise.resolve(true);
const silent = () => Promise.resolve(false);

describe('loadChunkWithReload', () => {
  beforeEach(() => sessionStorage.clear());

  it('reloads the page once when a chunk fails to load (stale deploy)', async () => {
    const reload = vi.fn();
    const factory = vi.fn().mockRejectedValue(new TypeError('Failed to fetch module'));
    let settled = false;
    void loadChunkWithReload(factory, reload, answers).then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(sessionStorage.getItem('annotatehq.chunkReloadAttempted')).toBe('1');
    // While "reloading" the promise must stay pending so nothing renders.
    await flushPending();
    expect(settled).toBe(false);
  });

  it('surfaces the error instead of reload-looping when the retry also fails', async () => {
    sessionStorage.setItem('annotatehq.chunkReloadAttempted', '1');
    const reload = vi.fn();
    const factory = vi.fn().mockRejectedValue(new TypeError('still failing'));
    await expect(loadChunkWithReload(factory, reload, answers)).rejects.toThrow('still failing');
    expect(reload).not.toHaveBeenCalled();
  });

  it('clears the guard after a successful load so future deploys retry again', async () => {
    sessionStorage.setItem('annotatehq.chunkReloadAttempted', '1');
    const mod = { default: 'component' };
    const result = await loadChunkWithReload(async () => mod, vi.fn(), answers);
    expect(result).toBe(mod);
    expect(sessionStorage.getItem('annotatehq.chunkReloadAttempted')).toBeNull();
  });

  // A reload while offline would replace the whole app with the browser's own
  // "no connection" page.
  it('never reloads when the server does not answer', async () => {
    const reload = vi.fn();
    const factory = vi.fn().mockRejectedValue(new TypeError('Failed to fetch module'));
    await expect(loadChunkWithReload(factory, reload, silent)).rejects.toBeInstanceOf(
      ServerUnreachableError,
    );
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('annotatehq.chunkReloadAttempted')).toBeNull();
  });
});

describe('lazyWithRetry while offline', () => {
  let onLine: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    sessionStorage.clear();
    onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  });
  afterEach(() => onLine.mockRestore());

  it('shows "cannot reach the server" in the app, then the page once it loads', async () => {
    const factory = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
      .mockResolvedValue({ default: () => createElement('p', null, 'the page') });
    const Page = lazyWithRetry(factory);
    render(createElement(Suspense, { fallback: 'loading' }, createElement(Page)));
    expect(await screen.findByText('The server could not be reached.')).toBeInTheDocument();

    onLine.mockReturnValue(true);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    });
    expect(await screen.findByText('the page')).toBeInTheDocument();
    expect(factory).toHaveBeenCalledTimes(2);
  });
});
