import { create } from 'zustand';
import type Hls from 'hls.js';
import { useAnnotationStore } from './annotationStore';
import { useEditorUIStore } from './editorUIStore';
import { useToastStore } from '../toastStore';
import {
  clipHolding,
  snapToClip,
  stepInClips,
  type Clip,
  type ClipSource,
} from '@/lib/sampleClips';
import { isScanOpen } from './scanStore';
import { localStore } from '@/lib/safeStorage';

/** Where the person's sound settings are kept in the browser. */
const SOUND_MUTED_NAME = 'editor.soundMuted';
const SOUND_VOLUME_NAME = 'editor.soundVolume';

function savedVolume(): number {
  const v = Number(localStore.get(SOUND_VOLUME_NAME) ?? '1');
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
}

interface PlaybackState {
  datasetId: string | null;
  setDatasetId: (id: string | null) => void;
  currentFrame: number;
  /** Set the frame, for the player and the page (a seek, a restore). */
  setCurrentFrame: (frame: number) => void;
  /** Go to a frame the user asked for (a typed frame, a click on the timeline
   *  or in a list). Refused while a shape is being drawn or frames are being
   *  captured. */
  goToFrame: (frame: number) => void;
  totalFrames: number;
  setTotalFrames: (count: number) => void;
  /**
   * The frame window a frame-range sample can reach. `rangeStart` is the first
   * reachable frame and `rangeEnd` the last (null means up to totalFrames - 1,
   * the whole video). All navigation is clamped to [rangeStart, effectiveEnd],
   * so the user cannot scrub, play or start a propagation outside the range.
   */
  rangeStart: number;
  rangeEnd: number | null;
  setFrameRange: (start: number, end: number | null) => void;
  /**
   * The sorted frame set of a keyframe-sampled sample. When set, stepSampled
   * walks this set instead of consecutive frames, so the annotator can move
   * between the sampled frames; stepFrame still moves one frame at a time
   * (except when keptOnly is set). null means every frame (a normal sample).
   */
  keyframes: number[] | null;
  setKeyframes: (frames: number[] | null) => void;
  /**
   * True for a sample at a reduced frame rate, whose keyframes are its only
   * frames (for example 1 fps with no frames in between). Every move lands on
   * one of them, a step goes to the next one, and playback shows them one
   * after the other at the reduced rate.
   */
  keptOnly: boolean;
  setKeptOnly: (on: boolean) => void;
  /**
   * For a sample made of clips, the clips in order. Only their frames can be
   * reached, and navigation goes from the end of one clip to the start of the
   * next. null for other samples. `rangeStart` and `rangeEnd` are then the
   * first and last frames of the clips.
   */
  clips: Clip[] | null;
  setClips: (clips: Clip[] | null) => void;
  /** For the whole video of clips joined from other videos: where each clip
   *  comes from (its video, and its frames there), in the order of `clips`.
   *  null otherwise. */
  clipSources: ClipSource[] | null;
  setClipSources: (sources: ClipSource[] | null) => void;
  /** Advance by `steps` consecutive frames (negative = backward), whether or
   *  not a keyframe set is active, because an annotator on a sampled frame
   *  still needs to see what happens just before and after it. The exception
   *  is a reduced-frame-rate sample (keptOnly), where only the keyframes exist
   *  and a step goes to the next one. Always lands in range. */
  stepFrame: (steps: number) => void;
  /** Advance by `steps` SAMPLED frames when a keyframe set is active
   *  (30 -> 45 -> 60), or by consecutive frames when there is none. Always
   *  lands in-range. This is the "move between the frames that make up this
   *  sample" step. */
  stepSampled: (steps: number) => void;
  fps: number;
  setFps: (fps: number) => void;
  isPlaying: boolean;
  setIsPlaying: (playing: boolean) => void;
  togglePlayback: () => void;
  /** Stop playback at once when the user asks for a frame while the video
   *  plays (a typed frame, Home, End, a step, a click on the timeline), so the
   *  move that follows lands on the frame asked for and the video stays there
   *  (VideoPlayer). */
  pauseForJump: () => void;
  playbackSpeed: number;
  setPlaybackSpeed: (speed: number) => void;
  /** Whether the video's sound plays beside the pictures (VideoPlayer): it has
   *  some, the sound file has arrived, and playback is not frame by frame. */
  soundAvailable: boolean;
  setSoundAvailable: (v: boolean) => void;
  /** Why the video has no sound (lib/soundNote), or null. */
  noSound: string | null;
  setNoSound: (v: string | null) => void;
  /** The person's sound settings, kept in the browser for every video. */
  soundMuted: boolean;
  setSoundMuted: (v: boolean) => void;
  /** 0 to 1. */
  soundVolume: number;
  setSoundVolume: (v: number) => void;
  videoElement: HTMLVideoElement | null;
  setVideoElement: (el: HTMLVideoElement | null) => void;
  /** The editor's hls.js instance (null with native HLS). Lets frame-capture
   *  code switch the stream to the 720p quality level used for annotation
   *  while it seeks and grabs frames, instead of loading the larger level
   *  meant only for viewing. */
  hlsInstance: Hls | null;
  setHlsInstance: (hls: Hls | null) => void;
  /** True while the video element is seeking to a new frame. */
  isSeeking: boolean;
  setIsSeeking: (v: boolean) => void;
  /** True when, after a seek, the video element was found showing a different
   *  frame from the one in the frame counter and is being corrected
   *  (lib/frameConfirm). Drawing is blocked meanwhile. */
  frameUnconfirmed: boolean;
  setFrameUnconfirmed: (v: boolean) => void;
  /** True when the corrections did not bring up the right frame. Drawing stays
   *  blocked, the user is told, and the correction is tried again shortly or
   *  when the user moves to another frame. */
  frameStuck: boolean;
  setFrameStuck: (v: boolean) => void;
  /** Whether the player has shown a picture of the requested frame since its
   *  stream was loaded. Until then, a page that was waiting for its video
   *  keeps drawing locked, so no shape can be saved without a picture under it
   *  (for example right after video processing ends). */
  pictureShown: boolean;
  setPictureShown: (v: boolean) => void;
  /** True when this browser cannot play the stream at all (no MediaSource for
   *  hls.js and no native HLS). No picture will ever appear, and reloading
   *  does not help. */
  cannotPlay: boolean;
  setCannotPlay: (v: boolean) => void;
  /** True when the stream stopped with an error the player cannot recover
   *  from. The user is told to reload the page. */
  streamFailed: boolean;
  setStreamFailed: (v: boolean) => void;
  /**
   * True while a propagation captures frames by seeking the video element.
   * The frame and play controls do nothing meanwhile (and show a notice),
   * because moving the video between a seek and its capture would send one
   * frame's picture as another frame's.
   */
  capturing: boolean;
  setCapturing: (v: boolean) => void;
  /** Clear the previously opened sample's frame window, sampled frames and
   *  clips, and go to frame 0 with playback stopped. Done through the setters,
   *  so the frame is clamped after each change. */
  resetForSample: () => void;
}

let capturingNoticeAt = 0;

/** Tell the user why the video does not move, at most once every three
 *  seconds, so a key kept pressed does not add a toast per repeat. */
function noticeCapturing(): void {
  const now = Date.now();
  if (now - capturingNoticeAt < 3000) return;
  capturingNoticeAt = now;
  useToastStore
    .getState()
    .add(
      'warning',
      isScanOpen()
        ? 'Capturing slices. You can move through the scan again in a moment.'
        : 'Capturing frames. The video moves again in a moment.',
    );
}

let drawingNoticeAt = 0;

/**
 * Whether a frame move must be refused because a shape is being drawn or
 * reshaped: a drag in progress, a polygon or line with points, an issue
 * region being dragged, or a vertex, corner or whole shape being dragged. All
 * points of a shape and its frame belong to one picture. A step during a box
 * drag would save the box on the next frame although it was drawn over this
 * frame's picture, and a step during a vertex drag would reshape the shape
 * over the next frame's picture. The notice is shown at most once every three
 * seconds, so a key kept pressed does not add a toast per repeat.
 */
function refusedWhileDrawing(): boolean {
  const annotations = useAnnotationStore.getState();
  const reshaping = annotations.editingShape != null;
  const drawing =
    annotations.drawingPoints.length > 0 || useEditorUIStore.getState().isSelectingIssueRegion;
  if (!drawing && !reshaping) return false;
  const now = Date.now();
  if (now - drawingNoticeAt > 3000) {
    drawingNoticeAt = now;
    useToastStore
      .getState()
      .add(
        'warning',
        drawing
          ? 'Finish the shape first, or press Esc to drop it.'
          : `Let go of the shape first, then move to another ${isScanOpen() ? 'slice' : 'frame'}.`,
      );
  }
  return true;
}

/** Last navigable frame given the window and the loaded frame count. */
export function effectiveEnd(s: { totalFrames: number; rangeEnd: number | null }): number {
  const videoEnd = s.totalFrames > 0 ? s.totalFrames - 1 : Infinity;
  return s.rangeEnd != null ? Math.min(s.rangeEnd, videoEnd) : videoEnd;
}

/** The continuous stretch of frames around a frame: its clip, or else the
 *  whole window. */
export function stretchAt(
  s: { totalFrames: number; rangeStart: number; rangeEnd: number | null; clips: Clip[] | null },
  frame: number,
): [number, number] {
  return (s.clips && clipHolding(s.clips, frame)) ?? [s.rangeStart, effectiveEnd(s)];
}

/** The keyframe nearest to a frame; on a tie, the earlier one. */
export function nearestKept(frames: number[], frame: number): number {
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid]! < frame) lo = mid + 1;
    else hi = mid;
  }
  const after = frames[lo]!;
  const before = lo > 0 ? frames[lo - 1]! : after;
  return frame - before <= after - frame ? before : after;
}

/** Clamp a frame into [rangeStart, effectiveEnd], never below 0. Then, on a
 *  reduced-frame-rate sample, move it to the nearest keyframe, or on a sample
 *  made of clips, into a clip. */
function clampFrame(
  frame: number,
  s: {
    totalFrames: number;
    rangeStart: number;
    rangeEnd: number | null;
    clips: Clip[] | null;
    currentFrame: number;
    keyframes?: number[] | null;
    keptOnly?: boolean;
  },
): number {
  const lo = Math.max(0, s.rangeStart);
  const hi = effectiveEnd(s);
  let f = Math.max(lo, frame);
  if (Number.isFinite(hi)) f = Math.min(f, hi);
  if (s.keptOnly && s.keyframes?.length) return nearestKept(s.keyframes, f);
  return s.clips ? snapToClip(s.clips, f, s.currentFrame) : f;
}

/** The keyframe `steps` keyframes forward (or back) from the current frame,
 *  counted from its own place in the set if it is a keyframe, otherwise from
 *  the gap it is in (a step forward lands on the next keyframe, a step back
 *  on the previous one). */
function walkKept(
  s: Parameters<typeof clampFrame>[1] & { keyframes: number[] | null },
  steps: number,
): number {
  const kf = s.keyframes!;
  const exact = kf.indexOf(s.currentFrame);
  let idx: number;
  if (exact !== -1) {
    idx = exact + steps;
  } else {
    const nextHigher = kf.findIndex((f) => f > s.currentFrame);
    const base = nextHigher === -1 ? kf.length : nextHigher;
    idx = steps > 0 ? base + steps - 1 : base + steps;
  }
  idx = Math.max(0, Math.min(kf.length - 1, idx));
  // With no keyframe left in that direction (D after the last one, A before
  // the first), stay on the current frame. Clamping into the set would move
  // the other way, for example D back to the last keyframe behind.
  const to = kf[idx]!;
  if ((steps > 0 && to < s.currentFrame) || (steps < 0 && to > s.currentFrame)) {
    return s.currentFrame;
  }
  return clampFrame(to, s);
}

export const usePlaybackStore = create<PlaybackState>((set, get) => ({
  datasetId: null,
  setDatasetId: (id) => set({ datasetId: id }),
  currentFrame: 0,
  // Clamp to the valid window so a stale last_frame (e.g. video re-trimmed),
  // an out-of-bounds seek, or a click outside a frame-range sample's range can
  // never leave navigation past the end or before the start.
  setCurrentFrame: (frame) =>
    set((s) => {
      if (s.capturing) {
        if (clampFrame(frame, s) !== s.currentFrame) noticeCapturing();
        return {};
      }
      return { currentFrame: clampFrame(frame, s) };
    }),
  goToFrame: (frame) =>
    set((s) => {
      if (clampFrame(frame, s) === s.currentFrame) return {};
      if (s.capturing) {
        noticeCapturing();
        return {};
      }
      if (refusedWhileDrawing()) return {};
      return { currentFrame: clampFrame(frame, s) };
    }),
  totalFrames: 0,
  // Re-clamp the current frame when the frame count arrives (the restored
  // last_frame may have been set before the dataset metadata loaded).
  setTotalFrames: (count) =>
    set((s) => ({
      totalFrames: count,
      currentFrame: clampFrame(s.currentFrame, { ...s, totalFrames: count }),
    })),
  rangeStart: 0,
  rangeEnd: null,
  // Set the navigable window and pull the current frame inside it (default to
  // the window start when the current frame is below it).
  setFrameRange: (start, end) =>
    set((s) => {
      const rangeStart = Math.max(0, start);
      const rangeEnd = end == null ? null : Math.max(rangeStart, end);
      const next = { ...s, rangeStart, rangeEnd };
      return { rangeStart, rangeEnd, currentFrame: clampFrame(s.currentFrame, next) };
    }),
  keyframes: null,
  setKeyframes: (frames) =>
    set((s) => {
      const kf = frames && frames.length ? [...frames].sort((a, b) => a - b) : null;
      // The same set again (the sample was refetched after a timer flush, a
      // status change or a return to the tab) leaves the playhead where it is.
      // Jumping back to the first sampled frame would put the next tag, or the
      // polygon being drawn, on that frame.
      const same =
        kf !== null &&
        s.keyframes !== null &&
        kf.length === s.keyframes.length &&
        kf.every((f, i) => f === s.keyframes![i]);
      if (same) return { keyframes: kf };
      // A new set: open on its first sampled frame.
      const first = kf?.[0];
      const currentFrame = first !== undefined ? clampFrame(first, s) : s.currentFrame;
      return { keyframes: kf, currentFrame };
    }),
  keptOnly: false,
  setKeptOnly: (on) =>
    set((s) => {
      if (on === s.keptOnly) return {};
      const next = { ...s, keptOnly: on };
      return { keptOnly: on, currentFrame: clampFrame(s.currentFrame, next) };
    }),
  clips: null,
  setClips: (given) =>
    set((s) => {
      const clips = given?.length ? given : null;
      // The same ones again (the sample was refetched) change nothing.
      if (JSON.stringify(clips) === JSON.stringify(s.clips)) return {};
      return { clips, currentFrame: clampFrame(s.currentFrame, { ...s, clips }) };
    }),
  clipSources: null,
  setClipSources: (clipSources) => set({ clipSources }),
  stepFrame: (steps) =>
    set((s) => {
      if (s.capturing) {
        noticeCapturing();
        return {};
      }
      if (refusedWhileDrawing()) return {};
      // On a reduced-frame-rate sample only the keyframes exist, so a step
      // goes to the next one.
      if (s.keptOnly && s.keyframes?.length) return { currentFrame: walkKept(s, steps) };
      const next = s.clips ? stepInClips(s.clips, s.currentFrame, steps) : s.currentFrame + steps;
      return { currentFrame: clampFrame(next, s) };
    }),
  stepSampled: (steps) =>
    set((s) => {
      if (s.capturing) {
        noticeCapturing();
        return {};
      }
      if (refusedWhileDrawing()) return {};
      const kf = s.keyframes;
      if (!kf || kf.length === 0) {
        const next = s.clips ? stepInClips(s.clips, s.currentFrame, steps) : s.currentFrame + steps;
        return { currentFrame: clampFrame(next, s) };
      }
      return { currentFrame: walkKept(s, steps) };
    }),
  fps: 30,
  setFps: (fps) => set({ fps }),
  isPlaying: false,
  setIsPlaying: (playing) =>
    set((s) => {
      if (playing && s.capturing) {
        noticeCapturing();
        return {};
      }
      if (playing && !s.isPlaying && refusedWhileDrawing()) return {};
      return { isPlaying: playing };
    }),
  togglePlayback: () =>
    set((s) => {
      if (!s.isPlaying && s.capturing) {
        noticeCapturing();
        return {};
      }
      if (s.isPlaying) return { isPlaying: false };
      if (refusedWhileDrawing()) return {};
      // Play from the last keyframe restarts from the first.
      const kept = s.keptOnly && s.keyframes?.length ? s.keyframes : null;
      if (kept && s.currentFrame >= kept[kept.length - 1]!) {
        return { isPlaying: true, currentFrame: kept[0]! };
      }
      // At a high frame rate the player may show two frames per screen refresh
      // and takes a moment to stop. Started from the last few frames of the
      // window, it could already show a picture past the end (frame 960 of a
      // sample ending on 959, when started from 957 or 958). So little is left
      // to play that it goes to the last frame instead.
      const end = effectiveEnd(s);
      if (s.fps > 30 && s.currentFrame < end && s.currentFrame >= end - 2) {
        return { currentFrame: end };
      }
      // Play from the window's last frame restarts at the window's first
      // frame. Otherwise, at the end of a frame-range sample that ends with the
      // video, the browser would play from the video's frame 0, outside the
      // sample, while the counter stayed on the sample's first frame.
      if (s.currentFrame >= effectiveEnd(s)) {
        return { isPlaying: true, currentFrame: clampFrame(s.rangeStart, s) };
      }
      // Play from the end of a clip starts at the next clip, as at the end of
      // the window: the frame after the clip is not in the sample and would be
      // shown before playback could be stopped.
      const clip = s.clips && clipHolding(s.clips, s.currentFrame);
      if (clip && s.currentFrame >= clip[1] - (s.fps > 30 ? 2 : 0)) {
        return { isPlaying: true, currentFrame: stepInClips(s.clips!, clip[1], 1) };
      }
      return { isPlaying: true };
    }),
  pauseForJump: () => {
    const s = get();
    if (!s.isPlaying) return;
    // Pause the element first, before anything seeks. Left playing until the
    // player reacts to the state change, it could run past the sample's end.
    s.videoElement?.pause();
    set({ isPlaying: false });
  },
  playbackSpeed: 1,
  setPlaybackSpeed: (speed) => set({ playbackSpeed: speed }),
  soundAvailable: false,
  setSoundAvailable: (v) => set({ soundAvailable: v }),
  noSound: null,
  setNoSound: (v) => set({ noSound: v }),
  soundMuted: localStore.get(SOUND_MUTED_NAME) === '1',
  setSoundMuted: (v) => {
    localStore.set(SOUND_MUTED_NAME, v ? '1' : '0');
    set({ soundMuted: v });
  },
  soundVolume: savedVolume(),
  setSoundVolume: (v) => {
    const volume = Math.min(1, Math.max(0, v));
    localStore.set(SOUND_VOLUME_NAME, String(volume));
    set({ soundVolume: volume });
  },
  videoElement: null,
  setVideoElement: (el) => set({ videoElement: el }),
  hlsInstance: null,
  setHlsInstance: (hls) => set({ hlsInstance: hls }),
  isSeeking: false,
  setIsSeeking: (v) => set({ isSeeking: v }),
  frameUnconfirmed: false,
  setFrameUnconfirmed: (v) => set({ frameUnconfirmed: v }),
  frameStuck: false,
  setFrameStuck: (v) => set({ frameStuck: v }),
  pictureShown: false,
  setPictureShown: (v) => set({ pictureShown: v }),
  cannotPlay: false,
  setCannotPlay: (v) => set({ cannotPlay: v }),
  streamFailed: false,
  setStreamFailed: (v) => set({ streamFailed: v }),
  capturing: false,
  setCapturing: (v) => set(v ? { capturing: true, isPlaying: false } : { capturing: false }),
  resetForSample: () => {
    const s = get();
    s.setFrameRange(0, null);
    s.setKeyframes(null);
    s.setClips(null);
    s.setClipSources(null);
    s.setCurrentFrame(0);
    s.setIsPlaying(false);
  },
}));

// Clear the hover on every frame change, whatever moved the frame
// (setCurrentFrame, Q/E steps, A/D sampled jumps, range re-clamps). Only
// canvas hit-testing sets the hover, and it cannot see a frame change: the
// shape unmounts without a mouse event and the pointer does not move. R
// deletes whatever is recorded as hovered, so without this, pressing E then R
// would delete a shape of the previous frame with no visible change.
usePlaybackStore.subscribe((state, prev) => {
  if (state.currentFrame === prev.currentFrame) return;
  const ann = useAnnotationStore.getState();
  if (ann.hoveredAnnotationId !== null) ann.setHoveredAnnotationId(null);
  if (ann.hoveredVertex !== null) ann.setHoveredVertex(null);
});
