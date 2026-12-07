import type Hls from 'hls.js';
import { usePlaybackStore } from '@/stores/editor/playbackStore';
import { ANNOTATION_RENDITION_HEIGHT, pinHlsToRenditionHeight, pinHlsToTopRendition } from './hls';

/**
 * Helpers for a flow that captures pictures from the editor's own player
 * (propagation, fine-tune training). While it captures, the frame and play
 * controls are locked (playbackStore `capturing`): the capture moves the video
 * element itself, and a key press or click that moved it in between would send
 * one frame's picture under another frame's number.
 */

/** Whether this flow has the player's capture lock. A `useRef(false)` serves as one. */
export interface CaptureLock {
  current: boolean;
}

/** Takes the player's controls for this flow's capture. */
export function takeCaptureLock(lock: CaptureLock): void {
  usePlaybackStore.getState().setCapturing(true);
  lock.current = true;
}

/** Frees the player's controls if this flow has them; another flow's capture keeps its lock. */
export function releaseCaptureLock(lock: CaptureLock): void {
  if (lock.current) usePlaybackStore.getState().setCapturing(false);
  lock.current = false;
}

/**
 * Pins the stream to the annotation rendition for a capture's seeks: a taller
 * view-only rendition would pull several times the bytes per segment and trip
 * the seek timeouts on a slow link, and captures are scaled to the annotation
 * size anyway.
 */
export function pinStreamForCapture(hls: Hls | null): void {
  if (hls) pinHlsToRenditionHeight(hls, ANNOTATION_RENDITION_HEIGHT);
}

interface CaptureEnd {
  video: HTMLVideoElement;
  hls: Hls | null;
  fps: number;
  /** Where the playhead goes back to when the capture is still the current one. */
  restoreTime: number;
  /** Whether the run that captured is still the current one (not cancelled or left). */
  stillCurrent: boolean;
  lock: CaptureLock;
}

/**
 * Ends a capture. It runs on every exit path, so that an error never leaves the
 * person on a distant frame at the capture rendition. A current capture
 * restores the viewing rendition and the playhead and frees the controls. A
 * capture cancelled meanwhile has already freed the controls, so the video only
 * moves to the frame the person is on now, unless another capture has taken the
 * controls since.
 */
export function endCapture({ video, hls, fps, restoreTime, stillCurrent, lock }: CaptureEnd): void {
  if (stillCurrent) {
    if (hls) pinHlsToTopRendition(hls);
    video.currentTime = restoreTime;
    releaseCaptureLock(lock);
    return;
  }
  const pb = usePlaybackStore.getState();
  if (!pb.capturing) {
    if (hls) pinHlsToTopRendition(hls);
    video.currentTime = (pb.currentFrame + 0.5) / fps;
  }
}
