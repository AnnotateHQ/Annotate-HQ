import { useEffect, useState } from 'react';
import { usePlaybackStore } from '../../stores/editor';

/** How long a seek may take before the frame counts as still loading. Most
 *  seeks finish well within this time, so stepping through frames (or keeping
 *  a tagging key pressed) is not interrupted; only a stalled load is. */
const STALL_AFTER_MS = 300;
/** How often a stalled load is checked again while it lasts. */
const RECHECK_MS = 500;

/**
 * Returns the frame the video is still loading, or null once the video shows
 * it.
 *
 * The frame counter, the object list and the canvas move to a new frame at
 * once, but the picture changes only when the video has loaded the frame.
 * Usually that takes a moment, but a stalled load (an expired token being
 * retried for half a minute, a slow network) can leave the old picture on
 * screen while a box drawn on it would be saved on the new frame. The editor
 * blocks drawing while this returns a frame.
 *
 * The state is read from the video element itself as well as from the seeking
 * flag, so a missed "seeked" event cannot keep the editor blocked once the
 * frame is shown. When the picture is known to show a different frame from
 * the counter (frameUnconfirmed), drawing is blocked at once, until that is
 * corrected.
 */
export function useFrameLoading(): number | null {
  const isSeeking = usePlaybackStore((s) => s.isSeeking);
  const unconfirmed = usePlaybackStore((s) => s.frameUnconfirmed);
  const [stalled, setStalled] = useState(false);
  // The frame requested now, not the one the stall began on, which may have
  // been passed since. It is only subscribed to while stalled, so the caller
  // does not re-render on every frame during playback.
  const stalledFrame = usePlaybackStore((s) => (stalled ? s.currentFrame : null));
  // A wrong picture blocks at once; a seek that has ended unblocks at once.
  if (unconfirmed && !stalled) setStalled(true);
  if (!unconfirmed && !isSeeking && stalled) setStalled(false);
  // A seek that lasts is checked on the video element after a moment, then again while it lasts.
  useEffect(() => {
    if (unconfirmed || !isSeeking) return;
    const check = () => {
      const { videoElement: video } = usePlaybackStore.getState();
      // HAVE_CURRENT_DATA (2): the frame at the playhead can be shown.
      setStalled(!!video && (video.seeking || video.readyState < 2));
      timer = setTimeout(check, RECHECK_MS);
    };
    let timer = setTimeout(check, STALL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [isSeeking, unconfirmed]);
  return stalledFrame;
}
