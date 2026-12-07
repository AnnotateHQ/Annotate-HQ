import type { Dataset } from '@/types';

/** What makes a dataset's video the one the editor loaded: its file, and the
 *  frames annotations are keyed to. */
export type VideoIdentity = Pick<
  Dataset,
  'id' | 'video_filename' | 'frame_count' | 'fps' | 'width' | 'height' | 'video_version'
>;

/** How the video under a page's loaded work changed: a first video arrived
 *  (the work had no video under it), the video was replaced, or the same video
 *  was moved to another frame rate. */
export type VideoChange = 'arrived' | 'replaced' | 'retimed';

export function videoIdentityOf(d: Dataset): VideoIdentity {
  return {
    id: d.id,
    video_filename: d.video_filename,
    frame_count: d.frame_count,
    fps: d.fps,
    width: d.width,
    height: d.height,
    video_version: d.video_version,
  };
}

/**
 * Whether the dataset's video is no longer the one the page loaded: another
 * upload, another file, another frame count or rate, or another picture size.
 * A change of streaming quality changes none of these, and is not a
 * replacement.
 *
 * An editor left open over a replaced video would keep playing the old one,
 * have every save refused for frames "outside this sample", and get a save
 * accepted when all its shapes fall on frames both videos have, which puts the
 * shapes on different pictures. The upload's version detects a new file that
 * matches the old one in name, size, rate and length. It is compared only when
 * both responses include one, so a response from a server that does not send
 * it raises no false alarm.
 */
export function videoReplaced(loaded: VideoIdentity, now: Dataset): boolean {
  if (loaded.id !== now.id) return false;
  const current = videoIdentityOf(now);
  if (loaded.video_version && current.video_version) {
    if (loaded.video_version !== current.video_version) return true;
  }
  // Only a known value changing to another counts: a page opened while the
  // video was still processing has no frame count yet, and must not report a
  // replaced video once processing ends.
  return (['video_filename', 'frame_count', 'fps', 'width', 'height'] as const).some(
    (k) => loaded[k] != null && current[k] != null && loaded[k] !== current[k],
  );
}

/** Whether it is still the same upload at another frame rate: a re-timing run
 *  moved its frames, but the video was not replaced. */
export function videoRetimed(loaded: VideoIdentity, now: Dataset): boolean {
  const current = videoIdentityOf(now);
  const sameUpload =
    loaded.video_filename === current.video_filename &&
    (!loaded.video_version ||
      !current.video_version ||
      loaded.video_version === current.video_version);
  return sameUpload && loaded.fps != null && current.fps != null && loaded.fps !== current.fps;
}
