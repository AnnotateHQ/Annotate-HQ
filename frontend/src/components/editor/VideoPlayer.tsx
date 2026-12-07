import { useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import Hls from 'hls.js';
import { usePlaybackStore, useViewportStore } from '../../stores/editor';
import { effectiveEnd, stretchAt } from '../../stores/editor/playbackStore';
import { clipHolding, snapToClip } from '../../lib/sampleClips';
import { useAuthStore } from '../../stores/authStore';
import { refreshAccessToken } from '../../api/refreshAuth';
import {
  ANNOTATION_RENDITION_HEIGHT,
  authorizeHlsRequest,
  pinHlsToTopRendition,
} from '../../lib/hls';
import {
  canCheckFrames,
  presentedFrame,
  seekToFrameChecked,
  type SeekableVideo,
  type SeekOutcome,
} from '../../lib/frameConfirm';
import { PIECE_SECONDS, flushVideoFrom, makeFlushLimiter } from '../../lib/bufferHeal';

// HTMLMediaElement.readyState values.
const HAVE_NOTHING = 0;
const HAVE_CURRENT_DATA = 2;

/** How long to wait before trying again to show a frame the video did not display. */
const FRAME_RETRY_MS = 1500;
/** Delays before each new request for a playlist that could not be loaded. */
const MANIFEST_RETRY_MS = [2000, 4000, 8000, 16000, 30000];
/** The next frame to show while playing frame by frame (stepped playback):
 *  the next kept frame of a reduced-frame-rate sample, else the next frame,
 *  into the next clip past a clip's end. Undefined at the end. */
function nextShown(s: ReturnType<typeof usePlaybackStore.getState>): number | undefined {
  if (s.keptOnly) return s.keyframes?.find((f) => f > s.currentFrame);
  let next = s.currentFrame + 1;
  if (s.clips) next = snapToClip(s.clips, next, s.currentFrame);
  return next > s.currentFrame && next <= effectiveEnd(s) ? next : undefined;
}

/** After the buffer is flushed for a frame, how many more times the frame is
 *  checked, and how far apart, while the segments load again, before it counts
 *  as failed. */
const POST_FLUSH_CHECKS = 3;
const POST_FLUSH_WAIT_MS = 500;

interface VideoPlayerProps {
  hlsUrl: string;
  /** The dataset's known annotation coordinate space (the dimensions of the
   *  720p annotation rendition). When provided, videoSize is locked to it, so
   *  alignment never depends on which HLS rendition the player happens to
   *  have loaded. That could be a lower one (for example after a token-expiry
   *  stall on a cold refresh), which would misalign the annotations. */
  coordSize?: { width: number; height: number } | null;
  /** Whether the dataset reports that a stream exists or is being prepared. A
   *  playlist that is not found is requested again only in that case: with no
   *  video there is nothing to retry, and a retry would make a video uploaded
   *  in the meantime appear on a page that does not know about it yet (showing
   *  "Frame 0 / 0" with drawing allowed). */
  streamExpected?: boolean;
}

export default function VideoPlayer({
  hlsUrl,
  coordSize,
  streamExpected = true,
}: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const rafRef = useRef<number>(0);
  // Largest rendition area seen so far. videoSize is locked to it (see updateSize).
  const maxVideoAreaRef = useRef(0);

  const fps = usePlaybackStore((s) => s.fps);
  const isPlaying = usePlaybackStore((s) => s.isPlaying);
  // On a sample at a reduced frame rate, playback steps from one kept frame to
  // the next (see below) instead of playing the video.
  const keptOnly = usePlaybackStore((s) => s.keptOnly);
  // Playback shows the frames one after another, each a seek: the kept frames
  // of a reduced-frame-rate sample, or every frame of a video reduced at upload
  // (stepRate).
  const stepRate = usePlaybackStore((s) => s.stepRate);
  const stepped = keptOnly || stepRate !== null;
  const setIsPlaying = usePlaybackStore((s) => s.setIsPlaying);
  const setCurrentFrame = usePlaybackStore((s) => s.setCurrentFrame);
  const setVideoSize = useViewportStore((s) => s.setVideoSize);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const playbackSpeed = usePlaybackStore((s) => s.playbackSpeed);
  const setVideoElement = usePlaybackStore((s) => s.setVideoElement);
  const setIsSeeking = usePlaybackStore((s) => s.setIsSeeking);
  // Read by the stream's error handler, which is set up once per stream.
  const streamExpectedRef = useRef(streamExpected);
  useLayoutEffect(() => {
    streamExpectedRef.current = streamExpected;
  });

  // The authoritative coordinate space: lock videoSize to the dataset's known
  // annotation rendition size. Seeding maxVideoAreaRef with its area means
  // updateSize, which only ever raises the size, will not lower it to a smaller
  // rendition. It can still raise it if the actual rendition reports a slightly
  // larger size. Annotation alignment is then independent of HLS rendition
  // timing and token stalls.
  const coordW = coordSize?.width ?? 0;
  const coordH = coordSize?.height ?? 0;
  useEffect(() => {
    if (coordW > 0 && coordH > 0) {
      maxVideoAreaRef.current = coordW * coordH;
      setVideoSize({ width: coordW, height: coordH });
    }
  }, [coordW, coordH, setVideoSize]);

  // Expose video element to the store so AI tools can capture frames
  useEffect(() => {
    setVideoElement(videoRef.current);
    return () => setVideoElement(null);
  }, [setVideoElement]);

  // A new stream has shown no picture yet (see pictureShown).
  useEffect(() => {
    usePlaybackStore.getState().setPictureShown(false);
  }, [hlsUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    // Start from the restored last_frame. Without seeding hls.js's start
    // position, it begins buffering at t=0. When the playhead is far ahead, the
    // late seek can be stranded while hls.js is still loading the opening
    // segments, so the frame never arrives (a frozen video, with the buffer
    // stuck near the start). This matters most for 1 fps video: frame 1000 is
    // at about t=1000 s, against about 33 s at 30 fps, which is inside the early
    // buffer. The MANIFEST_PARSED handler applies the position again in case the
    // frame was restored (by a separate sample query) after this effect ran.
    const resumeStartPosition = () => {
      const { currentFrame, fps } = usePlaybackStore.getState();
      return currentFrame > 0 && fps > 0 ? (currentFrame + 0.5) / fps : -1;
    };

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        // Loading starts once the manifest is parsed (below), from the frame
        // the sample was left on. This player is set up before the editor
        // restores that frame. Started at once, hls.js would load the first
        // segment of the video, then the segments around the frame, then the
        // ones in between, each appended after the segment it precedes
        // (lib/bufferHeal explains what that costs).
        autoStartLoad: false,
        startPosition: resumeStartPosition(),
        // Do not let hls.js lower the level to the player's display size: the
        // top rendition is pinned below, for coordinate stability.
        capLevelToPlayerSize: false,
        // Each playlist and segment goes out with the session's token,
        // renewed first by the shared refresh when it is about to expire.
        xhrSetup: authorizeHlsRequest,
      });
      hls.loadSource(hlsUrl);
      hls.attachMedia(video);
      hlsRef.current = hls;
      // Expose to capture flows (propagation / fine-tune) so they can re-pin to
      // the 720p annotation rung while seeking instead of the view-only rung.
      usePlaybackStore.getState().setHlsInstance(hls);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        // Pin to the top rendition so an adaptive downshift during heavy seeking
        // (SAM2 propagation / fine-tune capture) can't desync the coordinate space.
        pinHlsToTopRendition(hls);
        const pos = resumeStartPosition();
        hls.startLoad(pos);
        if (pos > 0 && Math.abs(video.currentTime - pos) > 0.5) {
          video.currentTime = pos;
        }
      });

      // A 401 on a playlist or segment means the token expired despite the
      // refresh in xhrSetup (for example, the tab was asleep). The token is
      // refreshed on the first 401, fatal or not, and loading restarts at once
      // from the current position, because hls.js's own retries would reuse
      // the expired token, with backoff, for about half a minute. Only one
      // refresh runs at a time, and a refused refresh ends the session.
      let refreshing = false;
      const recoverFrom401 = () => {
        if (refreshing) return;
        refreshing = true;
        refreshAccessToken()
          .then((token) => {
            if (token) {
              hls.stopLoad();
              hls.startLoad(video.currentTime);
            }
            // Refused: the session is over, so end it rather than leave
            // a stalled player on a page that still looks signed in.
            else useAuthStore.getState().endSession();
          })
          .catch(() => {
            /* server unreachable: keep the session, the next error retries */
          })
          .finally(() => {
            refreshing = false;
          });
      };

      let manifestTries = 0;
      let manifestRetry: ReturnType<typeof setTimeout> | undefined;
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && data.response?.code === 401) {
          recoverFrom401();
          return;
        }
        if (!data.fatal) return;
        // The playlist itself could not be loaded (a 404 while the stream is
        // still being made, or a timeout). It is requested again a few times,
        // further apart each time, because startLoad alone does not request
        // the playlist again.
        const playlist =
          data.details === Hls.ErrorDetails?.MANIFEST_LOAD_ERROR ||
          data.details === Hls.ErrorDetails?.MANIFEST_LOAD_TIMEOUT;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && playlist) {
          const wait = MANIFEST_RETRY_MS[manifestTries];
          if (wait !== undefined && streamExpectedRef.current) {
            manifestTries += 1;
            manifestRetry = setTimeout(() => hls.loadSource(hlsUrl), wait);
          }
          return;
        }
        switch (data.type) {
          case Hls.ErrorTypes.NETWORK_ERROR:
            hls.startLoad();
            break;
          case Hls.ErrorTypes.MEDIA_ERROR:
            hls.recoverMediaError();
            break;
          default:
            // Nothing recovers from this one: the player lets go of the stream
            // and the page tells the user to reload it.
            hls.destroy();
            hlsRef.current = null;
            usePlaybackStore.getState().setHlsInstance(null);
            usePlaybackStore.getState().setStreamFailed(true);
            break;
        }
      });

      return () => {
        clearTimeout(manifestRetry);
        usePlaybackStore.getState().setHlsInstance(null);
        usePlaybackStore.getState().setStreamFailed(false);
        hls.destroy();
        hlsRef.current = null;
      };
    } else {
      // Without MediaSource, hls.js cannot run and the stream cannot be
      // played: a browser's built-in HLS player cannot send the sign-in token
      // the stream needs. The editor then tells the user to use another
      // browser.
      usePlaybackStore.getState().setCannotPlay(true);
      return () => usePlaybackStore.getState().setCannotPlay(false);
    }
  }, [hlsUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let painted = false;
    const updateSize = () => {
      // Lock videoSize (the annotation coordinate space) to the largest
      // rendition seen, never following an adaptive downshift. HLS can drop to
      // 360p during heavy seeking (for example during propagation capture). If
      // videoSize followed it, every stored annotation (they live in this
      // space) would be rescaled, and SAM2's frame and mask coordinates would
      // no longer match.
      //
      // Only frames of the 720p annotation rendition may raise videoSize, and
      // the test is on height. Height, not area or width, is the right key:
      // videoWidth reports the display width corrected for the sample aspect
      // ratio, so an anamorphic source's 720p rendition is legitimately wider
      // than coordSize (derived from the stored dimensions) and must still be
      // able to correct videoSize. A taller view-only rendition (1080p or 2160p
      // on datasets that enable it) is excluded: its frames are displayed at
      // full quality, while drawImage scales captures into the fixed 720p space.
      const area = video.videoWidth * video.videoHeight;
      const isAnnotationRung = video.videoHeight <= ANNOTATION_RENDITION_HEIGHT + 2;
      if (area > 0 && area > maxVideoAreaRef.current && isAnnotationRung) {
        maxVideoAreaRef.current = area;
        setVideoSize({ width: video.videoWidth, height: video.videoHeight });
      }
      // Force the first frame to decode and paint. With hls.js, a paused video
      // at t=0 often shows nothing (the browser renders a blank placeholder)
      // until the first seek, so it is moved to the current frame's center to
      // make a real frame visible on open.
      if (!painted && video.paused) {
        painted = true;
        const { currentFrame: cf, fps: f } = usePlaybackStore.getState();
        video.currentTime = ((cf || 0) + 0.5) / (f || 30);
      }
    };
    // loadedmetadata fires once; resize fires when HLS switches quality levels
    video.addEventListener('loadedmetadata', updateSize);
    video.addEventListener('resize', updateSize);
    // If metadata already arrived before this effect attached (HMR, fast HLS
    // attach), paint immediately rather than waiting for an event that won't fire.
    if (video.readyState >= 1) updateSize();
    return () => {
      video.removeEventListener('loadedmetadata', updateSize);
      video.removeEventListener('resize', updateSize);
    };
  }, [setVideoSize]);

  // Sync playback speed
  useEffect(() => {
    const video = videoRef.current;
    if (video) video.playbackRate = playbackSpeed;
  }, [playbackSpeed]);

  // The frame playback last set as the current frame. If the current frame
  // differs when playback stops, another frame was requested in the meantime
  // (for example typed in), and the video stops there.
  const playedFrameRef = useRef<number | null>(null);
  // The frame playback stopped on at the end of the window. The pause lands
  // exactly there, whatever the element's time reads.
  const stopAtRef = useRef<number | null>(null);
  /**
   * Keeps playback inside the navigable window (a frame-range sample's frames,
   * otherwise the whole video). Before the first frame, the video jumps to it;
   * at or past the last, playback stops there. Returns whether playback may
   * continue.
   */
  const keepInWindow = useCallback(
    (video: HTMLVideoElement): boolean => {
      const state = usePlaybackStore.getState();
      const frame = Math.floor(video.currentTime * fps + 1e-6);
      const first = Math.max(0, state.rangeStart);
      const end = effectiveEnd(state);
      let goOn = true;
      if (frame < first) {
        video.currentTime = (first + 0.5) / fps;
        setCurrentFrame(first);
      } else if (Number.isFinite(end) && frame >= end) {
        playedFrameRef.current = Math.min(frame, end);
        stopAtRef.current = end;
        video.pause();
        setCurrentFrame(end);
        setIsPlaying(false);
        goOn = false;
      } else {
        // Past the end of a clip, jump to the next one.
        const next = state.clips ? snapToClip(state.clips, frame, frame - 1) : frame;
        if (next !== frame) video.currentTime = (next + 0.5) / fps;
        setCurrentFrame(next);
      }
      if (goOn) playedFrameRef.current = usePlaybackStore.getState().currentFrame;
      return goOn;
    },
    [fps, setCurrentFrame, setIsPlaying],
  );

  const syncFrame = useCallback(() => {
    const step = () => {
      const video = videoRef.current;
      if (!video) return;
      // The frame on screen is the one whose interval contains currentTime, so
      // keepInWindow uses floor, as the follow-seek below does. Rounding would
      // put the counter one frame ahead of the picture for half of every frame.
      // Playback is kept inside the window (the sample's frames, or the real end
      // of the video).
      if (!keepInWindow(video)) return;
      // Keep the loop alive only while playback is intended. Checking the store's
      // isPlaying (not video.paused) means a stalled element, which stays at
      // paused === false when a seek lands in an unbuffered region, cannot leave
      // this loop pinning currentFrame to the frozen position.
      if (usePlaybackStore.getState().isPlaying) {
        rafRef.current = requestAnimationFrame(step);
      }
    };
    step();
  }, [keepInWindow]);

  // The same check on the element's timeupdate event, which keeps firing when
  // the page's animation frames are throttled (a tab in the background).
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onTime = () => {
      const state = usePlaybackStore.getState();
      if (!state.isPlaying) return;
      if (video.readyState >= HAVE_CURRENT_DATA) state.setPictureShown(true);
      keepInWindow(video);
    };
    video.addEventListener('timeupdate', onTime);
    return () => video.removeEventListener('timeupdate', onTime);
  }, [keepInWindow]);

  // Counts seeks, so that a check still running for an earlier seek stops.
  const seekGenRef = useRef(0);
  // The frame the latest seek is for. A move to another frame always starts a
  // new seek and check, even when the element's time already points at it (a
  // correction for the previous frame can leave it there). Otherwise the
  // previous check would return to its own frame and report it shown, leaving
  // the counter on one frame and the picture on the next.
  const targetRef = useRef<number | null>(null);
  // True while a check is running for the latest seek. The check controls the
  // element until it ends, because a correction can briefly show the frame
  // next to the requested one on its way back.
  const checkingRef = useRef(false);
  // Timer for the next attempt at a frame the corrections did not bring up.
  const retryRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // When the buffer was last flushed for each frame (lib/bufferHeal).
  const flushLimiterRef = useRef(makeFlushLimiter());
  useEffect(() => () => clearTimeout(retryRef.current), []);

  // The media time of the last picture the element presented, updated for
  // every picture (requestVideoFrameCallback), so that a seek after which
  // nothing new is presented is judged by the picture still on screen. During
  // playback the same callback also stops the video on a frame-range sample's
  // last frame, before the next frame can show.
  const presentedRef = useRef<number | null>(null);
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !canCheckFrames(video)) return;
    const element = video as HTMLVideoElement & Required<SeekableVideo>;
    let live = true;
    let handle = 0;
    // The previously presented frame during playback, used to measure how many
    // frames each picture advances (at 59.94 fps the player may skip one).
    let previous: number | null = null;
    let stride = 1;
    const onFrame = (_now: number, meta: { mediaTime: number }) => {
      if (!live) return;
      presentedRef.current = meta.mediaTime;
      const store = usePlaybackStore.getState();
      // Playing the kept frames of a reduced-frame-rate sample, or a video
      // reduced at upload, is a series of seeks, so each picture is treated as
      // the result of a seek and the playback steps below do not apply.
      const state =
        store.keptOnly || store.stepRate !== null ? { ...store, isPlaying: false } : store;
      // Playback started before the first picture arrived, so no seek will end
      // and mark the picture as shown. Mark it here.
      if (state.isPlaying && !state.pictureShown) state.setPictureShown(true);
      const end = effectiveEnd(state);
      const frame = presentedFrame(meta.mediaTime, fps);
      // The requested frame is on screen while a check that gave up still marks
      // it as stuck or unconfirmed: clear those flags at once, so that no error
      // is shown for a frame that is visible. The conditions (no check running,
      // the element at rest on that frame) make sure the report is about the
      // picture on screen now. Clearing the flags on a late report during a
      // correction would end the correction on the neighbouring frame, leaving
      // the picture one frame away from the counter while new shapes go on the
      // counter's frame.
      if (
        !state.isPlaying &&
        !checkingRef.current &&
        !element.seeking &&
        frame === targetRef.current &&
        Math.floor(element.currentTime * fps + 1e-6) === frame &&
        (state.frameStuck || state.frameUnconfirmed)
      ) {
        seekGenRef.current += 1;
        clearTimeout(retryRef.current);
        state.setFrameUnconfirmed(false);
        state.setFrameStuck(false);
        state.setPictureShown(true);
        setIsSeeking(false);
      }
      // How many frames each picture advances. It is measured only within a
      // clip, because the jump from one clip to the next is not a playback step
      // (counting it would end playback early or skip a clip). Until it is
      // measured, it is estimated from the playback speed on a 60 Hz screen. At
      // high speed pictures do not advance evenly, so the largest recent step
      // is used.
      const sameClip =
        !state.clips ||
        (previous !== null &&
          clipHolding(state.clips, previous) === clipHolding(state.clips, frame));
      const moved =
        previous !== null && frame > previous && sameClip
          ? frame - previous
          : Math.max(1, Math.ceil((state.playbackSpeed * fps) / 60));
      const step = state.isPlaying ? Math.max(moved, stride - 1) : 1;
      stride = step;
      previous = state.isPlaying ? frame : null;
      // Jump to the next clip while the next picture would still be in this
      // one, so that no frame between two clips is shown.
      if (state.isPlaying && state.clips && frame + step <= end && !element.seeking) {
        const next = snapToClip(state.clips, frame + step, frame);
        if (next !== frame + step) {
          previous = null;
          element.currentTime = (next + 0.5) / fps;
          playedFrameRef.current = next;
          setCurrentFrame(next);
        }
      }
      // Stop while the next picture would still be inside the sample, then
      // move exactly to its last frame. Stopping only once the last frame is
      // reached would sometimes show the frame after it.
      if (state.isPlaying && Number.isFinite(end) && frame + step > end) {
        previous = null;
        element.pause();
        playedFrameRef.current = end;
        stopAtRef.current = end;
        setCurrentFrame(end);
        setIsPlaying(false);
      }
      handle = element.requestVideoFrameCallback(onFrame);
    };
    handle = element.requestVideoFrameCallback(onFrame);
    return () => {
      live = false;
      element.cancelVideoFrameCallback?.(handle);
    };
  }, [fps, setCurrentFrame, setIsPlaying, setIsSeeking]);

  const seekToFrame = useCallback(
    (frame: number) => {
      const video = videoRef.current;
      if (!video || fps <= 0) return;
      // Clamp through the store (which respects the sample's frame window),
      // then seek the video to the clamped frame so video and store never
      // disagree.
      setCurrentFrame(frame);
      const clamped = usePlaybackStore.getState().currentFrame;
      targetRef.current = clamped;
      const generation = ++seekGenRef.current;
      checkingRef.current = false;
      clearTimeout(retryRef.current);
      usePlaybackStore.getState().setFrameStuck(false);
      if (video.readyState === HAVE_NOTHING) {
        // Nothing is loaded yet, or there is no video at all (a dataset whose
        // upload has not happened). The time is set for when the video loads,
        // and the editor does not wait for a picture that may never come (it
        // would otherwise show "Loading frame 0" forever on a sample with no
        // video). The frame is checked once the first picture has loaded
        // (loadeddata, below).
        usePlaybackStore.getState().setFrameUnconfirmed(false);
        setIsSeeking(false);
        video.currentTime = (clamped + 0.5) / fps;
        return;
      }
      setIsSeeking(true);
      if (!canCheckFrames(video)) {
        // Seek to center of frame to avoid boundary ambiguity; 'seeked' ends it.
        video.currentTime = (clamped + 0.5) / fps;
        return;
      }
      // The seek ends once the element is seen presenting the frame, because
      // 'seeked' alone can accept a picture one or two frames ahead of the
      // counter (lib/frameConfirm). A capture (propagation, fine-tune) that
      // seeks the element meanwhile also stops the check, because a correction
      // would move the video during the capture.
      const isLatest = () =>
        seekGenRef.current === generation && !usePlaybackStore.getState().capturing;
      const lastPresented = () =>
        presentedRef.current === null ? null : presentedFrame(presentedRef.current, fps);
      // Checks made since the buffer was flushed for this frame (0 if it has
      // not been flushed). The segments may still be reloading, so a frame not
      // seen yet is checked again before any error is shown, and it is never
      // treated as correct unless it is seen.
      let afterFlush = 0;
      const later = (ms: number) => {
        retryRef.current = setTimeout(() => {
          if (seekGenRef.current === generation) check();
        }, ms);
      };
      const release = () => {
        const playback = usePlaybackStore.getState();
        playback.setFrameUnconfirmed(false);
        playback.setFrameStuck(false);
        if (video.readyState >= HAVE_CURRENT_DATA) playback.setPictureShown(true);
        setIsSeeking(false);
      };
      const settle = (outcome: SeekOutcome) => {
        // A newer seek handles its own check and flags, so this result is
        // ignored.
        if (seekGenRef.current !== generation) return;
        checkingRef.current = false;
        if (outcome === 'superseded' || outcome === 'shown') return release();
        if (outcome === 'unchecked') {
          // No picture is known at all (none reported since the player
          // started, as in a browser that reports none for a paused video).
          // Unknown is not wrong, so the element decides: the seek is released
          // when its time is on the frame and it has a picture to show. If it
          // is still loading, it is checked again shortly; with nothing to
          // load, the seek is released.
          const ready = video.readyState >= HAVE_CURRENT_DATA;
          if (
            video.readyState === HAVE_NOTHING ||
            (ready && Math.floor(video.currentTime * fps + 1e-6) === clamped)
          ) {
            return release();
          }
          later(POST_FLUSH_WAIT_MS);
          return;
        }
        // The picture now on screen is the requested frame after all (a late
        // report misled the check): release without a warning.
        if (lastPresented() === clamped) return release();
        // A wrong frame was seen: mark the frame as unconfirmed.
        const playback = usePlaybackStore.getState();
        playback.setFrameUnconfirmed(true);
        if (afterFlush > 0 && afterFlush <= POST_FLUSH_CHECKS) {
          afterFlush += 1;
          later(POST_FLUSH_WAIT_MS);
          return;
        }
        const hls = hlsRef.current;
        if (hls && flushLimiterRef.current.take(clamped)) {
          // Segments appended out of order can lose a second of frames. The
          // buffer is flushed from one segment before the frame and reloaded
          // in order, and the frame is requested again.
          afterFlush = 1;
          void flushVideoFrom(hls, clamped / fps - PIECE_SECONDS).then(() => {
            if (seekGenRef.current === generation) check();
          });
          return;
        }
        // After the checks and a flush (when one was allowed), a different
        // picture is still shown: report the frame as stuck now and try again
        // shortly. Moving to another frame starts a new seek, so the notice
        // does not stay.
        playback.setFrameStuck(true);
        afterFlush = 0;
        later(FRAME_RETRY_MS);
      };
      const [first, last] = stretchAt(usePlaybackStore.getState(), clamped);
      const bounds = { first: Math.max(0, first), last };
      const check = () => {
        checkingRef.current = true;
        void seekToFrameChecked(video, clamped, fps, isLatest, {
          onWrongFrame: () => usePlaybackStore.getState().setFrameUnconfirmed(true),
          lastPresented,
          bounds,
        }).then(settle);
      };
      check();
    },
    [fps, setCurrentFrame, setIsSeeking],
  );

  const wasPlayingRef = useRef(false);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (isPlaying && stepped) {
      // The frames are shown one after another by the effect below, so the
      // element stays paused.
      wasPlayingRef.current = true;
      video.pause();
      cancelAnimationFrame(rafRef.current);
    } else if (isPlaying) {
      wasPlayingRef.current = true;
      // Play from the frame the counter shows (playing from the end of a
      // window moves it to the window's start). The follow-seek below does
      // nothing while playing, so without this the element would play from
      // wherever it was.
      const from = usePlaybackStore.getState().currentFrame;
      playedFrameRef.current = from;
      if (Math.floor(video.currentTime * fps + 1e-6) !== from) {
        video.currentTime = (from + 0.5) / fps;
      }
      video.play().catch(() => setIsPlaying(false));
      rafRef.current = requestAnimationFrame(syncFrame);
    } else {
      video.pause();
      cancelAnimationFrame(rafRef.current);
      // Paused during playback, the element stops between two frames, after
      // the last counter update, so the counter and the picture can be a frame
      // apart (a shape drawn then would go on the counter's frame while the
      // user sees the next one). Seeking to the middle of the frame on screen,
      // as every seek does, makes them agree. If a frame was requested during
      // playback (for example typed in), playback stops on that frame instead.
      if (wasPlayingRef.current) {
        const asked = usePlaybackStore.getState().currentFrame;
        const stopAt = stopAtRef.current;
        stopAtRef.current = null;
        seekToFrame(
          stopAt ??
            (asked !== playedFrameRef.current ? asked : Math.floor(video.currentTime * fps + 1e-6)),
        );
      }
      wasPlayingRef.current = false;
    }
    return () => cancelAnimationFrame(rafRef.current);
  }, [isPlaying, stepped, syncFrame, setIsPlaying, seekToFrame, fps]);

  // Playback of a sample at a reduced frame rate shows its frames one after
  // another at the video's own frame rate, as a video made of only those
  // frames would play: at normal speed, a 1 fps sample of a 30 fps video shows
  // 30 of its frames per second. A video reduced at upload plays the same way,
  // every frame at its source's rate. Each picture is waited for before the
  // next, so none is skipped; seeking is fast enough for about 40 frames per
  // second on a 1080p stream.
  useEffect(() => {
    if (!isPlaying || !stepped) return;
    let timer: ReturnType<typeof setTimeout>;
    let gone = false;
    let lastStep = performance.now();
    // Whether the picture of the last step is on screen.
    let shown = true;
    const every = () =>
      1000 /
      Math.max(1, stepRate ?? fps) /
      Math.max(0.05, usePlaybackStore.getState().playbackSpeed);
    const tick = () => {
      if (gone) return;
      const s = usePlaybackStore.getState();
      if (!s.isPlaying) return;
      const video = videoRef.current;
      const since = performance.now() - lastStep;
      // Never wait more than 2 seconds for a picture that does not come.
      const ready = (shown && !video?.seeking) || since > 2000;
      if (!ready || since < every()) {
        timer = setTimeout(tick, 4);
        return;
      }
      const next = nextShown(s);
      if (next === undefined) {
        setIsPlaying(false);
        return;
      }
      lastStep = performance.now();
      playedFrameRef.current = next;
      setCurrentFrame(next);
      seekToFrame(next);
      if (video && 'requestVideoFrameCallback' in video) {
        shown = false;
        video.requestVideoFrameCallback(() => {
          shown = true;
        });
      }
      timer = setTimeout(tick, 4);
    };
    timer = setTimeout(tick, every());
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [isPlaying, stepped, stepRate, fps, seekToFrame, setCurrentFrame, setIsPlaying]);

  // Once the first picture has loaded, check the frame that a seek requested
  // before then (it was set as the element's start time, without waiting).
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onLoaded = () => {
      const target = targetRef.current;
      if (target !== null && !usePlaybackStore.getState().isPlaying) seekToFrame(target);
    };
    video.addEventListener('loadeddata', onLoaded);
    return () => video.removeEventListener('loadeddata', onLoaded);
  }, [seekToFrame]);

  // Clear isSeeking when the video finishes seeking, where its frame cannot
  // be checked (seekToFrame clears it otherwise, once checked).
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onSeeked = () => {
      if (canCheckFrames(video)) return;
      if (video.readyState >= HAVE_CURRENT_DATA) usePlaybackStore.getState().setPictureShown(true);
      setIsSeeking(false);
    };
    video.addEventListener('seeked', onSeeked);
    return () => video.removeEventListener('seeked', onSeeked);
  }, [setIsSeeking]);

  useEffect(() => {
    const video = videoRef.current;
    // Follow the timeline whenever the user is not playing. Check the store's
    // isPlaying (the intent), not video.paused: a seek into an unbuffered region
    // can leave the element stuck at paused === false (stalled), and checking
    // that flag would block every later seek, freezing the timeline with no
    // error.
    if (!video || isPlaying) return;
    // Defensively un-stick a stalled element so the follow-seek actually takes.
    if (!video.paused) video.pause();
    // Use Math.floor so that (frame + 0.5)/fps correctly maps back to `frame`
    // (Math.round would give frame+1, causing the video to lag 1 frame behind on q/e nav).
    // Seek whenever any difference exists (>= 1 frame off).
    // Read the current frame from the store now, not the value this render
    // saw: the pause snap above changes both in the same commit, and the
    // rendered value would send the video back to the counter's old frame.
    const target = usePlaybackStore.getState().currentFrame;
    const videoFrame = Math.floor(video.currentTime * fps);
    // A new frame always gets its own seek and check, even when the element's
    // time already points at it (see targetRef). The first frame the editor
    // opens on is not a move: it is seeked only if the element is elsewhere
    // (with nothing loaded or no video, a check would wait for a picture that
    // may never come).
    const moved = targetRef.current !== null && target !== targetRef.current;
    if (moved || videoFrame !== target) {
      seekToFrame(target);
    } else {
      targetRef.current = target;
    }
  }, [currentFrame, fps, seekToFrame, isPlaying]);

  return (
    // object-fill, not object-contain: the wrapper is the annotation-space
    // rectangle (positioned by the editor from videoSize), so the frame must
    // fill it exactly. contain would letterbox again by the current rendition's
    // own aspect ratio and shift the video relative to the annotations.
    <video
      ref={videoRef}
      className="absolute inset-0 w-full h-full object-fill pointer-events-none"
      muted
      playsInline
      preload="auto"
    />
  );
}
