import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useSampleTimer } from './useSampleTimer';
import { useEditorUIStore } from '@/stores/editor';
import { useAuthStore } from '@/stores/authStore';

/**
 * Active-time tracking, which is what per-person hours in the statistics export
 * are built from. The counter is a delta: each flush sends only the seconds not
 * yet sent and then advances a watermark. Get that wrong in one direction and
 * people are credited twice for the same minute; wrong in the other and their
 * work quietly goes unrecorded.
 */

const { apiPut, fetchMyTimeMock } = vi.hoisted(() => ({
  apiPut: vi.fn().mockResolvedValue({}),
  fetchMyTimeMock: vi.fn().mockResolvedValue({ seconds: 0, last_frame: 0 }),
}));
vi.mock('@/api/client', () => ({ default: { put: apiPut }, API_BASE_URL: '/api' }));
vi.mock('../../api/client', () => ({ default: { put: apiPut }, API_BASE_URL: '/api' }));
vi.mock('@/api/samples', () => ({ fetchMyTime: fetchMyTimeMock }));
vi.mock('../../api/samples', () => ({ fetchMyTime: fetchMyTimeMock }));

/**
 * Advance the clock a second at a time, as a browser does, so the activity
 * checks and the ticks interleave the way they do there.
 */
function tick(seconds: number, { working = true } = {}) {
  for (let i = 0; i < seconds; i++) {
    // A working annotator moves. Without this the hook auto-pauses after seven
    // idle seconds, which is correct behaviour but measures nothing.
    if (working) {
      act(() => {
        window.dispatchEvent(new Event('mousemove'));
      });
    }
    act(() => {
      vi.advanceTimersByTime(1000);
    });
  }
}

/**
 * Like tick, but yields to microtasks. The watermark that stops a second being
 * sent twice is advanced inside the flush's promise callback, so a purely
 * synchronous clock never runs it and every flush re-reports from zero. Real
 * flushes are sixty seconds apart, far longer than a promise takes to settle.
 */
async function tickAsync(seconds: number) {
  for (let i = 0; i < seconds; i++) {
    await act(async () => {
      window.dispatchEvent(new Event('mousemove'));
      await vi.advanceTimersByTimeAsync(1000);
    });
  }
}

let qc: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  qc ??= new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

/** Bodies sent through the keepalive fetch path (unmount / tab close). */
function fetchBodies(f: ReturnType<typeof vi.fn>) {
  return f.mock.calls.map((c) => JSON.parse((c[1] as RequestInit).body as string));
}

describe('useSampleTimer', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiPut.mockClear();
    fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    useEditorUIStore.setState({ sessionSeconds: 0, timerPaused: false });
    useAuthStore.setState({ status: 'authenticated', lostUser: null });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('counts a second per second while active', () => {
    renderHook(() => useSampleTimer('s1'), { wrapper });
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(useEditorUIStore.getState().sessionSeconds).toBe(3);
  });

  // The editor's error pages (sample not found, or not accessible to the user) must
  // not count or send time for a sample the user cannot open.
  it('counts and sends nothing while not active', async () => {
    fetchMyTimeMock.mockClear();
    const { unmount } = renderHook(() => useSampleTimer('s1', false), { wrapper });
    await tickAsync(70);
    expect(useEditorUIStore.getState().sessionSeconds).toBe(0);
    unmount();
    expect(apiPut).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fetchMyTimeMock).not.toHaveBeenCalledWith('s1');
  });

  // A page left open on a deleted sample must not send a refused flush every minute.
  // While not active nothing is sent; once access is back, the seconds counted
  // earlier are sent.
  it('sends nothing while not active, and the counted seconds once active again', async () => {
    const { rerender } = renderHook(({ active }) => useSampleTimer('s1', active), {
      wrapper,
      initialProps: { active: true },
    });
    await tickAsync(30);
    rerender({ active: false });
    await tickAsync(70);
    expect(apiPut).not.toHaveBeenCalled();
    rerender({ active: true });
    await tickAsync(60);
    expect(apiPut).toHaveBeenCalledTimes(1);
    expect(
      (apiPut.mock.calls[0]![1] as { time_spent_seconds: number }).time_spent_seconds,
    ).toBeGreaterThanOrEqual(30);
  });

  // Behind the "Your session has ended" panel the page is kept, but a flush
  // would be refused, and the person is not working on the sample.
  it('counts and sends nothing while nobody is signed in, then sends what was counted', async () => {
    renderHook(() => useSampleTimer('s1'), { wrapper });
    await tickAsync(20);
    act(() =>
      useAuthStore.setState({
        status: 'anonymous',
        lostUser: { id: 'me', email: 'me@example.com', full_name: 'Me' },
      }),
    );
    await tickAsync(70);
    expect(useEditorUIStore.getState().sessionSeconds).toBe(20);
    expect(apiPut).not.toHaveBeenCalled();
    act(() => useAuthStore.setState({ status: 'authenticated', lostUser: null }));
    await tickAsync(60);
    expect(apiPut).toHaveBeenCalledTimes(1);
    const sent = (apiPut.mock.calls[0]![1] as { time_spent_seconds: number }).time_spent_seconds;
    expect(sent).toBeGreaterThanOrEqual(20);
    expect(sent).toBeLessThan(90);
  });

  it('stops counting once paused', () => {
    renderHook(() => useSampleTimer('s1'), { wrapper });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    act(() => {
      useEditorUIStore.getState().setTimerPaused(true);
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    // Idle time is not work time; the pause is the whole point of the counter.
    expect(useEditorUIStore.getState().sessionSeconds).toBe(2);
  });

  it('reports every counted second exactly once', async () => {
    /**
     * The guarantee the statistics rest on. Over two flush intervals plus a
     * close, the periodic deltas and the final flush must partition the session:
     * summing to more means someone is credited twice for the same minute,
     * summing to less means their work went unrecorded.
     */
    const { unmount } = renderHook(() => useSampleTimer('s1'), { wrapper });
    await tickAsync(125);
    const counted = useEditorUIStore.getState().sessionSeconds;

    unmount(); // flushes whatever the periodic saves left behind

    const periodic = apiPut.mock.calls.map(
      ([, body]) => (body as { time_spent_seconds: number }).time_spent_seconds,
    );
    const final = fetchBodies(fetchMock).map((b) => b.time_spent_seconds);
    expect(periodic.length).toBe(2); // two 60s intervals elapsed
    expect(periodic.every((d) => d > 0)).toBe(true);

    const sent = [...periodic, ...final].reduce((a, b) => a + b, 0);
    expect(sent).toBe(counted);
  });

  // An annotator unassigned while working in this window learns of it from the
  // refused flush, without waiting for the window to get focus or for the next Save.
  it('reports a refused flush, so the editor can check the access at once', async () => {
    apiPut.mockRejectedValueOnce({ response: { status: 403 } });
    const onRefused = vi.fn();
    renderHook(() => useSampleTimer('s1', true, onRefused), { wrapper });
    await tickAsync(61);
    expect(apiPut).toHaveBeenCalledTimes(1);
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it('does not take a flush lost to the network for a refusal', async () => {
    apiPut.mockRejectedValueOnce(new Error('Network Error'));
    const onRefused = vi.fn();
    renderHook(() => useSampleTimer('s1', true, onRefused), { wrapper });
    await tickAsync(61);
    expect(onRefused).not.toHaveBeenCalled();
  });

  // When the stored total is read again on focus, it already includes the flushed
  // seconds that the session counter also includes; they must be counted once.
  it('does not count flushed seconds twice when the stored time is read again', async () => {
    let stored = 100;
    fetchMyTimeMock.mockImplementation(async () => ({ seconds: stored, last_frame: 0 }));
    apiPut.mockImplementation(async (_url: string, body: { time_spent_seconds: number }) => {
      stored += body.time_spent_seconds;
      return {};
    });
    const { result } = renderHook(() => useSampleTimer('s1'), { wrapper });
    await tickAsync(1);
    expect(result.current.priorSeconds).toBe(100);
    await tickAsync(64);
    expect(stored).toBeGreaterThan(100);
    await act(() => qc.invalidateQueries({ queryKey: ['my-time', 's1'] }));
    await tickAsync(1);
    expect(result.current.priorSeconds).toBe(100);
    apiPut.mockResolvedValue({});
    fetchMyTimeMock.mockResolvedValue({ seconds: 0, last_frame: 0 });
  });

  it('flushes the remainder when the editor closes', () => {
    const { unmount } = renderHook(() => useSampleTimer('s1'), { wrapper });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    unmount();
    expect(fetchBodies(fetchMock)).toEqual([expect.objectContaining({ time_spent_seconds: 5 })]);
  });

  it('does not flush when nothing has been counted', () => {
    const { unmount } = renderHook(() => useSampleTimer('s1'), { wrapper });
    unmount();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('starts a fresh count when the sample changes', () => {
    const { rerender } = renderHook(({ id }) => useSampleTimer(id), {
      wrapper,
      initialProps: { id: 's1' },
    });
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    rerender({ id: 's2' });
    expect(useEditorUIStore.getState().sessionSeconds).toBe(0);
  });

  it('sends the time not yet sent for the sample left in the editor, for that sample', () => {
    const { rerender } = renderHook(({ id, active }) => useSampleTimer(id, active), {
      wrapper,
      initialProps: { id: 's1', active: true },
    });
    tick(30);
    // The next sample is loading: not active yet.
    rerender({ id: 's2', active: false });
    const sent = fetchMock.mock.calls.map(([url, init]) => ({
      url: String(url),
      seconds: JSON.parse((init as RequestInit).body as string).time_spent_seconds,
    }));
    expect(sent).toEqual([{ url: '/api/samples/s1/time', seconds: 30 }]);
  });

  it('pauses itself when the annotator stops working', () => {
    // After seven idle seconds the clock stops, so a tab left open overnight does
    // not count the night as anyone's work time. This is why the other tests keep
    // moving the mouse.
    renderHook(() => useSampleTimer('s1'), { wrapper });
    tick(20, { working: false });
    expect(useEditorUIStore.getState().sessionSeconds).toBeLessThanOrEqual(8);
    expect(useEditorUIStore.getState().timerPaused).toBe(true);
  });

  it('resumes counting when the annotator comes back', () => {
    renderHook(() => useSampleTimer('s1'), { wrapper });
    tick(20, { working: false });
    const idled = useEditorUIStore.getState().sessionSeconds;
    tick(5);
    expect(useEditorUIStore.getState().sessionSeconds).toBe(idled + 5);
  });

  it('does not attribute time spent on the previous sample to the new one', () => {
    /**
     * Switching samples without leaving the editor keeps this hook mounted, so
     * only the id changes. Whatever happens to the unflushed seconds, they must
     * not end up attributed to the sample just opened.
     */
    const { rerender } = renderHook(({ id }) => useSampleTimer(id), {
      wrapper,
      initialProps: { id: 's1' },
    });
    tick(30);
    rerender({ id: 's2' });
    tick(60);

    const billed = apiPut.mock.calls.map(([url, body]) => ({
      url,
      seconds: (body as { time_spent_seconds: number }).time_spent_seconds,
    }));
    expect(billed.length).toBeGreaterThan(0); // the flush really ran
    const toS2 = billed.filter((c) => String(c.url).includes('s2'));
    for (const call of toS2) {
      expect(call.seconds).toBeLessThanOrEqual(60);
    }
  });
});
