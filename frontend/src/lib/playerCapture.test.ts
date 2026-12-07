import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Hls from 'hls.js';

vi.mock('./hls', () => ({
  ANNOTATION_RENDITION_HEIGHT: 720,
  pinHlsToRenditionHeight: vi.fn(),
  pinHlsToTopRendition: vi.fn(),
}));

import { usePlaybackStore } from '@/stores/editor/playbackStore';
import { pinHlsToRenditionHeight, pinHlsToTopRendition } from './hls';
import {
  endCapture,
  pinStreamForCapture,
  releaseCaptureLock,
  takeCaptureLock,
} from './playerCapture';

const hls = {} as Hls;
const video = () => ({ currentTime: 0 }) as HTMLVideoElement;

describe('playerCapture', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePlaybackStore.setState({ capturing: false, currentFrame: 10 });
  });

  it('takes and frees the controls for the flow that took them', () => {
    const lock = { current: false };
    takeCaptureLock(lock);
    expect(lock.current).toBe(true);
    expect(usePlaybackStore.getState().capturing).toBe(true);
    releaseCaptureLock(lock);
    expect(lock.current).toBe(false);
    expect(usePlaybackStore.getState().capturing).toBe(false);
  });

  it('leaves alone a lock another flow has', () => {
    usePlaybackStore.setState({ capturing: true });
    releaseCaptureLock({ current: false });
    expect(usePlaybackStore.getState().capturing).toBe(true);
  });

  it('pins the stream to the annotation rendition when there is one', () => {
    pinStreamForCapture(null);
    expect(pinHlsToRenditionHeight).not.toHaveBeenCalled();
    pinStreamForCapture(hls);
    expect(pinHlsToRenditionHeight).toHaveBeenCalledWith(hls, 720);
  });

  it('a current capture puts its playhead back and frees the controls', () => {
    const lock = { current: false };
    takeCaptureLock(lock);
    const el = video();
    endCapture({ video: el, hls, fps: 10, restoreTime: 3.25, stillCurrent: true, lock });
    expect(el.currentTime).toBe(3.25);
    expect(pinHlsToTopRendition).toHaveBeenCalledWith(hls);
    expect(usePlaybackStore.getState().capturing).toBe(false);
  });

  it('a cancelled capture moves the video to the frame the person is on', () => {
    const el = video();
    endCapture({
      video: el,
      hls,
      fps: 10,
      restoreTime: 3.25,
      stillCurrent: false,
      lock: { current: false },
    });
    expect(el.currentTime).toBe(1.05);
    expect(pinHlsToTopRendition).toHaveBeenCalledWith(hls);
  });

  it('a cancelled capture leaves the video alone while another capture has it', () => {
    usePlaybackStore.setState({ capturing: true });
    const el = video();
    endCapture({
      video: el,
      hls,
      fps: 10,
      restoreTime: 3.25,
      stillCurrent: false,
      lock: { current: false },
    });
    expect(el.currentTime).toBe(0);
    expect(pinHlsToTopRendition).not.toHaveBeenCalled();
    expect(usePlaybackStore.getState().capturing).toBe(true);
  });
});
