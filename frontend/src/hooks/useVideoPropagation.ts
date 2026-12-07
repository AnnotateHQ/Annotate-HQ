import { useState, useCallback, useEffect, useRef } from 'react';
import {
  captureFrameAsBase64,
  initVideoSession,
  addVideoPrompt,
  propagateVideo,
  closeVideoSession,
  PropagationAborted,
  assertAIUsable,
  isMissingFinetuneModel,
  aiBaseModelNow,
  type BaseSize,
} from '../api/ai';
import { forgetMissingPairing, refreshPairings } from './useFinetuneSync';
import { FINETUNE_MAX_DIM, rasterizeMask } from '../lib/finetuneCapture';
import { seekToTime, showsFrame } from '../lib/videoSeek';
import type { Point } from '../lib/geometry';
import {
  endCapture,
  pinStreamForCapture,
  releaseCaptureLock,
  takeCaptureLock,
  type CaptureLock,
} from '../lib/playerCapture';
import type { PickUpShape, PointPrompt, VideoPropagateResponse } from '../types/ai';
import {
  usePlaybackStore,
  useAnnotationStore,
  useEditorUIStore,
  useViewportStore,
} from '../stores/editor';
import { stretchAt } from '../stores/editor/playbackStore';
import { useToastStore } from '../stores/toastStore';
import { useAuthStore } from '../stores/authStore';
import { isOwnAnnotation } from '../lib/annotationOwnership';
import { textOfObject } from '../lib/shapeText';
import { propagationFrames } from '../lib/propagationRange';
import {
  resolvePropagationIdentity,
  buildPropagatedAnnotations,
  commitPropagation,
  outlineOnFrame,
  seedContinuesOwnTrack,
  polygonsOf,
  boxAround,
  pickUpCandidates,
  pickedIdsOf,
  pickedBoxOutlines,
  type PickUpCandidate,
  type PropagationShape,
  type ResolvedIdentity,
} from './propagationResults';
import { frameName, frameNaming } from '../lib/frameNaming';
import { paceLeft, watchPace, type Pace } from '../lib/pace';
import { formatRemaining } from '../lib/time';
import { refusedAsReadOnly, refusedAsShapesLocked } from './editor/readOnlyNotice';
import { newId } from '@/lib/newId';

type PropagationStep = 'idle' | 'capturing' | 'initializing' | 'propagating' | 'reviewing';

/** The most shapes a run is sent to take on the way, as the AI service allows (MAX_PICK_UP). */
const MAX_PICK_UP = 2000;

/** Flattened result per frame+object, used for canvas preview. */
interface FlatFrameResult {
  frameIndex: number;
  objectId: string;
  polygon: Point[];
}

/**
 * The object the user propagates from. For a disconnected object (for example, skin) this has
 * every component on the seed frame, so SAM2 is seeded with the whole group as one track, not
 * only with the piece that was right-clicked.
 */
export interface PropagationSeed {
  /** ids of all components at the seed frame (the group). */
  ids: string[];
  /** geometries of all components. */
  polygons: Point[][];
  labelId: string;
  /** The label name and colour for the new masks (the pieces may have different ones). */
  labelName?: string;
  labelColor?: string;
  trackId: string | null;
  instanceId: number | null;
  groupId: number | null;
  /** A box seeds SAM2 with a box prompt; what it finds is written as polygons. */
  shape?: PropagationShape;
}

interface PropagationState {
  step: PropagationStep;
  sessionId: string | null;
  sourceFrame: number | null;
  /** Raw SAM2 propagation response, used by acceptResults. */
  rawResults: VideoPropagateResponse | null;
  /** Scale factor used when capturing frames (at most FINETUNE_MAX_DIM on the longest side). */
  scaleFactor: number;
  /** The group, instance and track for the new masks, and the track to clear first. */
  identity: ResolvedIdentity | null;
  /** The seed's label, fixed when the run starts (see acceptResults). */
  label: { id: string; name: string; color: string } | null;
  /** Ids of the seed-frame components, all folded into the track on accept. */
  seedIds: string[];
  /** Ids of the person's shapes the run took as the object on the way, folded into the track on
   *  accept too. */
  pickedIds: string[];
  /** First frame of the capture range: the lower bound for the clear. */
  clearFromFrame: number;
  /** On a sample made of clips, the last frame of the clip the run covers: the upper bound for
   *  the clear. */
  clearToFrame: number | null;
  /** Whether the run uses the label's fine-tuned model. Set from the request when the run
   *  starts, then from SAM2's answer, since the service may fall back to base SAM2. */
  usedFinetune: boolean;
  /** The name of the fine-tuned model asked for, and the size of base SAM2 the run uses
   *  otherwise (the label's own, else the workspace's), fixed when the run starts: the panel
   *  names them while the person works on other labels. */
  modelName: string | null;
  baseSize: BaseSize;
  /** Whether the seed is in the final set and belongs to the current user (who then has the
   *  final set). The masks then go into the final set too. Otherwise they stay in the seed's
   *  layer, whoever has the final set. */
  seedFinal: boolean;
  /** The run started from a box: SAM2's outline on the seed frame replaces the box. */
  seedBox: boolean;
  /** The text on the seed's object (for example "left hand"), copied to the new masks. */
  seedText: string | null;
  error: string | null;
  progress: string;
}

const INITIAL_STATE: PropagationState = {
  step: 'idle',
  sessionId: null,
  sourceFrame: null,
  rawResults: null,
  scaleFactor: 1,
  identity: null,
  label: null,
  seedIds: [],
  pickedIds: [],
  clearFromFrame: 0,
  clearToFrame: null,
  usedFinetune: false,
  modelName: null,
  baseSize: 'large',
  seedFinal: false,
  seedBox: false,
  seedText: null,
  error: null,
  progress: '',
};

interface FrameCapture {
  video: HTMLVideoElement;
  frameNumbers: number[];
  fps: number;
  /** The seed's frame. The capture seeks there first, and the video returns there at the end. */
  seedFrame: number;
  /** The stream's last frame. Only the seed frame can lie beyond it, and it then shows the
   *  video's last picture. */
  streamLast: number;
  videoSize: { width: number; height: number };
  /** False once the run is cancelled, replaced or left. */
  isCurrent: () => boolean;
  /** Whether the run is still the newest one, which decides how the capture ends (endCapture). */
  ownsPlayer: () => boolean;
  lock: CaptureLock;
  /** Called with the number of frames captured, at the start, each quarter and the end. */
  onProgress: (done: number) => void;
}

/**
 * Captures the run's frames from the editor's player, or returns null once the
 * run is no longer current. Each seek goes to the middle of its frame
 * ((frame + 0.5) / fps): a seek to the frame boundary is ambiguous, and the
 * decoder may return the frame next to it.
 */
async function captureFrames({
  video,
  frameNumbers,
  fps,
  seedFrame,
  streamLast,
  videoSize,
  isCurrent,
  ownsPlayer,
  lock,
  onProgress,
}: FrameCapture): Promise<string[] | null> {
  const frames: string[] = [];
  // Starting the run may have just made the seed's frame current while the video still shows
  // the previous playhead position. Seeking there first leaves the player's own follow-up seek
  // with nothing to do, so that seek cannot land between two captures.
  const originalTime = (seedFrame + 0.5) / fps;
  const hls = usePlaybackStore.getState().hlsInstance;
  const quarters = new Set([
    0,
    Math.floor(frameNumbers.length * 0.25),
    Math.floor(frameNumbers.length * 0.5),
    Math.floor(frameNumbers.length * 0.75),
    frameNumbers.length - 1,
  ]);
  try {
    await seekToTime(video, originalTime).catch(() => {});
    pinStreamForCapture(hls);
    for (let i = 0; i < frameNumbers.length; i++) {
      // Check this run's id, not only the shared abort flag, because a newer run clears that
      // flag when it starts.
      if (!isCurrent()) return null;
      const frameNum = frameNumbers[i]!; // loop-bounded
      const target = (frameNum + 0.5) / fps;
      await seekToTime(video, target).catch(() => {
        throw new Error(`Seek timeout at frame ${frameNum}`);
      });
      // If the run was retired while that seek was pending (Close, or the editor was left), the
      // controls belong to the user again, and the run must not seek away from the frame they
      // moved to.
      if (!isCurrent()) return null;
      // Check that the video shows the requested frame, so a picture of another frame is never
      // sent in its place. If it does not, seek once more, and stop the run if it still fails.
      // Frames past the stream's end are not checked: only the seed can be there (it may be on
      // the last frame or two of the source's frame count), and the video then stops on its
      // last picture, which is used.
      if (frameNum <= streamLast && !showsFrame(video, frameNum, fps)) {
        await seekToTime(video, target).catch(() => {});
        if (!showsFrame(video, frameNum, fps)) {
          throw new Error(
            `The ${frameNaming().thing} did not stay on ${frameName(frameNum)} while capturing; nothing was propagated. Try again.`,
          );
        }
      }
      frames.push(captureFrameAsBase64(video, FINETUNE_MAX_DIM, videoSize.width, videoSize.height));
      if (quarters.has(i)) onProgress(i + 1);
    }
    return frames;
  } finally {
    endCapture({ video, hls, fps, restoreTime: originalTime, stillCurrent: ownsPlayer(), lock });
  }
}

type SeedPrompt =
  | { kind: 'box'; box: [number, number, number, number] }
  | { kind: 'mask'; points: PointPrompt[]; mask: string };

/**
 * Builds the prompt that seeds SAM2 on the seed's frame, scaled to the captured pictures.
 *
 * A box is sent as a box prompt, which SAM2 supports directly: it finds the object inside the
 * box and tracks the object's outline. Sending the box as a mask would also track the background
 * inside its corners. A polygon is sent as its exact mask, which propagates much more accurately
 * than a few points. Points on every component (centroid and boundary) are sent too, as a
 * fallback for the server, so a disconnected object is seeded as one track.
 */
function buildPrompt(
  polygons: Point[][],
  shape: PropagationShape | undefined,
  scaleFactor: number,
  videoSize: { width: number; height: number },
): SeedPrompt {
  if (shape === 'box') {
    const box = boxAround(polygons);
    if (!box) throw new Error('The box is too small to track');
    const [[x1, y1], , [x2, y2]] = box as [Point, Point, Point, Point];
    return {
      kind: 'box',
      box: [x1 * scaleFactor, y1 * scaleFactor, x2 * scaleFactor, y2 * scaleFactor],
    };
  }
  const points: PointPrompt[] = [];
  for (const poly of polygons) {
    let cx = 0,
      cy = 0;
    for (const pt of poly) {
      cx += pt[0];
      cy += pt[1];
    }
    points.push({
      x: (cx / poly.length) * scaleFactor,
      y: (cy / poly.length) * scaleFactor,
      label: 1,
    });
    const step = Math.max(1, Math.floor(poly.length / 4));
    for (let i = 0; i < poly.length; i += step) {
      const pt = poly[i]!; // stride stays below poly.length
      points.push({ x: pt[0] * scaleFactor, y: pt[1] * scaleFactor, label: 1 });
    }
  }
  // Rasterized at the captured frame size, so the mask lines up with the
  // frames sent to the session.
  const maskW = Math.round(videoSize.width * scaleFactor);
  const maskH = Math.round(videoSize.height * scaleFactor);
  return { kind: 'mask', points, mask: rasterizeMask(polygons, scaleFactor, maskW, maskH) };
}

/** Every polygon of every object on every frame, scaled back to the annotation space. */
function flattenPreview(response: VideoPropagateResponse, scaleFactor: number): FlatFrameResult[] {
  const inverseScale = 1 / scaleFactor;
  const flat: FlatFrameResult[] = [];
  for (const [objectId, frameResults] of Object.entries(response.results)) {
    for (const [frameIdxStr, result] of Object.entries(frameResults)) {
      for (const poly of polygonsOf(result)) {
        flat.push({
          frameIndex: Number(frameIdxStr),
          objectId,
          polygon: poly.map((pt): Point => [pt[0] * inverseScale, pt[1] * inverseScale]),
        });
      }
    }
  }
  return flat;
}

export function useVideoPropagation() {
  const [state, setState] = useState<PropagationState>(INITIAL_STATE);
  const abortRef = useRef(false);
  // The id of the current run. Every write a run makes to shared state after an await must
  // first check that it is still the current run, because it may not be: the user can cancel
  // and start another run, or leave the sample, while the first run is still in a propagation
  // that takes minutes. Without this check, an abandoned run that completes would clear the new
  // run's status bar, draw the previous sample's masks over the next sample, and keep
  // publishing a queue position for a job nobody is waiting for.
  const runIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  // Whether this hook has the player's capture lock (lib/playerCapture).
  const captureLockRef = useRef(false);
  /** The shapes the current run was sent to take on the way, in the order sent. */
  const pickUpRef = useRef<PickUpCandidate[]>([]);

  const toast = useToastStore((s) => s.add);

  // Leaving the editor ends the run. Otherwise an abandoned run would keep polling for up to
  // twenty minutes and then draw its masks on whatever sample is open by then.
  useEffect(
    () => () => {
      abortRef.current = true;
      runIdRef.current += 1;
      abortControllerRef.current?.abort();
      // Free the player controls at once, not when the pending seek times out, so the next
      // sample can move to its own frame. Release only this hook's lock, because a fine-tune
      // capture may be the flow that has the controls.
      releaseCaptureLock(captureLockRef);
    },
    [],
  );

  // Tell the page while a run is in progress. Leaving the editor stops the run (see above), so
  // the page asks for confirmation first, as it does for unsaved work.
  const running =
    state.step === 'capturing' || state.step === 'initializing' || state.step === 'propagating';
  useEffect(() => {
    if (!running) return;
    useEditorUIStore.getState().setPropagationRunning(true);
    return () => useEditorUIStore.getState().setPropagationRunning(false);
  }, [running]);

  // A save's reply can rename the seed's pieces to their server ids while a
  // run is under way; the run joins them to its track by id at the end.
  useEffect(
    () =>
      useAnnotationStore.subscribe((s, prev) => {
        if (s.renamedIds === prev.renamedIds) return;
        const renamed = (id: string) => s.renamedIds[id] ?? id;
        pickUpRef.current = pickUpRef.current.map((c) => ({ ...c, ids: c.ids.map(renamed) }));
        setState((st) =>
          st.seedIds.length > 0 || st.pickedIds.length > 0
            ? { ...st, seedIds: st.seedIds.map(renamed), pickedIds: st.pickedIds.map(renamed) }
            : st,
        );
      }),
    [],
  );

  const reset = useCallback(() => {
    if (state.sessionId) {
      closeVideoSession(state.sessionId).catch(() => {});
    }
    abortRef.current = true;
    // Retire the run: its in-flight poll stops, and anything it tries to write
    // afterwards is ignored as belonging to a run that no longer owns the hook.
    runIdRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    releaseCaptureLock(captureLockRef);
    pickUpRef.current = [];
    setState(INITIAL_STATE);
    useEditorUIStore.getState().setPropagationPreview([]);
    // The status bar must stop showing a job the user has just dismissed.
    useEditorUIStore.getState().setMyPropagation(null);
  }, [state.sessionId]);

  /**
   * Accepts the results.
   *
   * Clears the drifted later frames of the previous propagation for this track only (this
   * object, within the track's extent), folds the seed frame into the track (so a redrawn or
   * manual seed becomes one object), then writes the new masks with one shared group, instance
   * and track across all frames and disconnected components.
   */
  const acceptResults = useCallback(() => {
    const { getNextGroupAndInstance, pushUndo, readOnly, readOnlyTransient } =
      useAnnotationStore.getState();

    // A run whose results cannot be applied is closed rather than left waiting. Nothing would
    // retry it, so the panel would show "Applying propagated masks…" forever and the masks
    // would never be added.
    if (!state.rawResults || !state.identity || !state.label || state.seedIds.length === 0) {
      reset();
      return;
    }
    // A transient read-only state (while the video loads a frame) does not stop this: the masks
    // belong to their own frames and are still added.
    if (readOnly && !readOnlyTransient) {
      // The sample went to review while the job ran, or this page is loading
      // a newer version of the work. The store would ignore most edits, but
      // this one writes the store directly.
      toast('warning', 'This sample is read-only now; the tracked masks were not added.');
      reset();
      return;
    }

    // Use the label of the propagated object as it was when the run started, not the active
    // label now. The user may have switched tool or label during the run (or opened Events
    // mode, which clears the active label), and the masks must not go under the wrong label.
    const label = state.label;
    const { finalLayer } = useAnnotationStore.getState();
    if (state.seedFinal && !finalLayer) {
      // Someone else took over the final set (or it was approved) while the job ran, so the
      // user can no longer add to it.
      toast('warning', 'You no longer have the final set, so the tracked masks were not added.');
      reset();
      return;
    }
    // On a sample at a reduced frame rate, only its kept frames belong to the sample: a mask on
    // a frame between two kept frames could never be reached or reviewed. The run normally
    // processes only the kept frames (propagationRange). When it was set to process every frame
    // of the video, the masks on the frames in between are dropped here.
    const { keptOnly, keyframes } = usePlaybackStore.getState();
    const inSample = keptOnly && keyframes?.length ? new Set(keyframes) : null;
    // Use the object's current text: text written or cleared during the run takes priority over
    // the text it had when the run started.
    const now = useAnnotationStore.getState().annotations;
    const seedNow = now.find((a) => state.seedIds.includes(a.id));
    const text = seedNow
      ? textOfObject(now, seedNow, useAuthStore.getState().user?.id) || null
      : state.seedText;
    const built = buildPropagatedAnnotations(state.rawResults, {
      sourceFrame: state.sourceFrame,
      scaleFactor: state.scaleFactor,
      label,
      identity: state.identity,
      text,
      allocateExtra: () => ({
        ...getNextGroupAndInstance(label.id),
        trackId: newId(),
      }),
    }).filter((a) => !inSample || inSample.has(a.frameNumber));
    // SAM2 found nothing beyond the seed's own frame. The track the run would replace is kept
    // as it is, because replacing it with nothing would simply delete it.
    if (built.length === 0) {
      toast(
        'warning',
        state.identity.replaceTrackId
          ? `The propagation found nothing beyond this ${frameNaming().word}, so nothing was changed: the existing track is kept.`
          : `The propagation found nothing beyond this ${frameNaming().word}, so nothing was added.`,
      );
      reset();
      return;
    }
    // When the run started from the final set and the user has the final set, the masks go
    // into the final set. When it started from the user's own layer, they stay in that layer.
    // Deciding only by whether the user has the final set would put the masks in the final set
    // while their seed stays outside it.
    const intoFinal = finalLayer && state.seedFinal;
    const newAnnotations = built.map((a) => ({ ...a, isFinal: intoFinal }));
    const uid = useAuthStore.getState().user?.id;

    pushUndo();
    useAnnotationStore.setState({
      annotations: commitPropagation(useAnnotationStore.getState().annotations, {
        identity: state.identity,
        seedIds: state.seedIds,
        pickedIds: state.pickedIds,
        fromFrame: state.clearFromFrame,
        toFrame: state.clearToFrame,
        keepFrame: state.sourceFrame ?? -1,
        newAnnotations,
        // Clear only in the seed's layer: a run from the user's own layer never clears final-set
        // shapes, and a run from the final set never clears the user's own layer.
        isMine: (a) => isOwnAnnotation(a, uid) && !!a.isFinal === intoFinal,
        seedOutline:
          state.seedBox && state.sourceFrame != null
            ? outlineOnFrame(state.rawResults, state.sourceFrame, state.scaleFactor)
            : undefined,
        pickedOutlines: pickedBoxOutlines(
          useAnnotationStore.getState().annotations,
          state.pickedIds,
          state.rawResults,
          state.scaleFactor,
        ),
      }),
      isDirty: true,
    });

    const framesTracked = new Set(newAnnotations.map((a) => a.frameNumber)).size;
    toast('success', `Propagated across ${frameNaming().count(framesTracked)}.`);

    // Mark the forward frames as "to review" so the timeline hatches them; the
    // frontier starts at the seed frame and advances as the user steps forward.
    const sourceFrame = state.sourceFrame ?? 0;
    const maxWritten = newAnnotations.reduce((m, a) => Math.max(m, a.frameNumber), sourceFrame);
    const ui = useEditorUIStore.getState();
    ui.setPropagationPreviewRange(null);
    ui.setPropagationReview(
      maxWritten > sourceFrame
        ? { start: sourceFrame, end: maxWritten, frontier: sourceFrame }
        : null,
    );

    // Clean up, and return to the select tool so the user can review by scrubbing and hovering
    // instead of being left in a drawing or AI tool.
    if (state.sessionId) {
      closeVideoSession(state.sessionId).catch(() => {});
    }
    setState(INITIAL_STATE);
    ui.setPropagationPreview([]);
    ui.setActiveTool('select');
  }, [
    state.seedIds,
    state.pickedIds,
    state.seedText,
    state.label,
    state.rawResults,
    state.identity,
    state.scaleFactor,
    state.sessionId,
    state.sourceFrame,
    state.clearFromFrame,
    state.clearToFrame,
    state.seedFinal,
    state.seedBox,
    toast,
    reset,
  ]);

  const startFromPolygon = useCallback(
    async (seed: PropagationSeed, framesBefore: number, framesAfter: number) => {
      // Refuse while the user's own Track run is writing the shapes of this label.
      if (refusedAsShapesLocked([seed.labelId])) return;
      // Every valid component of the object (a disconnected object has several).
      const polygons = seed.polygons.filter((p) => p.length >= 3);
      const pb = usePlaybackStore.getState();
      const videoElement = pb.videoElement;
      const fps = pb.fps;
      const currentFrame = pb.currentFrame;
      // Limit the capture range to the navigable window (short samples) or, on a sample made of
      // clips, to the current clip, because the frames between two clips are not in the sample.
      const [winStart, winEnd] = stretchAt(pb, currentFrame);
      if (!videoElement) {
        toast('error', `${frameNaming().Thing} not loaded`);
        return;
      }
      if (polygons.length === 0) {
        toast('error', 'Shape too small to track');
        return;
      }
      if (videoElement.videoWidth === 0 || videoElement.videoHeight === 0) {
        toast(
          'error',
          `${frameNaming().Thing} size not available. Wait for the ${frameNaming().thing} to load.`,
        );
        return;
      }
      // Only one capture can run at a time. Two captures (for example, a fine-tune capture
      // started in the meantime) would drive the same video, and each would send the other's
      // frames.
      if (usePlaybackStore.getState().capturing) {
        toast(
          'warning',
          `${frameNaming().Words} are being captured already. Try again once that is done.`,
        );
        return;
      }

      abortRef.current = false;
      const myRun = ++runIdRef.current;
      const isCurrentRun = () => runIdRef.current === myRun && !abortRef.current;
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      // The stream can end a frame or two before the frame count the server measured from the
      // source. A frame past the stream's end cannot be shown, and the capture's check that each
      // picture shows the right frame would stop the run there, so the range ends with the
      // stream.
      const streamLast =
        Number.isFinite(videoElement.duration) && videoElement.duration > 0
          ? Math.round(videoElement.duration * fps) - 1
          : Infinity;
      // On a sample at a reduced frame rate, only its kept frames are captured, and the frame
      // counts before and after the seed count kept frames (propagationRange).
      const frameNumbers = propagationFrames({
        from: currentFrame,
        before: framesBefore,
        after: framesAfter,
        lo: winStart,
        hi: Math.min(winEnd, streamLast),
        kept: pb.keptOnly && pb.keyframes?.length ? pb.keyframes : null,
        // Or every frame between the kept frames, when the user chose that (FramesChoice).
        everyFrame: useEditorUIStore.getState().everyFrame,
      });
      const startFrame = frameNumbers[0]!;

      // Scale from the annotation space (videoSize), which stays fixed, not from the element's
      // videoWidth, which follows the current HLS rendition and can drop during a capture,
      // misaligning the prompt with the captured pictures.
      const videoSize = useViewportStore.getState().videoSize;
      const scaleFactor = Math.min(
        1,
        FINETUNE_MAX_DIM / Math.max(videoSize.width, videoSize.height),
      );

      // Resolve the track identity up front: re-propagating an existing track
      // reuses its trackId/instance/group (so the drifted tail can be replaced),
      // while a brand-new seed mints a fresh track. Captured here so it's also
      // available on the failure path.
      if (refusedAsReadOnly()) return;
      const { getNextGroupAndInstance, annotations } = useAnnotationStore.getState();
      // Only the caller's own annotations can be the track being continued:
      // a reviewer sees every rater's layer, and group numbers are not unique
      // across raters, so matching on all of them could pick up an
      // annotator's track and write the reviewer's masks into it.
      const uid = useAuthStore.getState().user?.id;
      // Prefer the caller's own piece as the seed annotation (below). The order of pieces in the
      // store is arbitrary, and starting from someone else's piece would start a new track
      // beside the caller's own.
      const seedPieces = annotations.filter((a) => seed.ids.includes(a.id));
      // The seed was removed (undone or deleted) after Propagate was chosen. There is nothing to
      // run from, and no way to tell whose group numbers the run would use.
      if (seedPieces.length === 0) {
        setState((s) => ({
          ...s,
          error: 'The shape to track is no longer there. Choose Propagate on it again.',
        }));
        return;
      }
      const seedAnn = seedPieces.find((a) => isOwnAnnotation(a, uid)) ?? seedPieces[0];
      const seedIsOwn = seedContinuesOwnTrack(seedAnn, seed.trackId, annotations, uid);
      // Which of the user's layers the run is in: the final set or their own work. The track is
      // searched for in that layer only, so a group number used in both layers never joins a run
      // to a track in the other layer.
      const seedFinal = !!seedAnn?.isFinal && isOwnAnnotation(seedAnn, uid);
      const own = annotations.filter((a) => isOwnAnnotation(a, uid) && !!a.isFinal === seedFinal);
      const label = {
        id: seed.labelId,
        name: seed.labelName ?? seedAnn?.labelName ?? '',
        color: seed.labelColor ?? seedAnn?.labelColor ?? '#888888',
      };
      const identity = resolvePropagationIdentity(
        own,
        {
          trackId: seedIsOwn ? seed.trackId : null,
          instanceId: seedIsOwn ? seed.instanceId : null,
          groupId: seedIsOwn ? seed.groupId : null,
          labelId: seed.labelId,
        },
        () => getNextGroupAndInstance(seed.labelId),
        newId,
      );
      // The person's own shapes of this object on the run's other frames, which the run takes as
      // the object when it reaches them, as a Track run does.
      pickUpRef.current = pickUpCandidates(own, {
        labelId: seed.labelId,
        frames: frameNumbers,
        seedFrame: currentFrame,
        seedIds: seed.ids,
        trackIds: [identity.trackId, identity.replaceTrackId],
        max: MAX_PICK_UP,
      });

      setState((s) => ({
        ...s,
        step: 'capturing',
        sourceFrame: currentFrame,
        identity,
        label,
        seedIds: seed.ids,
        pickedIds: [],
        clearFromFrame: startFrame,
        clearToFrame: pb.clips ? winEnd : null,
        seedFinal,
        seedBox: seed.shape === 'box',
        seedText: seedAnn ? textOfObject(annotations, seedAnn, uid) || null : null,
        // Show the requested model from the start. The session's answer still decides, since
        // the service may fall back to base SAM2.
        usedFinetune: !!useEditorUIStore.getState().finetuneModelByLabel[seed.labelId],
        modelName: useEditorUIStore.getState().finetuneModelByLabel[seed.labelId]?.name ?? null,
        baseSize: useEditorUIStore.getState().baseSizeByLabel[seed.labelId] ?? aiBaseModelNow(),
        error: null,
        progress: 'Checking the AI service…',
      }));
      // Lock the player controls from here. The check below takes a moment, and a frame change
      // during it would be undone when the capture puts the video back on the seed frame.
      takeCaptureLock(captureLockRef);
      // Check the AI service before capturing, so a model file that failed its check, or is
      // still being checked, stops the run before any capture or upload. Nothing has been done
      // yet at this point, so the check sits outside the try block below, whose failure handling
      // closes the session and reports on the track being replaced.
      try {
        await assertAIUsable();
      } catch (e) {
        if (isCurrentRun()) {
          toast('error', e instanceof Error ? e.message : String(e));
          reset();
        }
        return;
      }
      if (!isCurrentRun()) return;
      setState((s) => ({
        ...s,
        progress: `Capturing ${frameNaming().count(frameNumbers.length)}…`,
      }));

      // The run's video session on the AI service, once created. It is closed on every path
      // where the run ends without results, because each session uses about 3 GB of GPU memory
      // and would otherwise stay until a periodic cleanup. ftModelId is the requested fine-tuned
      // model, used to tell a model deleted during the run apart from other failures.
      let sessionId: string | null = null;
      let ftModelId: string | null = null;
      try {
        // ── Step 1: Capture frames ──────────────────────────────────────────
        const frames = await captureFrames({
          video: videoElement,
          frameNumbers,
          fps,
          seedFrame: currentFrame,
          streamLast,
          videoSize,
          isCurrent: isCurrentRun,
          ownsPlayer: () => runIdRef.current === myRun,
          lock: captureLockRef,
          onProgress: (done) =>
            setState((s) => ({
              ...s,
              progress: `Capturing ${frameNaming().words}… (${done}/${frameNumbers.length})`,
            })),
        });
        if (!frames || !isCurrentRun()) return;

        // ── Step 2: Init session ────────────────────────────────────────────
        setState((s) => ({
          ...s,
          step: 'initializing',
          progress: 'Initializing SAM2 session…',
        }));
        // Use the label's paired fine-tuned model (same one the single-frame AI
        // Segment tool uses), so propagation isn't silently base SAM2.
        const ui = useEditorUIStore.getState();
        ftModelId = ui.finetuneModelByLabel[seed.labelId]?.id ?? null;
        // A label on plain SAM2 may have a size of its own.
        const initResp = await initVideoSession(
          frames,
          frameNumbers,
          ftModelId,
          ui.baseSizeByLabel[seed.labelId],
        );
        if (initResp.session_id) sessionId = initResp.session_id;
        if (!initResp.success || !sessionId) {
          throw new Error(initResp.error || 'Failed to initialize session');
        }
        // Use the server's answer: it may fall back to base SAM2 if the model cannot be built.
        setState((s) => ({ ...s, usedFinetune: !!initResp.finetuned }));
        // A fine-tuned model was requested but base SAM2 was used. The model may have been
        // deleted, so the pairings are refetched.
        if (ftModelId && !initResp.finetuned) refreshPairings();
        if (!isCurrentRun()) {
          closeVideoSession(sessionId).catch(() => {});
          return;
        }

        // ── Step 3: Add prompt ──────────────────────────────────────────────
        const promptFrameIdx = frameNumbers.indexOf(currentFrame);
        if (promptFrameIdx === -1) {
          closeVideoSession(sessionId).catch(() => {});
          setState((s) => ({
            ...s,
            step: 'idle',
            error: `The ${frameNaming().word} shown is outside the captured range`,
            progress: '',
          }));
          return;
        }

        const prompt = buildPrompt(polygons, seed.shape, scaleFactor, videoSize);
        setState((s) => ({
          ...s,
          progress: prompt.kind === 'box' ? 'Setting up box prompt…' : 'Setting up mask prompt…',
        }));
        const promptResp =
          prompt.kind === 'box'
            ? await addVideoPrompt(sessionId, promptFrameIdx, undefined, undefined, prompt.box)
            : await addVideoPrompt(sessionId, promptFrameIdx, prompt.points, prompt.mask);
        if (!promptResp.success) throw new Error(promptResp.error || 'Failed to add prompt');
        if (!isCurrentRun()) {
          closeVideoSession(sessionId).catch(() => {});
          return;
        }

        // ── Step 4: Propagate ───────────────────────────────────────────────
        setState((s) => ({
          ...s,
          step: 'propagating',
          sessionId,
          progress: `Propagating mask across ${frameNaming().words}…`,
        }));
        // The shapes to take on the way, rasterized at the captured frame size, as the seed is.
        const maskW = Math.round(videoSize.width * scaleFactor);
        const maskH = Math.round(videoSize.height * scaleFactor);
        // A box is sent as a box, which SAM2 is given as a box prompt, as for the seed's box.
        const pickUp: PickUpShape[] = pickUpRef.current.map((c) => {
          const shape = {
            object_id: promptResp.object_id,
            frame_idx: frameNumbers.indexOf(c.frame),
          };
          const prompt = c.box ? buildPrompt(c.polygons, 'box', scaleFactor, videoSize) : null;
          return prompt?.kind === 'box'
            ? { ...shape, box: prompt.box }
            : { ...shape, mask: rasterizeMask(c.polygons, scaleFactor, maskW, maskH) };
        });
        // The run's speed, estimated from the reported percentages (lib/pace) for the time left.
        let pace: Pace | null = null;
        const propagateResp = await propagateVideo(
          sessionId,
          [promptResp.object_id],
          'both',
          ({ status, progress, ahead }) => {
            let left: number | null = null;
            if (status !== 'queued') {
              const now = Date.now();
              pace = watchPace(pace, progress / 100, now);
              left = paceLeft(pace, progress / 100, now);
            }
            // The message does not say "GPU", because on a CPU deployment propagation runs on the
            // processor. A job ahead in the queue may be a Track run, often the user's own, which
            // can take minutes, so the message names both kinds of job.
            const msg =
              status === 'queued'
                ? ahead > 0
                  ? `Waiting: ${ahead} Track or Propagate job${ahead === 1 ? '' : 's'} ahead of you`
                  : 'Waiting to start…'
                : `Propagating… ${progress}%${left != null ? `, ${formatRemaining(left)} left` : ''}`;
            if (!isCurrentRun()) return;
            setState((s) => ({ ...s, progress: msg }));
            // Also publish the progress for the status bar, which otherwise shows the state of
            // the whole machine rather than the user's own job.
            useEditorUIStore.getState().setMyPropagation({
              status: status === 'queued' ? 'queued' : 'running',
              progress,
              ahead,
              left,
            });
          },
          controller.signal,
          pickUp,
        );
        if (!propagateResp.success) throw new Error(propagateResp.error || 'Propagation failed');

        // ── Step 5: Process results ─────────────────────────────────────────
        // The masks have arrived, but they may no longer match what is on screen: the run may
        // have been cancelled, or the user may have moved to another sample, during the minutes
        // it took. Drawing them anyway would put one sample's polygons over the next sample.
        if (!isCurrentRun()) {
          closeVideoSession(sessionId).catch(() => {});
          return;
        }
        // On a frame where the person's shape was taken, that shape stays and the run adds
        // nothing, so the preview shows nothing there either.
        const picked = propagateResp.picked?.[String(promptResp.object_id)];
        const pickedFrames = new Set(Object.keys(picked ?? {}).map(Number));
        const flat = flattenPreview(propagateResp, scaleFactor).filter(
          (f) => !pickedFrames.has(f.frameIndex),
        );

        setState((s) => ({
          ...s,
          step: 'reviewing',
          sessionId,
          rawResults: propagateResp,
          pickedIds: pickedIdsOf(pickUpRef.current, picked),
          scaleFactor,
          progress: `Done: ${flat.length} masks across ${frameNaming().count(new Set(flat.map((f) => f.frameIndex)).size)}.`,
        }));

        // In the run's own label, which the masks are written with once accepted,
        // whatever label is active now.
        useEditorUIStore.getState().setPropagationPreview(
          flat.map((r) => ({
            frameIndex: r.frameIndex,
            polygon: r.polygon,
            color: label.color,
          })),
        );
      } catch (err) {
        // Close the session whatever ended the run, including leaving the editor: the poll loop
        // cancels the job, and nothing else knows about the session.
        if (sessionId) {
          closeVideoSession(sessionId).catch(() => {});
          if (isCurrentRun()) setState((s) => ({ ...s, sessionId: null }));
        }
        // Stopping a propagation deliberately (cancelled, another run started, the sample left)
        // is not a failure, so no message is shown. The poll loop has already cancelled the job
        // on the server before it threw.
        if (!(err instanceof PropagationAborted) && isCurrentRun()) {
          // Strip the step's own prefix ("Propagation failed", "Failed to init video session",
          // ...) so the message does not repeat it, as in "Propagation failed: Failed to init
          // video session: ...".
          const said = (err instanceof Error ? err.message : String(err))
            .replace(
              /^(Propagation failed|Failed to init video session|Failed to add video prompt)[:.]?\s*/,
              '',
            )
            .replace(/[.\s]+$/, '');
          // A failed run computed nothing, so nothing is changed, and the track it would have
          // replaced is kept.
          const kept = identity.replaceTrackId ? ' The existing track is kept.' : '';
          let msg = `Propagation failed${said ? `: ${said}` : ''}. Nothing was changed.${kept}`;
          if (ftModelId && isMissingFinetuneModel(err)) {
            forgetMissingPairing(seed.labelId);
            msg =
              'The fine-tuned model paired with this label no longer exists, so nothing was ' +
              `tracked and nothing was changed.${kept}`;
          }
          setState((s) => ({ ...s, step: 'idle', error: msg, progress: '' }));
          toast('error', msg);
        }
      } finally {
        // Whatever happened (finished, failed, stopped), this run no longer has
        // a propagation in flight, so the status bar stops showing its queue
        // position. Only for the current run: an abandoned run finishing must
        // not clear the status of the run that replaced it.
        if (runIdRef.current === myRun) {
          useEditorUIStore.getState().setMyPropagation(null);
          abortControllerRef.current = null;
        }
      }
    },
    [toast, reset],
  );

  return {
    ...state,
    acceptResults,
    reset,
    /**
     * One-shot: capture → init → prompt → propagate → review, driven by a seed
     * annotation. The only propagation entry point used by the UI.
     */
    startFromPolygon,
  };
}
