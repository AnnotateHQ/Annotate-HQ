import { create } from 'zustand';

interface TrainingStopState {
  /** The trainings someone on this page asked to stop, keeping the best epoch or not. */
  asked: ReadonlySet<string>;
  ask: (jobId: string) => void;
  /** The request failed, so the training goes on. */
  withdraw: (jobId: string) => void;
}

/**
 * The trainings asked to stop from this page. The AI service reports a stop only once the
 * current step ends, and until then the progress no longer measures the time to the end, so
 * no time left is shown for them (hooks/useTimeLeft.ts, useTrainingLeft).
 */
export const useTrainingStopStore = create<TrainingStopState>()((set) => ({
  asked: new Set(),
  ask: (jobId) => set((s) => ({ asked: new Set(s.asked).add(jobId) })),
  withdraw: (jobId) =>
    set((s) => {
      const asked = new Set(s.asked);
      asked.delete(jobId);
      return { asked };
    }),
}));
