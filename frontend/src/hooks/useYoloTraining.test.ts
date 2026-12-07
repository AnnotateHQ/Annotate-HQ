import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../api/ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/ai')>()),
  finetuneRunningHere: vi.fn(async () => null),
  detectorRunningHere: vi.fn(async () => null),
  startDetectorTraining: vi.fn(async () => ({ job_id: 'j1', model_id: 'm1', num_frames: 2 })),
  getDetectorStatus: vi.fn(),
  cancelDetectorTraining: vi.fn(async () => {}),
}));

import { STOPPED_BEFORE_SENDING, STOPPED_TRAINING, useYoloTraining } from './useYoloTraining';
import {
  AIServiceError,
  cancelDetectorTraining,
  detectorRunningHere,
  finetuneRunningHere,
  getDetectorStatus,
  startDetectorTraining,
  type DetectorFrame,
  type DetectorJob,
} from '../api/ai';
import type { CaptureContext } from '../lib/yoloCapture';
import { useToastStore } from '../stores/toastStore';

const FRAMES: DetectorFrame[] = [
  {
    image: 'a',
    objects: [
      {
        class: 0,
        points: [
          [1, 1],
          [5, 5],
        ],
      },
    ],
  },
  {
    image: 'b',
    objects: [
      {
        class: 1,
        points: [
          [2, 2],
          [6, 6],
        ],
      },
    ],
  },
];

const job = (over: Partial<DetectorJob>): DetectorJob => ({
  job_id: 'j1',
  model_id: 'm1',
  kind: 'detector',
  status: 'training',
  progress: 0.2,
  ...over,
});

function setup() {
  const qc = new QueryClient();
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
  const { result } = renderHook(() => useYoloTraining('ws1'), { wrapper });
  return { result, invalidate };
}

const capture = vi.fn(async (ctx: CaptureContext) => {
  void ctx;
  return { frames: FRAMES, samples: ['Sample 1 (final set)'] };
});

const start = (result: { current: ReturnType<typeof useYoloTraining> }) =>
  act(async () => {
    await result.current.run({
      labelIds: ['l1', 'l2'],
      name: 'Box, Hand detector',
      size: 's',
      capture,
    });
  });

describe('a YOLOX training', () => {
  beforeEach(() => {
    vi.mocked(finetuneRunningHere).mockResolvedValue(null);
    vi.mocked(detectorRunningHere).mockResolvedValue(null);
    vi.mocked(startDetectorTraining).mockClear();
    vi.mocked(startDetectorTraining).mockResolvedValue({
      job_id: 'j1',
      model_id: 'm1',
      num_frames: 2,
    });
    vi.mocked(cancelDetectorTraining).mockClear();
    vi.mocked(getDetectorStatus).mockReset();
    capture.mockClear();
    useToastStore.setState({ toasts: [] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // The progress bar shows each step on its own scale: the capture first, then the training at
  // the percentage the AI service reports, as on the Models page.
  it('shows the capture progress, then the training progress on its own scale', async () => {
    let release: () => void = () => {};
    capture.mockImplementationOnce(async (ctx: CaptureContext) => {
      ctx.progress(0.5, 'Capturing frames… (1/2)');
      await new Promise<void>((r) => {
        release = r;
      });
      return { frames: FRAMES, samples: ['Sample 1 (final set)'] };
    });
    vi.mocked(getDetectorStatus).mockResolvedValue(job({ progress: 0.06, epoch: 7, epochs: 100 }));
    const { result } = setup();
    let running: Promise<void> = Promise.resolve();
    act(() => {
      running = result.current.run({
        labelIds: ['l1', 'l2'],
        name: 'Box, Hand detector',
        size: 's',
        capture,
      });
    });
    // With half the frames captured, the bar is half full.
    await waitFor(() => expect(result.current.progress).toBe(0.5));
    await act(async () => {
      release();
      await running;
    });
    await waitFor(() => expect(result.current.job?.epoch).toBe(7));
    // The service reports 6% at epoch 7 of up to 100; the bar shows the same 6% as Labels &
    // Models.
    expect(result.current.progress).toBe(0.06);
    act(() => result.current.reset());
  });

  it('is refused before its frames are captured while a model trains from this browser', async () => {
    vi.mocked(finetuneRunningHere).mockResolvedValue('A model is training already.');
    const { result } = setup();
    await start(result);
    expect(result.current.phase).toBe('error');
    expect(result.current.message).toBe('A model is training already.');
    expect(capture).not.toHaveBeenCalled();
  });

  it('sends the captured frames with their labels, then follows the run to its end', async () => {
    vi.mocked(getDetectorStatus).mockResolvedValue(
      job({
        status: 'done',
        progress: 1,
        model: {
          model_id: 'm1',
          kind: 'detector',
          name: 'Box, Hand detector',
          classes: [],
          workspace_id: 'ws1',
          model_size: 's',
          map50: 0.9,
          precision: 0.8,
          recall: 0.7,
          num_frames: 2,
          val_frames: 1,
          created_at: 0,
        },
      }),
    );
    const { result, invalidate } = setup();
    await start(result);
    expect(startDetectorTraining).toHaveBeenCalledWith({
      frames: FRAMES,
      label_ids: ['l1', 'l2'],
      name: 'Box, Hand detector',
      workspace_id: 'ws1',
      samples: ['Sample 1 (final set)'],
      size: 's',
    });
    await waitFor(() => expect(result.current.phase).toBe('done'));
    expect(getDetectorStatus).toHaveBeenCalledWith('j1', 'ws1');
    // The detector lists are refetched, so the new detector appears in all of them.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['detectors', 'ws1'] });
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain('Detector trained');
  });

  it("shows the service's error message when it refuses the run", async () => {
    vi.mocked(startDetectorTraining).mockRejectedValue(
      new AIServiceError(
        'The training did not start: A fine-tuning job is already running. Please wait.',
        409,
      ),
    );
    const { result } = setup();
    await start(result);
    expect(result.current.phase).toBe('error');
    expect(result.current.message).toMatch(/already running/);
  });

  // A training keeps running after the page is closed. Opening the view again follows it and
  // shows its Stop button.
  it('follows a training this browser started before the page was closed, with its Stop', async () => {
    vi.mocked(detectorRunningHere).mockResolvedValue('j7');
    vi.mocked(getDetectorStatus).mockResolvedValue(job({ job_id: 'j7', epoch: 12, epochs: 100 }));
    const { result } = setup();
    await waitFor(() => expect(result.current.phase).toBe('training'));
    await waitFor(() => expect(result.current.job?.epoch).toBe(12));
    expect(getDetectorStatus).toHaveBeenCalledWith('j7', 'ws1');
    await act(async () => {
      await result.current.stop();
    });
    expect(cancelDetectorTraining).toHaveBeenCalledWith('j7', 'ws1');
  });

  it('stops a running training and shows that no detector was saved', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(getDetectorStatus).mockResolvedValue(job({ epoch: 2, epochs: 100, loss: 3.2 }));
    const { result } = setup();
    await start(result);
    await waitFor(() => expect(result.current.job?.epoch).toBe(2));
    expect(result.current.phase).toBe('training');
    await act(async () => {
      await result.current.stop();
    });
    expect(cancelDetectorTraining).toHaveBeenCalledWith('j1', 'ws1');
    expect(result.current.stopping).toBe(true);
    vi.mocked(getDetectorStatus).mockResolvedValue(
      job({ status: 'cancelled', message: 'Stopped' }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(result.current.phase).toBe('stopped');
    expect(result.current.message).toBe(STOPPED_TRAINING);
  });

  it('stops during the capture without sending anything', async () => {
    let release: () => void = () => {};
    let seen: CaptureContext | null = null;
    capture.mockImplementationOnce(async (ctx) => {
      seen = ctx;
      await new Promise<void>((r) => (release = r));
      return { frames: FRAMES, samples: [] };
    });
    const { result } = setup();
    let running: Promise<void> = Promise.resolve();
    act(() => {
      running = result.current.run({ labelIds: ['l1'], name: 'n', size: 's', capture });
    });
    await waitFor(() => expect(capture).toHaveBeenCalled());
    await act(async () => {
      await result.current.stop();
    });
    expect(seen!.alive()).toBe(false);
    await act(async () => {
      release();
      await running;
    });
    expect(result.current.phase).toBe('stopped');
    expect(result.current.message).toBe(STOPPED_BEFORE_SENDING);
    expect(startDetectorTraining).not.toHaveBeenCalled();
  });

  it('cancels the training started by frames that were sent before a Stop', async () => {
    let answer: (v: { job_id: string; model_id: string; num_frames: number }) => void = () => {};
    vi.mocked(startDetectorTraining).mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const { result } = setup();
    let running: Promise<void> = Promise.resolve();
    act(() => {
      running = result.current.run({ labelIds: ['l1'], name: 'n', size: 's', capture });
    });
    await waitFor(() => expect(result.current.phase).toBe('uploading'));
    await act(async () => {
      await result.current.stop();
    });
    expect(result.current.phase).toBe('stopped');
    await act(async () => {
      answer({ job_id: 'j9', model_id: 'm9', num_frames: 2 });
      await running;
    });
    expect(cancelDetectorTraining).toHaveBeenCalledWith('j9', 'ws1');
    expect(getDetectorStatus).not.toHaveBeenCalled();
  });
});
