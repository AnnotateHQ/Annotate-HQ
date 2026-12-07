import { describe, it, expect, beforeEach, vi } from 'vitest';
import { nearestKept, stretchAt, usePlaybackStore } from './playbackStore';
import { useAnnotationStore } from './annotationStore';
import { useEditorUIStore } from './editorUIStore';
import { useToastStore } from '../toastStore';

const reset = () =>
  usePlaybackStore.setState({
    currentFrame: 0,
    totalFrames: 0,
    rangeStart: 0,
    rangeEnd: null,
    keyframes: null,
    keptOnly: false,
    clips: null,
    capturing: false,
    isPlaying: false,
    fps: 30,
  });

describe('playbackStore on a sample of clips', () => {
  const clips: [number, number][] = [
    [100, 199],
    [400, 449],
  ];
  beforeEach(() => {
    reset();
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setClips(clips);
    s.setFrameRange(100, 449);
  });
  const frame = () => usePlaybackStore.getState().currentFrame;

  it('opens on the first clip', () => {
    expect(frame()).toBe(100);
  });

  it('steps from the end of a clip to the start of the next, and back', () => {
    const s = usePlaybackStore.getState();
    s.setCurrentFrame(199);
    s.stepFrame(1);
    expect(frame()).toBe(400);
    s.stepFrame(-1);
    expect(frame()).toBe(199);
    s.stepSampled(1);
    expect(frame()).toBe(400);
  });

  it('stops at the ends of the sample', () => {
    const s = usePlaybackStore.getState();
    s.stepFrame(-5);
    expect(frame()).toBe(100);
    s.setCurrentFrame(449);
    s.stepFrame(5);
    expect(frame()).toBe(449);
  });

  it('never rests between two clips, whatever frame is asked for', () => {
    const s = usePlaybackStore.getState();
    s.setCurrentFrame(150);
    s.goToFrame(300);
    expect(frame()).toBe(400);
    s.goToFrame(300);
    expect(frame()).toBe(199);
  });

  it('leaves the playhead alone when the same clips come again', () => {
    const s = usePlaybackStore.getState();
    s.setCurrentFrame(420);
    s.setClips([
      [100, 199],
      [400, 449],
    ]);
    expect(frame()).toBe(420);
  });

  it('plays again from the first clip once at the end of the last', () => {
    const s = usePlaybackStore.getState();
    s.setCurrentFrame(449);
    s.togglePlayback();
    expect(frame()).toBe(100);
    expect(usePlaybackStore.getState().isPlaying).toBe(true);
  });

  it('plays from the next clip when started on the last frame of one', () => {
    const s = usePlaybackStore.getState();
    s.setCurrentFrame(199);
    s.togglePlayback();
    expect(frame()).toBe(400);
    expect(usePlaybackStore.getState().isPlaying).toBe(true);
  });

  it('at a high frame rate, plays from the next clip with little left of this one', () => {
    usePlaybackStore.setState({ fps: 60 });
    const s = usePlaybackStore.getState();
    s.setCurrentFrame(197);
    s.togglePlayback();
    expect(frame()).toBe(400);
  });

  it('keeps a propagation to the clip it starts in', () => {
    expect(stretchAt(usePlaybackStore.getState(), 420)).toEqual([400, 449]);
    usePlaybackStore.getState().setClips(null);
    expect(stretchAt(usePlaybackStore.getState(), 420)).toEqual([100, 449]);
  });
});

describe('playbackStore frame clamping', () => {
  beforeEach(reset);

  it('clamps currentFrame to [0, totalFrames-1]', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(100);
    s.setCurrentFrame(500);
    expect(usePlaybackStore.getState().currentFrame).toBe(99);
    s.setCurrentFrame(-5);
    expect(usePlaybackStore.getState().currentFrame).toBe(0);
  });

  it('allows any non-negative frame before totalFrames is known', () => {
    usePlaybackStore.getState().setCurrentFrame(42);
    expect(usePlaybackStore.getState().currentFrame).toBe(42);
  });

  it('re-clamps the current frame when totalFrames shrinks', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(100);
    s.setCurrentFrame(99);
    s.setTotalFrames(50);
    expect(usePlaybackStore.getState().currentFrame).toBe(49);
  });
});

describe('playbackStore frame-range window (short samples)', () => {
  beforeEach(reset);

  it('confines navigation to [rangeStart, rangeEnd]', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setFrameRange(500, 700);
    s.setCurrentFrame(900); // past the window
    expect(usePlaybackStore.getState().currentFrame).toBe(700);
    s.setCurrentFrame(100); // before the window
    expect(usePlaybackStore.getState().currentFrame).toBe(500);
    s.setCurrentFrame(600); // inside
    expect(usePlaybackStore.getState().currentFrame).toBe(600);
  });

  it('pulls the current frame to the window start when below it', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setCurrentFrame(0);
    s.setFrameRange(500, 700);
    expect(usePlaybackStore.getState().currentFrame).toBe(500);
  });

  it('caps rangeEnd at the real video end and keeps order', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(600); // video shorter than requested window end
    s.setFrameRange(500, 5000);
    s.setCurrentFrame(9999);
    expect(usePlaybackStore.getState().currentFrame).toBe(599);
  });

  // At the last frame of a sample that ends with the video, Space must play
  // from the sample's first frame, not from the video's frame 0.
  it('plays from the window start when started at its last frame', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(540);
    s.setFrameRange(300, 539);
    s.setCurrentFrame(539);
    s.togglePlayback();
    expect(usePlaybackStore.getState()).toMatchObject({ isPlaying: true, currentFrame: 300 });
    s.togglePlayback();
    expect(usePlaybackStore.getState()).toMatchObject({ isPlaying: false, currentFrame: 300 });
    s.setCurrentFrame(400);
    s.togglePlayback();
    expect(usePlaybackStore.getState()).toMatchObject({ isPlaying: true, currentFrame: 400 });
  });

  // At 59.94 fps the player can show two frames per screen refresh, so Space
  // on either of the two frames before the last of a sample ending on 959
  // could show frame 960.
  it.each([
    [59.94, 957],
    [59.94, 958],
    [60, 957],
    [60, 958],
  ])('at %f fps, goes to the last frame instead of playing from %i', (fps, frame) => {
    const s = usePlaybackStore.getState();
    s.setFps(fps);
    s.setTotalFrames(2000);
    s.setFrameRange(700, 959);
    s.setCurrentFrame(frame);
    s.togglePlayback();
    expect(usePlaybackStore.getState()).toMatchObject({ isPlaying: false, currentFrame: 959 });
    // From the last frame, playing starts over from the first.
    s.togglePlayback();
    expect(usePlaybackStore.getState()).toMatchObject({ isPlaying: true, currentFrame: 700 });
  });

  it('plays from before the last three frames at a high rate', () => {
    const s = usePlaybackStore.getState();
    s.setFps(60);
    s.setTotalFrames(2000);
    s.setFrameRange(700, 959);
    s.setCurrentFrame(956);
    s.togglePlayback();
    expect(usePlaybackStore.getState()).toMatchObject({ isPlaying: true, currentFrame: 956 });
  });

  it.each([957, 958])('plays from %i at an ordinary rate', (frame) => {
    const s = usePlaybackStore.getState();
    s.setFps(29.97);
    s.setTotalFrames(2000);
    s.setFrameRange(700, 959);
    s.setCurrentFrame(frame);
    s.togglePlayback();
    expect(usePlaybackStore.getState()).toMatchObject({ isPlaying: true, currentFrame: frame });
  });

  it('a null rangeEnd means the whole video', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setFrameRange(0, null);
    s.setCurrentFrame(999);
    expect(usePlaybackStore.getState().currentFrame).toBe(999);
  });
});

describe('playbackStore keyframe stepping (sampled samples)', () => {
  beforeEach(reset);
  const cur = () => usePlaybackStore.getState().currentFrame;

  it('setKeyframes sorts the set and opens on the first frame', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setKeyframes([200, 10, 90, 400]);
    expect(usePlaybackStore.getState().keyframes).toEqual([10, 90, 200, 400]);
    expect(cur()).toBe(10);
  });

  it('stepSampled walks the keyframe set forward and backward', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setKeyframes([10, 90, 200, 400]); // currentFrame -> 10
    s.stepSampled(1);
    expect(cur()).toBe(90);
    s.stepSampled(1);
    expect(cur()).toBe(200);
    s.stepSampled(-1);
    expect(cur()).toBe(90);
  });

  it('clamps at the ends of the keyframe set', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setKeyframes([10, 90, 200]);
    s.stepSampled(-1); // already on first
    expect(cur()).toBe(10);
    s.setCurrentFrame(200);
    s.stepSampled(1); // already on last
    expect(cur()).toBe(200);
  });

  it('steps to the neighbouring keyframe from a between-frame position', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setKeyframes([10, 90, 200, 400]);
    s.setCurrentFrame(150); // between 90 and 200
    s.stepSampled(1);
    expect(cur()).toBe(200); // next ahead
    s.setCurrentFrame(150);
    s.stepSampled(-1);
    expect(cur()).toBe(90); // one behind
  });

  // From frame 85, after the last keyframe (80), D stays instead of going
  // back to 80.
  it('stays when no keyframe is left in the direction asked', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(90);
    s.setKeyframes([0, 10, 20, 80]);
    s.setCurrentFrame(85); // after the last sampled frame
    s.stepSampled(1);
    expect(cur()).toBe(85);
    s.stepSampled(-1);
    expect(cur()).toBe(80);
    s.setKeyframes([10, 20, 80]);
    s.setCurrentFrame(5); // before the first one
    s.stepSampled(-1);
    expect(cur()).toBe(5);
    s.stepSampled(1);
    expect(cur()).toBe(10);
  });

  it('a multi-step jump moves that many keyframes', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setKeyframes([10, 90, 200, 400, 600]); // -> 10
    s.stepSampled(3);
    expect(cur()).toBe(400);
    s.stepSampled(-2);
    expect(cur()).toBe(90);
  });

  it('without a keyframe set, stepSampled moves consecutive frames', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setKeyframes(null);
    s.setCurrentFrame(50);
    s.stepSampled(1);
    expect(cur()).toBe(51);
    s.stepSampled(-10);
    expect(cur()).toBe(41);
  });

  // Q and E step one frame at a time even on a keyframe-sampled sample: the
  // sampled frames limit what must be annotated, not what may be looked at.
  it('stepFrame moves consecutive frames even with a keyframe set active', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setKeyframes([10, 90, 200]); // currentFrame -> 10
    s.stepFrame(1);
    expect(cur()).toBe(11);
    s.stepFrame(-1);
    expect(cur()).toBe(10);
    s.stepFrame(10);
    expect(cur()).toBe(20); // not 90: stepFrame ignores the keyframe set
  });

  it('stepFrame still clamps to the navigable window on a sampled sample', () => {
    const s = usePlaybackStore.getState();
    s.setTotalFrames(1000);
    s.setFrameRange(10, 30);
    s.setKeyframes([10, 20, 30]); // currentFrame -> 10
    s.stepFrame(-5);
    expect(cur()).toBe(10); // range start, not 5
    s.setCurrentFrame(30);
    s.stepFrame(5);
    expect(cur()).toBe(30); // range end, not 35
  });
});

describe('playbackStore while a propagation captures frames', () => {
  beforeEach(reset);

  it('keeps the frame and playback still, and lets go after', () => {
    const s = () => usePlaybackStore.getState();
    s().setTotalFrames(100);
    s().setCurrentFrame(10);
    s().setCapturing(true);
    s().setCurrentFrame(20);
    s().stepFrame(1);
    s().stepSampled(-1);
    s().togglePlayback();
    s().setIsPlaying(true);
    expect(s().currentFrame).toBe(10);
    expect(s().isPlaying).toBe(false);
    s().setCapturing(false);
    s().stepFrame(1);
    expect(s().currentFrame).toBe(11);
  });

  it('stops playback when a capture starts', () => {
    const s = () => usePlaybackStore.getState();
    s().setIsPlaying(true);
    s().setCapturing(true);
    expect(s().isPlaying).toBe(false);
  });
});

// A shape's points and its frame belong to one picture, so the frame must not
// change while a shape is drawn or dragged.
describe('playbackStore while a shape is being drawn', () => {
  beforeEach(() => {
    reset();
    usePlaybackStore.setState({ totalFrames: 100, currentFrame: 10 });
    useToastStore.setState({ toasts: [] });
    useEditorUIStore.setState({ isSelectingIssueRegion: false });
    useAnnotationStore.setState({ drawingPoints: [[1, 1]], editingShape: null });
  });

  it('refuses frame moves and playback by the person, with a single notice', () => {
    const s = usePlaybackStore.getState();
    s.stepFrame(1);
    s.stepFrame(10);
    s.stepSampled(1);
    s.goToFrame(50);
    s.togglePlayback();
    expect(usePlaybackStore.getState()).toMatchObject({ currentFrame: 10, isPlaying: false });
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      'Finish the shape first, or press Esc to drop it.',
    ]);
  });

  it('refuses it during an issue region drag too', () => {
    useAnnotationStore.setState({ drawingPoints: [] });
    useEditorUIStore.setState({ isSelectingIssueRegion: true });
    usePlaybackStore.getState().stepFrame(1);
    expect(usePlaybackStore.getState().currentFrame).toBe(10);
  });

  // A step during a vertex drag would reshape the shape over the next frame's
  // picture.
  it('refuses it while a shape is reshaped or moved, and says to let go', () => {
    // Move the clock past the three seconds between two notices.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    try {
      useAnnotationStore.setState({
        drawingPoints: [],
        editingShape: { id: 'a1', type: 'vertex', vertexIndex: 2 },
      });
      const s = usePlaybackStore.getState();
      s.stepFrame(1);
      s.goToFrame(50);
      s.togglePlayback();
      expect(usePlaybackStore.getState()).toMatchObject({ currentFrame: 10, isPlaying: false });
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
        'Let go of the shape first, then move to another frame.',
      ]);
      for (const type of ['resize', 'move'] as const) {
        useAnnotationStore.setState({ editingShape: { id: 'a1', type } });
        usePlaybackStore.getState().stepFrame(-1);
        expect(usePlaybackStore.getState().currentFrame).toBe(10);
      }
      useAnnotationStore.setState({ editingShape: null });
      usePlaybackStore.getState().stepFrame(1);
      expect(usePlaybackStore.getState().currentFrame).toBe(11);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('still lets the player and the page set the frame', () => {
    usePlaybackStore.getState().setCurrentFrame(12);
    expect(usePlaybackStore.getState().currentFrame).toBe(12);
  });

  it('moves again once the shape is finished or dropped', () => {
    useAnnotationStore.setState({ drawingPoints: [] });
    usePlaybackStore.getState().stepFrame(1);
    usePlaybackStore.getState().goToFrame(40);
    expect(usePlaybackStore.getState().currentFrame).toBe(40);
  });
});

// On a sample at a reduced frame rate (for example 1 fps with no frames in
// between), only its keyframes can be reached.
describe('playbackStore on a sample at a reduced frame rate', () => {
  beforeEach(() => {
    reset();
    const s = usePlaybackStore.getState();
    s.setTotalFrames(100);
    s.setKeyframes([0, 30, 60, 90]);
    s.setKeptOnly(true);
  });
  const frame = () => usePlaybackStore.getState().currentFrame;

  it('steps from kept frame to kept frame, one step or several', () => {
    const s = usePlaybackStore.getState();
    s.stepFrame(1);
    expect(frame()).toBe(30);
    usePlaybackStore.getState().stepFrame(2);
    expect(frame()).toBe(90);
    usePlaybackStore.getState().stepFrame(5);
    expect(frame()).toBe(90);
    usePlaybackStore.getState().stepFrame(-1);
    expect(frame()).toBe(60);
  });

  it('lands on the nearest kept frame, whatever frame is asked for', () => {
    usePlaybackStore.getState().setCurrentFrame(44);
    expect(frame()).toBe(30);
    usePlaybackStore.getState().setCurrentFrame(46);
    expect(frame()).toBe(60);
    usePlaybackStore.getState().setCurrentFrame(99);
    expect(frame()).toBe(90);
    expect(nearestKept([0, 30], 15)).toBe(0);
  });

  it('plays again from the first kept frame once at the last', () => {
    usePlaybackStore.getState().setCurrentFrame(90);
    usePlaybackStore.getState().togglePlayback();
    expect(usePlaybackStore.getState().isPlaying).toBe(true);
    expect(frame()).toBe(0);
  });

  it('goes back to every frame for another sample', () => {
    usePlaybackStore.getState().setKeptOnly(false);
    usePlaybackStore.getState().setCurrentFrame(44);
    expect(frame()).toBe(44);
  });
});
