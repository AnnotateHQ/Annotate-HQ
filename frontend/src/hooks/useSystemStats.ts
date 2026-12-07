import { useEffect, useState } from 'react';
import { getSystemStats } from '@/api/ai';
import { useAuthStore } from '@/stores/authStore';
import type { SystemStats } from '@/types/ai';

/** How often a component looks at the stats. getSystemStats returns its cached
 *  reading in between, and asks the AI service at most every 30 seconds. */
const LOOK_EVERY_MS = 5000;

/**
 * The AI service's stats, read again every few seconds for as long as the
 * component that uses it is shown, or null before the first reading.
 *
 * Each look is scheduled only after the previous one settles, and none runs
 * while the tab is hidden or nobody is signed in. getSystemStats asks the AI
 * service at most once every 30 seconds for the whole page and returns its
 * last reading in between, so several components using this hook do not use
 * up the user's API rate limit, which their saves share.
 */
export function useSystemStats(): SystemStats | null {
  const [stats, setStats] = useState<SystemStats | null>(null);
  useEffect(() => {
    let mounted = true;
    let timer: number;
    const tick = async () => {
      // Nothing is asked while the tab is hidden, or while nobody is signed in
      // (the page is then kept behind the "Your session has ended" panel).
      if (document.hidden || useAuthStore.getState().status !== 'authenticated') {
        timer = window.setTimeout(() => void tick(), LOOK_EVERY_MS);
        return;
      }
      const data = await getSystemStats();
      if (!mounted) return;
      setStats(data);
      timer = window.setTimeout(() => void tick(), LOOK_EVERY_MS);
    };
    void tick();
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, []);
  return stats;
}
