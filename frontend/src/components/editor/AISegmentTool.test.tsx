import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, fireEvent } from '@testing-library/react';
import AISegmentTool from './AISegmentTool';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  useViewportStore,
} from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import { sendAIPrompt } from '../../lib/aiPromptBridge';

// The overlay is drawn with Konva, which is mocked: these tests check which
// reply is used, not what is drawn.
vi.mock('react-konva', () => ({ Line: () => null, Circle: () => null }));

let reply: (value: unknown) => void = () => {};
let fail: (err: unknown) => void = () => {};
const segmentWithPoints = vi.fn(
  (..._args: unknown[]) =>
    new Promise((resolve, reject) => {
      reply = resolve;
      fail = reject;
    }),
);
const releaseSession = vi.fn(async () => {});
const preloadBaseModel = vi.fn();
vi.mock('../../api/ai', () => {
  class AIServiceError extends Error {
    status: number;
    busy: boolean;
    warming: boolean;
    serverCode: string | undefined;
    constructor(message?: string, status = 0, serverCode?: string) {
      super(message);
      this.status = status;
      this.serverCode = serverCode;
      this.busy = status === 503 && serverCode === 'ai_busy';
      this.warming = status === 503 && !this.busy;
    }
  }
  class AIModelUnavailable extends AIServiceError {}
  return {
    segmentWithPoints: (...args: unknown[]) => segmentWithPoints(...args),
    releaseSession: () => releaseSession(),
    ensureAIReady: () => Promise.resolve(),
    preloadBaseModel: (size: string) => preloadBaseModel(size),
    isMissingFinetuneModel: (err: unknown) =>
      err instanceof AIServiceError && err.status === 404 && err.serverCode === 'model_not_found',
    AIServiceError,
    AIModelUnavailable,
  };
});

const FPS = 30;

/**
 * A fake loaded video element. The test sets its playhead and reports the
 * picture it last painted (through requestVideoFrameCallback).
 */
function makeVideo() {
  const video = document.createElement('video');
  let seeking = false;
  let currentTime = 0.5 / FPS;
  Object.defineProperty(video, 'readyState', { value: 4, configurable: true });
  Object.defineProperty(video, 'seeking', { get: () => seeking, configurable: true });
  Object.defineProperty(video, 'currentTime', {
    get: () => currentTime,
    set: (t: number) => {
      currentTime = t;
    },
    configurable: true,
  });
  let pending: VideoFrameRequestCallback | null = null;
  video.requestVideoFrameCallback = vi.fn((cb: VideoFrameRequestCallback) => {
    pending = cb;
    return 1;
  });
  video.cancelVideoFrameCallback = vi.fn();
  return {
    video,
    /** The browser puts this frame's picture on screen. */
    present(frame: number) {
      const cb = pending;
      pending = null;
      cb?.(performance.now(), { mediaTime: frame / FPS } as VideoFrameCallbackMetadata);
    },
    /** Reports a painted frame as Firefox does, with the time the seek asked for. */
    presentAsAsked() {
      const cb = pending;
      pending = null;
      cb?.(performance.now(), { mediaTime: currentTime } as VideoFrameCallbackMetadata);
    },
    setSeeking(v: boolean) {
      seeking = v;
    },
  };
}

let vid: ReturnType<typeof makeVideo>;

/** The counter and the playhead move to `frame` (the picture follows later). */
function moveTo(frame: number) {
  vid.video.currentTime = (frame + 0.5) / FPS;
  act(() => usePlaybackStore.setState({ currentFrame: frame }));
}

const twoParts = {
  polygons: [
    [
      [0, 0],
      [10, 0],
      [10, 10],
    ],
    [
      [20, 20],
      [30, 20],
      [30, 30],
    ],
  ],
  device: 'cpu',
  compute_time_ms: 5,
  score: 0.9,
};

const addPrompt = (x: number, y: number) => sendAIPrompt(x, y, 1);

const pressW = () =>
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', bubbles: true }));

const toastText = () =>
  useToastStore
    .getState()
    .toasts.map((t) => t.message)
    .join(' ');

const renderTool = () =>
  render(
    <AISegmentTool invScale={1} getNextGroupAndInstance={() => ({ groupId: 4, instanceId: 1 })} />,
  );

beforeEach(() => {
  vi.useFakeTimers();
  segmentWithPoints.mockClear();
  releaseSession.mockClear();
  useToastStore.setState({ toasts: [] });
  useAuthStore.setState({ status: 'authenticated' });
  // jsdom cannot draw on a canvas, so stub the context and toDataURL.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: () => {},
  } as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,x');
  vid = makeVideo();
  usePlaybackStore.setState({
    videoElement: vid.video,
    currentFrame: 0,
    totalFrames: 10,
    fps: FPS,
    datasetId: 'ds',
  });
  useViewportStore.setState({ videoSize: { width: 1280, height: 720 } });
  useEditorUIStore.setState({
    activeTool: 'ai_tools',
    activeLabelId: 'l1',
    activeLabelName: 'Car',
    activeLabelColor: '#0f0',
    finetuneModelByLabel: {},
    baseSizeByLabel: {},
  });
  useAnnotationStore.setState({
    annotations: [],
    undoStack: [],
    redoStack: [],
    readOnly: false,
    drawingPoints: [],
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function clickAndWaitForRequest() {
  act(() => addPrompt(100, 100));
  await act(async () => {
    vi.advanceTimersByTime(60); // the debounce
  });
  expect(segmentWithPoints).toHaveBeenCalledOnce();
}

describe('AI Segment: which model', () => {
  it("sends the label's own size of plain SAM2, and loads it when the tool opens", async () => {
    useEditorUIStore.setState({ baseSizeByLabel: { l1: 'small' } });
    preloadBaseModel.mockClear();
    renderTool();
    expect(preloadBaseModel).toHaveBeenCalledWith('small');
    await clickAndWaitForRequest();
    expect(segmentWithPoints.mock.calls[0]!.slice(3)).toEqual([null, 'small']);
  });

  it('sends no size with a fine-tuned model, nor for a label without a size', async () => {
    useEditorUIStore.setState({
      finetuneModelByLabel: { l1: { id: 'm1', name: 'Car model' } },
      baseSizeByLabel: { l1: 'small' },
    });
    renderTool();
    await clickAndWaitForRequest();
    expect(segmentWithPoints.mock.calls[0]!.slice(3)).toEqual(['m1', null]);
  });
});

describe('AI Segment: which reply is shown and confirmed', () => {
  it('confirms the mask on its frame, all its parts as one undo step', async () => {
    renderTool();
    await clickAndWaitForRequest();
    await act(async () => reply(twoParts));
    act(() => {
      pressW();
    });
    const s = useAnnotationStore.getState();
    expect(s.annotations).toHaveLength(2);
    expect(s.annotations.every((a) => a.frameNumber === 0 && a.groupId === 4)).toBe(true);
    // One Ctrl+Z takes the whole object away, not one part of it.
    expect(s.undoStack).toHaveLength(1);
    useAnnotationStore.getState().undo();
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });

  it('W while segmenting waits for the mask and adds it', async () => {
    renderTool();
    await clickAndWaitForRequest();
    act(() => {
      pressW();
    });
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    expect(useEditorUIStore.getState().activeTool).toBe('ai_tools');
    expect(toastText()).toMatch(/Adding the mask as soon as it is ready/);
    await act(async () => reply(twoParts));
    const s = useAnnotationStore.getState();
    expect(s.annotations).toHaveLength(2);
    expect(s.annotations.every((a) => a.frameNumber === 0 && a.groupId === 4)).toBe(true);
    expect(s.undoStack).toHaveLength(1);
    expect(useEditorUIStore.getState().activeTool).toBe('select');
  });

  it('W right after the click, before the request is sent, waits too', async () => {
    renderTool();
    act(() => addPrompt(100, 100));
    act(() => {
      pressW();
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(segmentWithPoints).toHaveBeenCalledOnce();
    await act(async () => reply(twoParts));
    expect(useAnnotationStore.getState().annotations).toHaveLength(2);
    expect(useEditorUIStore.getState().activeTool).toBe('select');
  });

  it('W while segmenting adds nothing when the request fails, and the tool stays', async () => {
    const { AIServiceError } = await import('../../api/ai');
    renderTool();
    await clickAndWaitForRequest();
    act(() => {
      pressW();
    });
    await act(async () => fail(new AIServiceError('boom', 500)));
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    expect(useEditorUIStore.getState().activeTool).toBe('ai_tools');
    expect(toastText()).toMatch(/AI segmentation failed/);
  });

  // When the service's message already starts with "Segmentation failed:",
  // the toast shows that prefix only once.
  it('does not repeat the "Segmentation failed" prefix in the error toast', async () => {
    const { AIServiceError } = await import('../../api/ai');
    renderTool();
    await clickAndWaitForRequest();
    await act(async () =>
      fail(
        new AIServiceError(
          'Segmentation failed: The server is restarting or busy. Try again in a moment.',
          502,
        ),
      ),
    );
    expect(toastText()).toBe(
      'AI segmentation failed: The server is restarting or busy. Try again in a moment.',
    );
  });

  it('drops a reply that arrives after the frame changed: nothing to confirm on the new frame', async () => {
    renderTool();
    await clickAndWaitForRequest();
    moveTo(1);
    await act(async () => reply(twoParts));
    act(() => {
      pressW();
    });
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });

  it('drops a reply that arrives after the label changed (the label decides the model)', async () => {
    renderTool();
    await clickAndWaitForRequest();
    act(() => useEditorUIStore.setState({ activeLabelId: 'l2', activeLabelName: 'Person' }));
    await act(async () => reply(twoParts));
    act(() => {
      pressW();
    });
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });

  it('a paired model deleted meanwhile is dropped, and base SAM2 is used from then on', async () => {
    const { AIServiceError } = await import('../../api/ai');
    useEditorUIStore.setState({ finetuneModelByLabel: { l1: { id: 'm1', name: 'Mine' } } });
    renderTool();
    await clickAndWaitForRequest();
    await act(async () =>
      fail(new AIServiceError('Fine-tuned model not found', 404, 'model_not_found')),
    );
    expect(useEditorUIStore.getState().finetuneModelByLabel).toEqual({});
    expect(toastText()).toMatch(/no longer exists/);
  });

  it('says the AI is busy when all its slots are taken, not that it is starting up', async () => {
    const { AIServiceError } = await import('../../api/ai');
    renderTool();
    await clickAndWaitForRequest();
    await act(async () =>
      fail(
        new AIServiceError(
          'Segmentation failed: AI service is at memory capacity. Please retry shortly.',
          503,
          'ai_busy',
        ),
      ),
    );
    expect(toastText()).toBe(
      'The AI is busy right now (all its slots are in use). Try again in a minute.',
    );
  });
});

describe('AI Segment: a click is for the picture on screen', () => {
  // The canvas asks for the point on mouse down; it is added at the release
  // only if the mouse stayed in place, so a drag adds no point.
  it('adds no point for a drag, and says AI Segment takes clicks', async () => {
    renderTool();
    const press = (x: number, y: number) => {
      fireEvent.mouseDown(document.body, { clientX: x, clientY: y });
      addPrompt(x, y);
    };
    act(() => press(100, 100));
    act(() => {
      fireEvent.mouseUp(document.body, { clientX: 160, clientY: 140 });
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(segmentWithPoints).not.toHaveBeenCalled();
    expect(toastText()).toMatch(/AI Segment takes clicks, not drags\./);
    // A click that moves a few pixels is still a click.
    act(() => press(100, 100));
    act(() => {
      fireEvent.mouseUp(document.body, { clientX: 102, clientY: 101 });
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(segmentWithPoints).toHaveBeenCalledOnce();
    expect(segmentWithPoints.mock.calls[0]![1]).toEqual([{ x: 100, y: 100, label: 1 }]);
  });

  it('refuses a click while the picture is still the previous frame, and does not keep it', async () => {
    renderTool();
    vid.present(0);
    // The counter and the playhead are on frame 1; the screen still shows 0.
    moveTo(1);
    act(() => addPrompt(100, 100));
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(segmentWithPoints).not.toHaveBeenCalled();
    expect(toastText()).toMatch(/Loading frame 1… AI Segment works once it shows\./);
    // Frame 1 painted: nothing was queued, and the next click works.
    vid.present(1);
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(segmentWithPoints).not.toHaveBeenCalled();
    await clickAndWaitForRequest();
  });

  // Firefox reports the time the seek asked for (the middle of the frame).
  // That time must count as the frame on screen, not round to the next frame.
  it('takes a click on the frame shown when the browser reports the time asked for', async () => {
    renderTool();
    vid.present(0);
    moveTo(100);
    vid.presentAsAsked();
    await clickAndWaitForRequest();
    expect(toastText()).not.toMatch(/Loading frame/);
  });

  it('refuses a click while the video is still seeking', async () => {
    renderTool();
    vid.present(0);
    moveTo(1);
    vid.setSeeking(true);
    vid.present(1);
    act(() => addPrompt(100, 100));
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(segmentWithPoints).not.toHaveBeenCalled();
  });

  it('takes the point back when the picture changed between the click and the capture', async () => {
    renderTool();
    vid.present(0);
    act(() => addPrompt(100, 100));
    // Something moves the video before the picture is taken.
    vid.setSeeking(true);
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(segmentWithPoints).not.toHaveBeenCalled();
    // Settled again: a click sends one point, not the one taken back as well.
    vid.setSeeking(false);
    await clickAndWaitForRequest();
    expect(segmentWithPoints.mock.calls[0]![1]).toHaveLength(1);
  });

  it('trusts the video once a browser that reports no picture after a seek has settled', async () => {
    renderTool();
    vid.present(0);
    act(() => {
      vi.advanceTimersByTime(20);
    });
    moveTo(1);
    vid.video.dispatchEvent(new Event('seeked'));
    // No picture reported for frame 1: refused at first...
    act(() => addPrompt(100, 100));
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(segmentWithPoints).not.toHaveBeenCalled();
    // ...but not forever: after a second, the element's own state decides.
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });
    await clickAndWaitForRequest();
  });
});

// The top bar shows this tool's state: its result, or that it is computing.
describe('AI Segment: what a change of frame, label or tool clears', () => {
  const status = () => useEditorUIStore.getState().myAiSegment;

  it('clears the mask when the frame changes', async () => {
    renderTool();
    await clickAndWaitForRequest();
    await act(async () => reply(twoParts));
    expect(status()).toMatchObject({ state: 'done', points: 1 });
    moveTo(1);
    expect(status()).toBeNull();
  });

  it('stops showing a request in progress when the label changes', async () => {
    renderTool();
    await clickAndWaitForRequest();
    expect(status()).toMatchObject({ state: 'computing' });
    act(() => useEditorUIStore.setState({ activeLabelId: 'l2', activeLabelName: 'Person' }));
    expect(status()).toBeNull();
  });

  it('starts empty after frames moved under another tool, and clears on the next frame', async () => {
    renderTool();
    act(() => useEditorUIStore.getState().setActiveTool('select'));
    moveTo(3);
    act(() => useEditorUIStore.getState().setActiveTool('ai_tools'));
    expect(status()).toBeNull();
    await clickAndWaitForRequest();
    await act(async () => reply(twoParts));
    expect(status()).toMatchObject({ state: 'done', points: 1 });
    moveTo(4);
    expect(status()).toBeNull();
  });
});

describe('AI Segment: its session is released on every way out', () => {
  it('on a change of tool', async () => {
    renderTool();
    await clickAndWaitForRequest();
    act(() => useEditorUIStore.getState().setActiveTool('polygon'));
    expect(releaseSession).toHaveBeenCalledOnce();
  });

  it('when the editor is left', async () => {
    const { unmount } = renderTool();
    await clickAndWaitForRequest();
    unmount();
    expect(releaseSession).toHaveBeenCalledOnce();
  });

  it('when another video is opened', async () => {
    renderTool();
    await clickAndWaitForRequest();
    act(() => usePlaybackStore.setState({ datasetId: 'ds2' }));
    expect(releaseSession).toHaveBeenCalledOnce();
  });

  it('once on W, which also goes back to Select', async () => {
    renderTool();
    await clickAndWaitForRequest();
    await act(async () => reply(twoParts));
    act(() => {
      pressW();
    });
    expect(useEditorUIStore.getState().activeTool).toBe('select');
    expect(releaseSession).toHaveBeenCalledOnce();
  });
});
