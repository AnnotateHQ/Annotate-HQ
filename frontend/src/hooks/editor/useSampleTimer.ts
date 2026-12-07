import { useCallback, useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { usePlaybackStore, useEditorUIStore } from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import api, { API_BASE_URL } from '../../api/client';
import { sendKeepalive } from '../../api/keepalive';
import { fetchMyTime } from '../../api/samples';
import { httpStatus } from '../../lib/apiErrors';

/** This session's seconds, read only when a flush needs them. Subscribing to
 *  them would re-render the whole editor every second (the header shows the
 *  clock and subscribes to it itself). */
function countedSeconds(): number {
  return useEditorUIStore.getState().sessionSeconds;
}

/**
 * Owns the editor's active-time tracking for one sample. Time is attributed to
 * the user (not a role) and accumulates across sessions in sample_time_logs.
 *
 * - loads the user's previously stored seconds
 * - ticks a session counter (pauses automatically on blur or after 7 s of
 *   inactivity)
 * - sends the new seconds every 60 s, when the tab closes, when the editor
 *   switches to another sample (for the sample being left), and on unmount
 *
 * Returns ``priorSeconds`` so the UI can show total = prior + live session.
 *
 * ``active`` false stops the clock: nothing is counted, so nothing is sent.
 * The editor passes false while the sample is not open in it (loading, or an
 * error page), so no time is sent for a sample that does not exist or that
 * the user cannot access. The clock also stops while nobody is signed in (the
 * page is then kept behind the "Your session has ended" panel), and the
 * seconds counted before are sent once the person signs in again.
 *
 * ``onRefused`` is called when the server refuses a flush (403): the user lost
 * access to the sample while it was open, and the editor checks access at once
 * instead of waiting for the window to get focus or for the next Save.
 */
export function useSampleTimer(
  sampleId: string | undefined,
  active = true,
  onRefused?: () => void,
): { priorSeconds: number } {
  const setSessionSeconds = useEditorUIStore((s) => s.setSessionSeconds);
  const signedIn = useAuthStore((s) => s.status === 'authenticated');
  const counting = active && signedIn;
  const timerPaused = useEditorUIStore((s) => s.timerPaused);
  const setTimerPaused = useEditorUIStore((s) => s.setTimerPaused);

  const lastSavedRef = useRef(0);
  // The periodic (once a minute) flush request in progress, if any.
  const flushingRef = useRef<Promise<unknown> | null>(null);

  // The time stored before this session: the stored total minus what this
  // session had already sent when the total was read. The query runs again on
  // window focus, when the clock resumes and after signing in again; by then
  // the stored total includes seconds that the session counter also includes,
  // and without the subtraction the header would count them twice. A flush in
  // progress is awaited first, so its seconds are counted on one side only.
  const { data: myTime } = useQuery({
    queryKey: ['my-time', sampleId],
    queryFn: async () => {
      await flushingRef.current?.catch(() => undefined);
      const flushed = lastSavedRef.current;
      const stored = await fetchMyTime(sampleId!);
      return { seconds: Math.max(0, stored.seconds - flushed) };
    },
    enabled: !!sampleId && counting,
  });
  const priorSeconds = myTime?.seconds ?? 0;

  const sampleIdRef = useRef(sampleId);
  const onRefusedRef = useRef(onRefused);
  // While not active (the sample is gone or access was lost), nothing is sent,
  // not even the periodic flush, which would only be refused every minute.
  // Once active again, the seconds counted earlier are sent.
  const activeRef = useRef(counting);
  // Copied after each commit, not during render, so the cleanup of the sample
  // being left (below) still reads that sample's values.
  useEffect(() => {
    sampleIdRef.current = sampleId;
    onRefusedRef.current = onRefused;
    activeRef.current = counting;
  });

  // Sends the seconds not sent yet for `forSample`, in a request that outlives the page.
  const flushTime = useCallback((forSample: string | undefined) => {
    const counted = countedSeconds();
    const delta = counted - lastSavedRef.current;
    if (!forSample || delta <= 0 || !activeRef.current) return;
    sendKeepalive(API_BASE_URL, 'PUT', `/samples/${forSample}/time`, {
      time_spent_seconds: delta,
      last_frame: usePlaybackStore.getState().currentFrame,
    });
    lastSavedRef.current = counted;
  }, []);

  // 1s session tick (pauses when idle/blurred, or while not active)
  useEffect(() => {
    if (timerPaused || !counting) return;
    const id = setInterval(() => setSessionSeconds((p) => p + 1), 1000);
    return () => clearInterval(id);
  }, [timerPaused, counting, setSessionSeconds]);

  // periodic flush via axios (keeps the access token fresh)
  useEffect(() => {
    const id = setInterval(() => {
      const delta = countedSeconds() - lastSavedRef.current;
      if (sampleIdRef.current && delta > 0 && activeRef.current) {
        const frame = usePlaybackStore.getState().currentFrame;
        // The seconds this flush sends count as sent once the server has
        // stored them (the counter may have moved on meanwhile), and only if
        // the editor is still on the sample they were sent for.
        const forSample = sampleIdRef.current;
        const sent = lastSavedRef.current + delta;
        const flushing = api
          .put(`/samples/${forSample}/time`, {
            time_spent_seconds: delta,
            last_frame: frame,
          })
          .then(() => {
            if (sampleIdRef.current === forSample) {
              lastSavedRef.current = Math.max(lastSavedRef.current, sent);
            }
          })
          .catch((err: unknown) => {
            if (httpStatus(err) === 403) onRefusedRef.current?.();
          });
        flushingRef.current = flushing;
        void flushing.finally(() => {
          if (flushingRef.current === flushing) flushingRef.current = null;
        });
      }
    }, 60000);
    return () => clearInterval(id);
  }, []);

  // flush on tab close
  useEffect(() => {
    const onClose = () => flushTime(sampleIdRef.current);
    window.addEventListener('beforeunload', onClose);
    return () => window.removeEventListener('beforeunload', onClose);
  }, [flushTime]);

  // Each sample counts from zero. When the user leaves a sample (for another
  // one in the editor, or by closing the editor), its unsent seconds are sent
  // first, for that sample.
  useEffect(() => {
    lastSavedRef.current = 0;
    setSessionSeconds(0);
    return () => flushTime(sampleId);
  }, [sampleId, flushTime, setSessionSeconds]);

  // pause on blur, resume on focus
  useEffect(() => {
    const blur = () => setTimerPaused(true);
    const focus = () => setTimerPaused(false);
    window.addEventListener('blur', blur);
    window.addEventListener('focus', focus);
    return () => {
      window.removeEventListener('blur', blur);
      window.removeEventListener('focus', focus);
    };
  }, [setTimerPaused]);

  // auto-pause after 7s of inactivity
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const resetInactivity = () => {
      setTimerPaused(false);
      clearTimeout(t);
      t = setTimeout(() => setTimerPaused(true), 7000);
    };
    const events: (keyof WindowEventMap)[] = [
      'mousemove',
      'mousedown',
      'keydown',
      'scroll',
      'touchstart',
    ];
    for (const ev of events) window.addEventListener(ev, resetInactivity);
    t = setTimeout(() => setTimerPaused(true), 7000);
    return () => {
      clearTimeout(t);
      for (const ev of events) window.removeEventListener(ev, resetInactivity);
    };
  }, [setTimerPaused]);

  return { priorSeconds };
}
