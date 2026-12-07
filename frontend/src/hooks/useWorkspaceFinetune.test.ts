import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

vi.mock('../api/ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/ai')>()),
  finetuneRunningHere: vi.fn(async () => null),
  detectorRunningHere: vi.fn(async () => null),
  startFinetune: vi.fn(async () => ({ job_id: 'ft1', model_id: 'm1', num_frames: 2 })),
  getFinetuneStatus: vi.fn(),
}));
// Uses the real planning code and replaces only the capture, which loads each
// video.
vi.mock('../lib/finetuneCapture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/finetuneCapture')>()),
  captureDatasetFrames: vi.fn(async () => ({ images: ['a', 'b'], masks: ['a', 'b'] })),
}));

import { droppedMessage, useWorkspaceFinetune } from './useWorkspaceFinetune';
import { TRAINING_CANCELLED } from './useTrainingRun';
import { finetuneRunningHere, getFinetuneStatus, startFinetune } from '../api/ai';
import { captureDatasetFrames, type SampleFrames } from '../lib/finetuneCapture';
import { useToastStore } from '../stores/toastStore';

describe('the samples a run left out', () => {
  it('names each, with why when known', () => {
    expect(droppedMessage([{ sampleName: 'S2', note: 'Not worked out in time.' }])).toBe(
      '1 sample left out, with nothing to train on: S2 (Not worked out in time.)',
    );
    expect(
      droppedMessage([
        { sampleName: 'S2', note: null },
        { sampleName: 'S3', note: 'Too many shapes.' },
      ]),
    ).toBe('2 samples left out, with nothing to train on: S2; S3 (Too many shapes.)');
  });
});

/** One sample, its one object outlined on two frames. */
const sample: SampleFrames = {
  sampleId: 's1',
  sampleName: 'Sample 1',
  datasetId: 'd1',
  datasetName: 'Video 1',
  fps: 30,
  framesByNumber: new Map([
    [
      0,
      new Map([
        [
          'u:g1',
          [
            [
              [0, 0],
              [9, 0],
              [9, 9],
            ],
          ],
        ],
      ]),
    ],
    [
      10,
      new Map([
        [
          'u:g1',
          [
            [
              [0, 0],
              [9, 0],
              [9, 9],
            ],
          ],
        ],
      ]),
    ],
  ]),
  exampleCount: 2,
  sourceTag: 'final set',
  provenance: 'final set',
  note: null,
  pending: false,
};

/** A sample alone in its video, its one object outlined on `frames` frames. */
const inVideo = (n: number, frames: number): SampleFrames => ({
  ...sample,
  sampleId: `s${n}`,
  sampleName: `Sample ${n}`,
  datasetId: `d${n}`,
  datasetName: `Video ${n}`,
  framesByNumber: new Map(
    Array.from({ length: frames }, (_, i) => [
      i * 10,
      new Map([['u:g1', sample.framesByNumber.get(0)!.get('u:g1')!]]),
    ]),
  ),
  exampleCount: frames,
});

const start = (result: { current: ReturnType<typeof useWorkspaceFinetune> }) =>
  act(async () => {
    await result.current.run({
      samples: [sample],
      labelId: 'l1',
      labelName: 'Artery',
      name: 'Artery',
      source: 'auto',
    });
  });

describe('a workspace training', () => {
  beforeEach(() => {
    vi.mocked(captureDatasetFrames).mockClear();
    vi.mocked(startFinetune).mockClear();
    vi.mocked(finetuneRunningHere).mockResolvedValue(null);
    useToastStore.setState({ toasts: [] });
  });

  it('is refused before its frames are captured while one started here still trains', async () => {
    vi.mocked(finetuneRunningHere).mockResolvedValue('A model is training already.');
    const { result } = renderHook(() => useWorkspaceFinetune('ws1'));
    await start(result);
    expect(result.current.phase).toBe('error');
    expect(result.current.message).toBe('A model is training already.');
    expect(captureDatasetFrames).not.toHaveBeenCalled();
    expect(startFinetune).not.toHaveBeenCalled();
  });

  // A reset or a page change stops the off-screen capture before its next frame.
  it('stops capturing once the run is reset', async () => {
    let captureAlive: (() => boolean) | undefined;
    let finishCapture = () => {};
    vi.mocked(captureDatasetFrames).mockImplementationOnce(async (_v, _onFrame, alive) => {
      captureAlive = alive;
      await new Promise<void>((resolve) => (finishCapture = resolve));
      return { images: ['a', 'b'], masks: ['a', 'b'] };
    });
    const { result } = renderHook(() => useWorkspaceFinetune('ws1'));
    let running: Promise<void> = Promise.resolve();
    act(() => {
      running = result.current.run({
        samples: [sample],
        labelId: 'l1',
        labelName: 'Artery',
        name: 'Artery',
        source: 'auto',
      });
    });
    await waitFor(() => expect(captureAlive).toBeDefined());
    expect(captureAlive!()).toBe(true);
    act(() => result.current.reset());
    expect(captureAlive!()).toBe(false);
    finishCapture();
    await act(() => running);
    expect(startFinetune).not.toHaveBeenCalled();
  });

  // The count is of the videos trained on, and the video kept aside for the
  // test is named, so it does not look left out.
  it('names the video kept aside for the test while it captures the others', async () => {
    let finishCapture = () => {};
    vi.mocked(captureDatasetFrames).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (finishCapture = resolve));
      return { images: ['a', 'b'], masks: ['a', 'b'] };
    });
    const { result } = renderHook(() => useWorkspaceFinetune('ws1'));
    let running: Promise<void> = Promise.resolve();
    act(() => {
      running = result.current.run({
        samples: [inVideo(1, 4), inVideo(2, 5), inVideo(3, 3)],
        labelId: 'l1',
        labelName: 'Artery',
        name: 'Artery',
        source: 'auto',
      });
    });
    await waitFor(() =>
      expect(result.current.message).toBe(
        'Capturing "Video 1" (video 1 of 2 to train on; "Video 3" is kept aside for the test)…',
      ),
    );
    finishCapture();
    await act(() => running);
    act(() => result.current.reset());
  });

  // During training the progress bar shows the training's own percentage, the
  // same value as the "Training now" card on the page.
  it('follows the training at its own percent', async () => {
    vi.mocked(getFinetuneStatus).mockResolvedValue({
      job_id: 'ft1',
      model_id: 'm1',
      status: 'training',
      progress: 0.06,
    });
    const { result } = renderHook(() => useWorkspaceFinetune('ws1'));
    await start(result);
    await waitFor(() => expect(result.current.job?.progress).toBe(0.06));
    expect(result.current.progress).toBe(0.06);
    act(() => result.current.reset());
  });

  it('tells its caller once the model is trained, and only then', async () => {
    vi.mocked(getFinetuneStatus).mockResolvedValue({
      job_id: 'ft1',
      model_id: 'm1',
      status: 'done',
      progress: 1,
    });
    const onDone = vi.fn();
    const { result } = renderHook(() => useWorkspaceFinetune('ws1', onDone));
    await start(result);
    await waitFor(() => expect(result.current.phase).toBe('done'));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('says so when the run is cancelled elsewhere, instead of going back to the form', async () => {
    vi.mocked(getFinetuneStatus).mockResolvedValue({
      job_id: 'ft1',
      model_id: 'm1',
      status: 'cancelled',
      progress: 0.4,
    });
    const { result } = renderHook(() => useWorkspaceFinetune('ws1'));
    await start(result);
    await waitFor(() => expect(result.current.phase).toBe('error'));
    expect(result.current.message).toBe(TRAINING_CANCELLED);
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(TRAINING_CANCELLED);
  });
});
