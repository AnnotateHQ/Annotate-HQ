import { describe, it, expect } from 'vitest';
import { videoIdentityOf, videoReplaced, videoRetimed } from './videoIdentity';
import type { Dataset } from '@/types';

const loaded = {
  id: 'd1',
  video_filename: 'take1.mp4',
  frame_count: 600,
  fps: 30,
  width: 1920,
  height: 1080,
  stream_quality: '720p',
  video_status: 'ready',
} as Dataset;

describe('videoRetimed', () => {
  const was = videoIdentityOf({ ...loaded, video_version: 'v1' });
  const now = { ...loaded, video_version: 'v1' };

  it('sees the same upload at another frame rate', () => {
    expect(videoRetimed(was, { ...now, fps: 15, frame_count: 300 })).toBe(true);
    expect(videoRetimed(videoIdentityOf(loaded), { ...loaded, fps: 15 })).toBe(true);
  });

  it('does not take another upload, or a change of something else, for one', () => {
    expect(videoRetimed(was, { ...now, fps: 15, video_version: 'v2' })).toBe(false);
    expect(videoRetimed(was, { ...now, fps: 15, video_filename: 'take2.mp4' })).toBe(false);
    expect(videoRetimed(was, { ...now, frame_count: 300 })).toBe(false);
    expect(videoRetimed(was, { ...now, fps: null })).toBe(false);
  });
});

describe('videoReplaced', () => {
  const was = videoIdentityOf(loaded);

  it('sees a new file, frame count, rate or picture size', () => {
    expect(videoReplaced(was, { ...loaded, frame_count: 300 })).toBe(true);
    expect(videoReplaced(was, { ...loaded, video_filename: 'take2.mp4' })).toBe(true);
    expect(videoReplaced(was, { ...loaded, fps: 25 })).toBe(true);
    expect(videoReplaced(was, { ...loaded, width: 1280, height: 720 })).toBe(true);
  });

  it('takes a change of streaming quality, or a run under way, for the same video', () => {
    expect(videoReplaced(was, { ...loaded })).toBe(false);
    expect(videoReplaced(was, { ...loaded, stream_quality: '1080p' })).toBe(false);
    expect(videoReplaced(was, { ...loaded, video_status: 'processing' })).toBe(false);
  });

  it('does not compare two different datasets', () => {
    expect(videoReplaced(was, { ...loaded, id: 'd2', frame_count: 1 })).toBe(false);
  });

  // A new upload of a file with the same name, size, rate and length must not
  // count as the same video.
  it('sees a new upload by its version, even when everything else matches', () => {
    const withVersion = { ...loaded, video_version: 'v1' } as Dataset;
    const before = videoIdentityOf(withVersion);
    expect(videoReplaced(before, { ...withVersion, video_version: 'v2' })).toBe(true);
    expect(videoReplaced(before, { ...withVersion })).toBe(false);
    expect(videoReplaced(before, { ...withVersion, stream_quality: '1080p' })).toBe(false);
  });

  it('compares versions only when both responses include one', () => {
    expect(videoReplaced(was, { ...loaded, video_version: 'v2' })).toBe(false);
    const withVersion = videoIdentityOf({ ...loaded, video_version: 'v1' });
    expect(videoReplaced(withVersion, { ...loaded })).toBe(false);
    expect(videoReplaced(withVersion, { ...loaded, video_version: null })).toBe(false);
  });

  // A page opened while the video was processing must not report a replaced
  // video once processing gives it a frame count.
  it('does not take values arriving for the first time for a new video', () => {
    const processing = videoIdentityOf({
      ...loaded,
      video_filename: null,
      frame_count: null,
      fps: null,
      width: null,
      height: null,
    });
    expect(videoReplaced(processing, loaded)).toBe(false);
    const halfway = videoIdentityOf({ ...loaded, frame_count: null });
    expect(videoReplaced(halfway, loaded)).toBe(false);
    expect(videoReplaced(halfway, { ...loaded, width: 640 })).toBe(true);
  });
});
