import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('../api/ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/ai')>()),
  finetuneRunningHere: vi.fn(async () => null),
}));

import { AIServiceError, finetuneRunningHere } from '../api/ai';
import type { TrainingStatus } from '../api/aiTraining';
import { TRAINING_POLL_MS, finetuneEnding, useTrainingRun } from './useTrainingRun';
import { useAuthStore } from '../stores/authStore';

type Job = { status: TrainingStatus; progress?: number; message?: string };

describe('useTrainingRun', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('follows a job until it ends, polling at the regular interval', async () => {
    const read = vi
      .fn<() => Promise<Job>>()
      .mockResolvedValueOnce({ status: 'training', progress: 0.4, message: 'Epoch 2' })
      .mockResolvedValueOnce({ status: 'done', progress: 1 });
    const onEnd = vi.fn();
    const { result } = renderHook(() => useTrainingRun<Job>());

    await act(async () => result.current.follow(result.current.begin(), { read, onEnd }));
    expect(result.current.phase).toBe('training');
    expect(result.current.message).toBe('Epoch 2');
    expect(result.current.progress).toBe(0.4);
    expect(onEnd).not.toHaveBeenCalled();

    await act(async () => vi.advanceTimersByTimeAsync(TRAINING_POLL_MS));
    expect(onEnd).toHaveBeenCalledWith({ status: 'done', progress: 1 });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('asks nothing while the page waits behind the sign-in panel', async () => {
    const read = vi.fn<() => Promise<Job>>().mockResolvedValue({ status: 'done', progress: 1 });
    const onEnd = vi.fn();
    const before = useAuthStore.getState().lostUser;
    useAuthStore.setState({ lostUser: { id: 'u1', email: 'a@example.com', full_name: 'A' } });
    try {
      const { result } = renderHook(() => useTrainingRun<Job>());
      await act(async () => result.current.follow(result.current.begin(), { read, onEnd }));
      await act(async () => vi.advanceTimersByTimeAsync(TRAINING_POLL_MS * 5));
      expect(read).not.toHaveBeenCalled();
      useAuthStore.setState({ lostUser: null });
      await act(async () => vi.advanceTimersByTimeAsync(TRAINING_POLL_MS * 2));
      expect(onEnd).toHaveBeenCalledWith({ status: 'done', progress: 1 });
    } finally {
      useAuthStore.setState({ lostUser: before });
    }
  });

  it('stops polling once the run is retired, including a poll already in flight', async () => {
    let answer: (job: Job) => void = () => {};
    const read = vi.fn(() => new Promise<Job>((resolve) => (answer = resolve)));
    const onEnd = vi.fn();
    const { result } = renderHook(() => useTrainingRun<Job>());

    act(() => result.current.follow(result.current.begin(), { read, onEnd }));
    act(() => result.current.retire());
    await act(async () => answer({ status: 'done' }));
    await act(async () => vi.advanceTimersByTimeAsync(TRAINING_POLL_MS * 2));

    expect(onEnd).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('gives up on a run the AI service no longer knows, and says why', async () => {
    const read = vi.fn(async (): Promise<Job> => {
      throw new AIServiceError('Job not found', 404);
    });
    const { result } = renderHook(() => useTrainingRun<Job>());

    await act(async () => result.current.follow(result.current.begin(), { read, onEnd: vi.fn() }));

    expect(result.current.phase).toBe('error');
    expect(result.current.message).toMatch(/can no longer be found/);
  });

  it('ends the run before its capture when one started here is still training', async () => {
    vi.mocked(finetuneRunningHere).mockResolvedValueOnce('A model is training already.');
    const { result } = renderHook(() => useTrainingRun<Job>());

    let goOn = true;
    await act(async () => {
      goOn = await result.current.noneRunningHere(result.current.begin());
    });

    expect(goOn).toBe(false);
    expect(result.current.phase).toBe('error');
    expect(result.current.message).toBe('A model is training already.');
  });
});

describe('finetuneEnding', () => {
  // The end of a training was told with the AI service's headline, "Fine-tuned
  // model beats base SAM2", from 2 frames, while the model's badge said "Too
  // few to tell".
  it('claims no result for a model checked on too few frames', () => {
    const toast = vi.fn();
    const end = finetuneEnding({ setPhase: vi.fn(), setMessage: vi.fn(), toast });
    end({
      job_id: 'j1',
      model_id: 'm1',
      status: 'done',
      progress: 1,
      evaluation: {
        base_model: 'large',
        eval_frames: 2,
        prompted: {
          frames: 2,
          base_iou: 0.6,
          finetuned_iou: 0.8,
          delta: 0.2,
          win_rate: 1,
          wins: 2,
          ties: 0,
          losses: 0,
        },
        propagation: null,
        verdict: {
          beats_base: true,
          recommended: true,
          primary_test: 'prompted',
          headline: 'Fine-tuned model beats base SAM2 on prompted segmentation.',
          min_delta: 0.01,
        },
      },
    });
    expect(toast).toHaveBeenCalledWith(
      'warning',
      'Model trained. Checked on 2 frames only: too few to tell whether it beats the base model.',
    );
  });
});
