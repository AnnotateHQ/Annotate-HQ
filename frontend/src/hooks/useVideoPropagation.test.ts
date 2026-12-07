import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

// The AI service is available and every seek hangs, so a run stays in its capture, with the
// player controls locked, for as long as a test needs. Each test sets the answers to the calls
// a run makes after its capture.
vi.mock('../api/ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/ai')>()),
  assertAIUsable: vi.fn(async () => {}),
  captureFrameAsBase64: vi.fn(() => 'img'),
  initVideoSession: vi.fn(),
  addVideoPrompt: vi.fn(async () => ({ success: true, object_id: 1 })),
  propagateVideo: vi.fn(),
  closeVideoSession: vi.fn(async () => {}),
}));
vi.mock('../lib/videoSeek', () => ({
  seekToTime: vi.fn(() => new Promise<void>(() => {})),
  showsFrame: vi.fn(() => true),
}));
vi.mock('../lib/finetuneCapture', () => ({
  FINETUNE_MAX_DIM: 1024,
  rasterizeMask: vi.fn(() => 'mask'),
}));
vi.mock('./useFinetuneSync', () => ({
  forgetMissingPairing: vi.fn(),
  refreshPairings: vi.fn(),
}));

import { useVideoPropagation, type PropagationSeed } from './useVideoPropagation';
import { usePlaybackStore } from '../stores/editor/playbackStore';
import { useAnnotationStore } from '../stores/editor/annotationStore';
import { useViewportStore } from '../stores/editor/viewportStore';
import { useEditorUIStore } from '../stores/editor/editorUIStore';
import { useToastStore } from '../stores/toastStore';
import type { EditorAnnotation } from '../stores/editor/types';
import {
  AIServiceError,
  PropagationAborted,
  addVideoPrompt,
  closeVideoSession,
  initVideoSession,
  propagateVideo,
} from '../api/ai';
import { seekToTime } from '../lib/videoSeek';
import { forgetMissingPairing, refreshPairings } from './useFinetuneSync';

const seed: PropagationSeed = {
  ids: ['seed'],
  polygons: [
    [
      [0, 0],
      [40, 0],
      [40, 40],
    ],
  ],
  labelId: 'label',
  labelName: 'Label',
  trackId: null,
  instanceId: null,
  groupId: null,
};

function startCapture() {
  const hook = renderHook(() => useVideoPropagation());
  act(() => {
    void hook.result.current.startFromPolygon(seed, 0, 5);
  });
  return hook;
}

describe('useVideoPropagation and the capture lock', () => {
  beforeEach(() => {
    const video = {
      videoWidth: 1280,
      videoHeight: 720,
      duration: 10,
      currentTime: 0,
    } as unknown as HTMLVideoElement;
    usePlaybackStore.setState({
      capturing: false,
      currentFrame: 3,
      totalFrames: 300,
      fps: 30,
      rangeStart: 0,
      rangeEnd: null,
      videoElement: video,
      hlsInstance: null,
    });
    useViewportStore.setState({ videoSize: { width: 1280, height: 720 } });
    useAnnotationStore.setState({
      readOnly: false,
      annotations: [
        {
          id: 'seed',
          labelId: 'label',
          labelName: 'Label',
          labelColor: '#f00',
          frameNumber: 3,
          type: 'polygon',
          geometry: seed.polygons[0]!,
          groupId: 1,
          instanceId: 1,
          visible: true,
        } as EditorAnnotation,
      ],
    });
  });

  // Leaving the editor during a capture frees the player controls at once, not when the
  // pending seek times out (up to about ten seconds later), so the next sample can move to its
  // own frame.
  it('leaving the editor during a capture frees the player controls at once', async () => {
    const { unmount } = startCapture();
    await waitFor(() => expect(usePlaybackStore.getState().capturing).toBe(true));
    unmount();
    expect(usePlaybackStore.getState().capturing).toBe(false);
    usePlaybackStore.getState().setCurrentFrame(7);
    expect(usePlaybackStore.getState().currentFrame).toBe(7);
  });

  it('closing the run during a capture frees them too', async () => {
    const { result } = startCapture();
    await waitFor(() => expect(usePlaybackStore.getState().capturing).toBe(true));
    act(() => result.current.reset());
    expect(usePlaybackStore.getState().capturing).toBe(false);
  });

  // While this flag is set, the editor page asks for confirmation before it is left, because
  // leaving stops the run.
  it('tells the page a run is under way, from its capture until it ends', async () => {
    useEditorUIStore.setState({ propagationRunning: false });
    const { result } = startCapture();
    await waitFor(() => expect(useEditorUIStore.getState().propagationRunning).toBe(true));
    act(() => result.current.reset());
    expect(useEditorUIStore.getState().propagationRunning).toBe(false);
  });

  it('clears it when the editor is left during a run', async () => {
    useEditorUIStore.setState({ propagationRunning: false });
    const { unmount } = startCapture();
    await waitFor(() => expect(useEditorUIStore.getState().propagationRunning).toBe(true));
    unmount();
    expect(useEditorUIStore.getState().propagationRunning).toBe(false);
  });

  it('leaves alone a capture lock that is not its own (a fine-tune capture)', () => {
    const { unmount } = renderHook(() => useVideoPropagation());
    usePlaybackStore.getState().setCapturing(true);
    unmount();
    expect(usePlaybackStore.getState().capturing).toBe(true);
  });
});

describe('useVideoPropagation: how a run ends', () => {
  // A track the user propagated earlier: its seed on frame 3, and the masks an earlier run
  // wrote on frames 4 and 5.
  const piece = (id: string, frame: number, source?: EditorAnnotation['source']) =>
    ({
      id,
      labelId: 'label',
      labelName: 'Label',
      labelColor: '#f00',
      frameNumber: frame,
      type: 'polygon',
      geometry: seed.polygons[0]!,
      groupId: 1,
      instanceId: 1,
      trackId: 'T',
      source,
      visible: true,
    }) as EditorAnnotation;
  const track = [piece('seed', 3), piece('p4', 4, 'propagated'), piece('p5', 5, 'propagated')];
  const again: PropagationSeed = { ...seed, trackId: 'T', instanceId: 1, groupId: 1 };

  const toastText = () =>
    useToastStore
      .getState()
      .toasts.map((t) => t.message)
      .join(' ');

  beforeEach(() => {
    vi.mocked(seekToTime).mockImplementation(async () => {});
    vi.mocked(initVideoSession).mockReset();
    vi.mocked(propagateVideo).mockReset();
    vi.mocked(closeVideoSession).mockClear();
    vi.mocked(forgetMissingPairing).mockClear();
    vi.mocked(refreshPairings).mockClear();
    useToastStore.setState({ toasts: [] });
    useEditorUIStore.setState({ finetuneModelByLabel: {} });
    useAnnotationStore.setState({ annotations: track, undoStack: [], readOnly: false });
    usePlaybackStore.setState({
      capturing: false,
      keyframes: null,
      keptOnly: false,
      currentFrame: 3,
      totalFrames: 300,
      fps: 30,
      rangeStart: 0,
      rangeEnd: null,
      videoElement: {
        videoWidth: 1280,
        videoHeight: 720,
        duration: 10,
        currentTime: 0,
      } as unknown as HTMLVideoElement,
      hlsInstance: null,
    });
    useViewportStore.setState({ videoSize: { width: 1280, height: 720 } });
  });
  afterEach(() => {
    vi.mocked(seekToTime).mockImplementation(() => new Promise<void>(() => {}));
  });

  const ids = () =>
    useAnnotationStore
      .getState()
      .annotations.map((a) => a.id)
      .sort();

  it('keeps the existing track when the run fails before computing anything', async () => {
    // A failed session start (here, a missing fine-tuned model) must not remove the existing
    // track.
    useEditorUIStore.setState({ finetuneModelByLabel: { label: { id: 'm1', name: 'Mine' } } });
    vi.mocked(initVideoSession).mockRejectedValue(
      new AIServiceError(
        'Failed to init video session: Fine-tuned model not found',
        404,
        'model_not_found',
      ),
    );
    const { result } = renderHook(() => useVideoPropagation());
    await act(async () => {
      await result.current.startFromPolygon(again, 0, 5);
    });
    expect(ids()).toEqual(['p4', 'p5', 'seed']);
    expect(result.current.error).toMatch(/nothing was changed/);
    // The pairing with the deleted model is removed and refetched, so the label no longer
    // shows as tuned.
    expect(forgetMissingPairing).toHaveBeenCalledWith('label');
    expect(toastText()).toMatch(/no longer exists/);
    expect(toastText()).not.toMatch(/Removed/);
  });

  // The requested fine-tuned model is shown from the start, not only once the session is up.
  it('shows the fine-tuned model from the start, before the session is up', async () => {
    useEditorUIStore.setState({ finetuneModelByLabel: { label: { id: 'm1', name: 'Mine' } } });
    vi.mocked(initVideoSession).mockImplementation(() => new Promise(() => {}));
    const { result, unmount } = renderHook(() => useVideoPropagation());
    act(() => {
      void result.current.startFromPolygon(again, 0, 5);
    });
    await waitFor(() => expect(result.current.step).not.toBe('idle'));
    expect(result.current.usedFinetune).toBe(true);
    unmount();
  });

  it('keeps it, and closes the session, when the propagation itself fails', async () => {
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs1',
      num_frames: 6,
      frame_size: [1024, 576],
    });
    vi.mocked(propagateVideo).mockRejectedValue(new Error('Propagation failed'));
    const { result } = renderHook(() => useVideoPropagation());
    await act(async () => {
      await result.current.startFromPolygon(again, 0, 5);
    });
    expect(ids()).toEqual(['p4', 'p5', 'seed']);
    expect(toastText()).toBe(
      'Propagation failed. Nothing was changed. The existing track is kept.',
    );
    expect(closeVideoSession).toHaveBeenCalledWith('vs1');
    expect(result.current.sessionId).toBeNull();
  });

  // When the service's error already begins with "Propagation failed:" (for example, an nginx
  // error page instead of the response), the prefix appears only once.
  it('shows the failure prefix only once', async () => {
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs1',
      num_frames: 6,
      frame_size: [1024, 576],
    });
    vi.mocked(propagateVideo).mockRejectedValue(
      new Error('Propagation failed: The server is restarting or busy. Try again in a moment.'),
    );
    const { result } = renderHook(() => useVideoPropagation());
    await act(async () => {
      await result.current.startFromPolygon(again, 0, 5);
    });
    expect(toastText()).toBe(
      'Propagation failed: The server is restarting or busy. Try again in a moment. Nothing was changed. The existing track is kept.',
    );
  });

  // The session error's own prefix is removed, so "Propagation failed" is not followed by
  // "Failed to init video session".
  it('reports a failed session start without repeating the prefix', async () => {
    vi.mocked(initVideoSession).mockRejectedValue(
      new AIServiceError(
        'Failed to init video session: The server is restarting or busy. Try again in a moment.',
        502,
      ),
    );
    const { result } = renderHook(() => useVideoPropagation());
    await act(async () => {
      await result.current.startFromPolygon(again, 0, 5);
    });
    expect(toastText()).toBe(
      'Propagation failed: The server is restarting or busy. Try again in a moment. Nothing was changed. The existing track is kept.',
    );
  });

  // 1280x720 is captured at 1024x576: the prompt goes out at 0.8 and the
  // masks come back at 1.25.
  it('sends a box seed as a box prompt at the capture size', async () => {
    vi.mocked(addVideoPrompt).mockClear();
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs1',
      num_frames: 6,
      frame_size: [1024, 576],
    });
    vi.mocked(propagateVideo).mockImplementation(() => new Promise(() => {}));
    const box: PropagationSeed = {
      ...again,
      shape: 'box',
      polygons: [
        [
          [10, 20],
          [110, 20],
          [110, 70],
          [10, 70],
        ],
      ],
    };
    const { result } = renderHook(() => useVideoPropagation());
    act(() => {
      void result.current.startFromPolygon(box, 0, 5);
    });
    await waitFor(() => expect(addVideoPrompt).toHaveBeenCalled());
    expect(vi.mocked(addVideoPrompt).mock.calls[0]).toEqual([
      'vs1',
      0,
      undefined,
      undefined,
      [8, 16, 88, 56],
    ]);
  });

  it('shows the masks found scaled back to the annotation space, in the run label', async () => {
    vi.mocked(addVideoPrompt).mockClear();
    // Another label is active by the time the masks arrive.
    useEditorUIStore.setState({ activeLabelColor: '#00f' });
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs1',
      num_frames: 6,
      frame_size: [1024, 576],
    });
    vi.mocked(propagateVideo).mockResolvedValue({
      success: true,
      num_frames: 6,
      results: {
        '1': {
          '4': {
            polygons: [
              [
                [0, 0],
                [80, 0],
                [80, 40],
              ],
            ],
          },
        },
      },
    });
    const { result } = renderHook(() => useVideoPropagation());
    await act(async () => {
      await result.current.startFromPolygon(again, 0, 5);
    });
    const [points, mask] = vi.mocked(addVideoPrompt).mock.calls[0]!.slice(2, 4) as [
      { x: number; y: number }[],
      string,
    ];
    expect(points[0]).toMatchObject({ x: (80 / 3) * 0.8, y: (40 / 3) * 0.8 });
    expect(mask).toBe('mask');
    expect(useEditorUIStore.getState().propagationPreview).toEqual([
      {
        frameIndex: 4,
        polygon: [
          [0, 0],
          [100, 0],
          [100, 50],
        ],
        color: '#f00',
      },
    ]);
  });

  it("sends the person's own shape further on, and a shape taken joins the track", async () => {
    const drawn = { ...piece('m5', 5, 'manual'), trackId: null, groupId: 2, instanceId: 2 };
    useAnnotationStore.setState({ annotations: [...track, drawn] });
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs1',
      num_frames: 6,
      frame_size: [1024, 576],
    });
    const mask = { polygons: [seed.polygons[0]!] };
    vi.mocked(propagateVideo).mockResolvedValue({
      success: true,
      num_frames: 6,
      results: { '1': { '4': mask, '5': mask, '6': mask } },
      picked: { '1': { '5': 0 } },
    });
    const { result } = renderHook(() => useVideoPropagation());
    await act(async () => {
      await result.current.startFromPolygon(again, 0, 5);
    });
    expect(vi.mocked(propagateVideo).mock.calls[0]![5]).toEqual([
      { object_id: 1, frame_idx: 2, mask: 'mask' },
    ]);
    // Nothing is shown on the frame where the shape was taken.
    expect(useEditorUIStore.getState().propagationPreview.map((p) => p.frameIndex)).toEqual([4, 6]);
    act(() => result.current.acceptResults());
    const after = useAnnotationStore.getState().annotations;
    expect(after.find((a) => a.id === 'm5')).toMatchObject({ trackId: 'T', groupId: 1 });
    expect(after.filter((a) => a.frameNumber === 5).map((a) => a.id)).toEqual(['m5']);
    expect(
      after
        .filter((a) => a.trackId === 'T')
        .map((a) => a.frameNumber)
        .sort(),
    ).toEqual([3, 4, 5, 6]);
  });

  it('keeps it when the run finds nothing beyond the seed', async () => {
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs1',
      num_frames: 6,
      frame_size: [1024, 576],
    });
    vi.mocked(propagateVideo).mockResolvedValue({
      success: true,
      num_frames: 6,
      results: { '1': { '3': { polygons: [seed.polygons[0]!] } } },
    });
    const { result } = renderHook(() => useVideoPropagation());
    await act(async () => {
      await result.current.startFromPolygon(again, 0, 5);
    });
    expect(result.current.step).toBe('reviewing');
    act(() => result.current.acceptResults());
    expect(ids()).toEqual(['p4', 'p5', 'seed']);
    expect(toastText()).toMatch(/found nothing beyond this frame, so nothing was changed/);
  });

  // A sample at 1 fps of a 30 fps video has only every 30th frame: masks on
  // the frames between could never be reached or checked.
  it("propagates with the label's own size of plain SAM2", async () => {
    useEditorUIStore.setState({ baseSizeByLabel: { label: 'small' } });
    vi.mocked(initVideoSession).mockImplementation(() => new Promise(() => {}));
    const { result, unmount } = renderHook(() => useVideoPropagation());
    act(() => {
      void result.current.startFromPolygon(again, 0, 5);
    });
    await waitFor(() => expect(initVideoSession).toHaveBeenCalled());
    expect(vi.mocked(initVideoSession).mock.calls[0]!.slice(2)).toEqual([null, 'small']);
    unmount();
    useEditorUIStore.setState({ baseSizeByLabel: {} });
  });

  it('keeps the model and size it started with, whatever is chosen meanwhile', async () => {
    useEditorUIStore.setState({ baseSizeByLabel: { label: 'small' } });
    vi.mocked(initVideoSession).mockImplementation(() => new Promise(() => {}));
    const { result, unmount } = renderHook(() => useVideoPropagation());
    act(() => {
      void result.current.startFromPolygon(again, 0, 5);
    });
    await waitFor(() => expect(initVideoSession).toHaveBeenCalled());
    expect([result.current.modelName, result.current.baseSize]).toEqual([null, 'small']);
    // The label gets a fine-tuned model while the run goes on: the run is unchanged.
    act(() =>
      useEditorUIStore.setState({
        baseSizeByLabel: {},
        finetuneModelByLabel: { label: { id: 'm1', name: 'Tuned' } },
      }),
    );
    expect([result.current.modelName, result.current.baseSize]).toEqual([null, 'small']);
    unmount();
    useEditorUIStore.setState({ baseSizeByLabel: {}, finetuneModelByLabel: {} });
  });

  it('writes masks only on the frames a reduced frame rate sample keeps', async () => {
    usePlaybackStore.setState({ keyframes: [0, 3, 6, 9], keptOnly: true });
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs1',
      num_frames: 6,
      frame_size: [1024, 576],
    });
    const mask = { polygons: [seed.polygons[0]!] };
    vi.mocked(propagateVideo).mockResolvedValue({
      success: true,
      num_frames: 6,
      results: { '1': { '3': mask, '4': mask, '5': mask, '6': mask, '7': mask, '8': mask } },
    });
    const { result } = renderHook(() => useVideoPropagation());
    await act(async () => {
      await result.current.startFromPolygon(again, 0, 5);
    });
    // Only the kept frames go to SAM2, and the frame count is in kept frames: 5 forward covers
    // all three.
    expect(vi.mocked(initVideoSession).mock.calls[0]![1]).toEqual([3, 6, 9]);
    // No model and no size of its own: the workspace's.
    expect(vi.mocked(initVideoSession).mock.calls[0]!.slice(2)).toEqual([null, undefined]);
    act(() => result.current.acceptResults());
    const frames = useAnnotationStore.getState().annotations.map((a) => a.frameNumber);
    expect(frames.sort()).toEqual([3, 6]);
  });

  it('gives SAM2 every frame between them when chosen, and keeps masks on them only', async () => {
    usePlaybackStore.setState({ keyframes: [0, 3, 6, 9], keptOnly: true });
    useEditorUIStore.setState({ everyFrame: true });
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs1',
      num_frames: 7,
      frame_size: [1024, 576],
    });
    const mask = { polygons: [seed.polygons[0]!] };
    vi.mocked(propagateVideo).mockResolvedValue({
      success: true,
      num_frames: 7,
      results: { '1': { '3': mask, '4': mask, '5': mask, '6': mask, '7': mask, '8': mask } },
    });
    const { result } = renderHook(() => useVideoPropagation());
    try {
      await act(async () => {
        await result.current.startFromPolygon(again, 0, 5);
      });
      expect(vi.mocked(initVideoSession).mock.calls[0]![1]).toEqual([3, 4, 5, 6, 7, 8, 9]);
      act(() => result.current.acceptResults());
      const frames = useAnnotationStore.getState().annotations.map((a) => a.frameNumber);
      expect(frames.sort()).toEqual([3, 6]);
    } finally {
      useEditorUIStore.setState({ everyFrame: false });
    }
  });

  it('gives the masks the text the object has when the run ends, including cleared text', async () => {
    useAnnotationStore.setState({ annotations: track.map((a) => ({ ...a, text: 'left hand' })) });
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs1',
      num_frames: 6,
      frame_size: [1024, 576],
    });
    const mask = { polygons: [seed.polygons[0]!] };
    vi.mocked(propagateVideo).mockResolvedValue({
      success: true,
      num_frames: 6,
      results: { '1': { '3': mask, '4': mask, '5': mask } },
    });
    const { result } = renderHook(() => useVideoPropagation());
    await act(async () => {
      await result.current.startFromPolygon(again, 0, 5);
    });
    // Cleared before the results are accepted.
    act(() => {
      useAnnotationStore.getState().setObjectText('seed', '');
    });
    act(() => result.current.acceptResults());
    const after = useAnnotationStore.getState().annotations;
    expect(after.map((a) => a.frameNumber).sort()).toEqual([3, 4, 5]);
    expect(after.every((a) => a.text === undefined)).toBe(true);
  });

  // The waiting message counts the jobs ahead and says they may be Track runs, which can take
  // several minutes.
  it('shows how many jobs are ahead, and that they may be Track runs', async () => {
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs3',
      num_frames: 6,
      frame_size: [1024, 576],
    });
    vi.mocked(propagateVideo).mockImplementation((_s, _o, _d, onProgress) => {
      onProgress?.({ status: 'queued', progress: 0, ahead: 1 });
      return new Promise(() => {});
    });
    const { result, unmount } = renderHook(() => useVideoPropagation());
    act(() => {
      void result.current.startFromPolygon(again, 0, 5);
    });
    await waitFor(() =>
      expect(result.current.progress).toBe('Waiting: 1 Track or Propagate job ahead of you'),
    );
    unmount();
  });

  // On a CPU a propagation takes minutes, so the panel and the top bar show the time left,
  // estimated from how fast the percentage rises.
  it('shows the time left, estimated from how fast the percentage rises', async () => {
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs3',
      num_frames: 6,
      frame_size: [1024, 576],
    });
    const clock = vi.spyOn(Date, 'now');
    vi.mocked(propagateVideo).mockImplementation((_s, _o, _d, onProgress) => {
      // The first value is not used for the estimate; the speed comes from 20% at 1 s to 40%
      // at 21 s.
      for (const [progress, at] of [
        [10, 0],
        [20, 1000],
        [40, 21_000],
      ] as const) {
        clock.mockReturnValue(1_000_000 + at);
        onProgress?.({ status: 'running', progress, ahead: 0 });
      }
      return new Promise(() => {});
    });
    const { result, unmount } = renderHook(() => useVideoPropagation());
    try {
      act(() => {
        void result.current.startFromPolygon(again, 0, 5);
      });
      await waitFor(() =>
        expect(result.current.progress).toBe('Propagating… 40%, about 1 minute left'),
      );
      expect(useEditorUIStore.getState().myPropagation).toMatchObject({ progress: 40, left: 60 });
    } finally {
      unmount();
      clock.mockRestore();
    }
  });

  it('closes the session when the editor is left during the propagation', async () => {
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs2',
      num_frames: 6,
      frame_size: [1024, 576],
    });
    // Like the real poll loop: cancels the job and stops when aborted.
    vi.mocked(propagateVideo).mockImplementation(
      (_s, _o, _d, _p, signal) =>
        new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(new PropagationAborted())),
        ),
    );
    const { result, unmount } = renderHook(() => useVideoPropagation());
    act(() => {
      void result.current.startFromPolygon(again, 0, 5);
    });
    await waitFor(() => expect(result.current.step).toBe('propagating'));
    unmount();
    await waitFor(() => expect(closeVideoSession).toHaveBeenCalledWith('vs2'));
    // Leaving is deliberate, so nothing is reported, and the track is unchanged.
    expect(toastText()).toBe('');
    expect(ids()).toEqual(['p4', 'p5', 'seed']);
  });

  it('reads the pairings again when the service used base SAM2 instead of the model asked for', async () => {
    useEditorUIStore.setState({ finetuneModelByLabel: { label: { id: 'm1', name: 'Mine' } } });
    vi.mocked(initVideoSession).mockResolvedValue({
      success: true,
      session_id: 'vs3',
      num_frames: 6,
      frame_size: [1024, 576],
      finetuned: false,
    });
    vi.mocked(propagateVideo).mockRejectedValue(new Error('stop here'));
    const { result } = renderHook(() => useVideoPropagation());
    await act(async () => {
      await result.current.startFromPolygon(again, 0, 5);
    });
    expect(refreshPairings).toHaveBeenCalled();
  });
});
