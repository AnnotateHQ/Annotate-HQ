import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTimeLeft, useTrainingLeft } from './useTimeLeft';
import { useTrainingStopStore } from '../stores/trainingStopStore';
import YoloProgress from '../components/finetune/YoloProgress';
import type { YoloTraining } from './useYoloTraining';
import type { DetectorJob } from '../api/ai';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('useTimeLeft', () => {
  it('estimates from the moves it watched, and starts again for other work', () => {
    const initialProps: { p: number | null; key: string } = { p: 0.1, key: 'a' };
    const { result, rerender } = renderHook(({ p, key }) => useTimeLeft(p, key), { initialProps });
    expect(result.current).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    rerender({ p: 0.2, key: 'a' });
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    rerender({ p: 0.4, key: 'a' });
    // 20% in 20 s, 60% to go.
    expect(result.current).toBe(60);
    rerender({ p: 0.5, key: 'b' });
    expect(result.current).toBeNull();
    rerender({ p: null, key: 'b' });
    expect(result.current).toBeNull();
  });

  it('stops estimating work that stops moving, even with nothing drawing the page', () => {
    const { result, rerender } = renderHook(({ p }) => useTimeLeft(p), {
      initialProps: { p: 0.3 },
    });
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    rerender({ p: 0.4 });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    rerender({ p: 0.5 });
    expect(result.current).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(130_000);
    });
    expect(result.current).toBeNull();
  });
});

// After Stop, the progress no longer measures the time to the end: the estimate kept growing
// while the training stopped, kept its best epoch or was compared against the base model.
describe('useTrainingLeft', () => {
  type Job = {
    job_id: string;
    status: string;
    finishing?: boolean;
    waiting?: 'start' | 'pause' | null;
    pauses?: number;
  };
  const watched = (job: Job) => {
    const { result, rerender } = renderHook(({ p, j }) => useTrainingLeft(p, j), {
      initialProps: { p: 0.1, j: job },
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    rerender({ p: 0.2, j: job });
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    rerender({ p: 0.4, j: job });
    return { result, rerender };
  };
  const training: Job = { job_id: 'j1', status: 'training' };

  it('estimates while the training trains', () => {
    expect(watched(training).result.current).toBe(60);
  });

  it('says nothing once the training keeps its best so far or is compared with the base', () => {
    const { result, rerender } = watched(training);
    rerender({ p: 0.4, j: { ...training, finishing: true } });
    expect(result.current).toBeNull();
    rerender({ p: 0.4, j: { ...training, status: 'evaluating' } });
    expect(result.current).toBeNull();
  });

  // A training pauses while people use AI from the editor: no estimate during the pause, and
  // the pace is measured again once it goes on, so the pause does not slow the estimate.
  it('says nothing during a pause for the people using AI, and measures afresh after it', () => {
    const { result, rerender } = watched(training);
    rerender({ p: 0.4, j: { ...training, waiting: 'pause', pauses: 1 } });
    expect(result.current).toBeNull();
    act(() => {
      vi.advanceTimersByTime(600_000);
    });
    rerender({ p: 0.4, j: { ...training, waiting: null, pauses: 1 } });
    expect(result.current).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    rerender({ p: 0.5, j: { ...training, pauses: 1 } });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    rerender({ p: 0.6, j: { ...training, pauses: 1 } });
    // 10% in 10 s after the pause, 40% to go.
    expect(result.current).toBe(40);
  });

  it('says nothing once someone here asks it to stop', () => {
    const { result } = watched(training);
    act(() => useTrainingStopStore.getState().ask('j1'));
    expect(result.current).toBeNull();
    act(() => useTrainingStopStore.getState().withdraw('j1'));
    expect(useTrainingStopStore.getState().asked.has('j1')).toBe(false);
  });
});

// A training can run for a long time on a CPU, so its progress shows the time
// left as well as the epoch.
describe('a detector training', () => {
  const training = (progress: number, job: Partial<DetectorJob> = {}) =>
    ({
      phase: 'training',
      progress,
      message: 'Training…',
      job: { job_id: 'j1', status: 'training', progress, epoch: 3, epochs: 25, ...job },
      busy: true,
      stopping: false,
      stop: vi.fn(),
      finish: vi.fn(),
      reset: vi.fn(),
      run: vi.fn(),
    }) as unknown as YoloTraining;

  it('says the time left to its last epoch, and that it may stop sooner', () => {
    const view = render(<YoloProgress training={training(0.1, { patience: 5 })} />);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    view.rerender(<YoloProgress training={training(0.12, { patience: 5 })} />);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    view.rerender(<YoloProgress training={training(0.2, { patience: 5 })} />);
    // 8% in a minute, 80% to go.
    expect(
      screen.getByText(/^about 10 minutes left, less if it stops early · epoch 3 of up to 25/),
    ).toBeInTheDocument();
  });

  it('with no frames kept aside, it runs every epoch', () => {
    const view = render(<YoloProgress training={training(0.1, { patience: null })} />);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    view.rerender(<YoloProgress training={training(0.12, { patience: null })} />);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    view.rerender(<YoloProgress training={training(0.2, { patience: null })} />);
    expect(screen.getByText(/^about 10 minutes left · epoch 3/)).toBeInTheDocument();
  });
});
