import type Hls from 'hls.js';
import { currentAccessToken } from '../api/refreshAuth';

/**
 * Height of the annotation coordinate space, which is the 720p base
 * rendition. Stored annotation geometry is in this rendition's pixel space
 * (the backend's export_service uses the same constant). Datasets may add
 * TALLER view-only renditions (1080p or 2160p), but annotations are always
 * drawn in this space, so capture code must pin to this rendition (or rescale
 * into it), never to the viewing rendition.
 */
export const ANNOTATION_RENDITION_HEIGHT = 720;

/** The size shapes are stored at for a video or scan of `width` by `height`:
 *  720 pixels high, with the width the server's transcode gives (ffmpeg's
 *  scale=-2: half the width rounded to the nearest integer, then doubled, so
 *  a portrait 1080x1920 source becomes 406 wide). Null while the size is not
 *  known. */
export function storedSize(
  width: number | null | undefined,
  height: number | null | undefined,
): { width: number; height: number } | null {
  if (!width || !height) return null;
  const h = ANNOTATION_RENDITION_HEIGHT;
  return { width: 2 * Math.floor((h * width + height) / (2 * height)), height: h };
}

/** For a video whose own size is not the size its shapes are stored at: both
 *  sizes, so an export can be offered at the video's own size. Null for a CT
 *  scan, a video of the stored size, or a size not known yet. */
export function ownSizeChoice(dataset: {
  width?: number | null;
  height?: number | null;
  media_kind?: string;
}): { own: { width: number; height: number }; stored: { width: number; height: number } } | null {
  if (dataset.media_kind === 'ct') return null;
  const stored = storedSize(dataset.width, dataset.height);
  if (!stored || !dataset.width || !dataset.height) return null;
  if (dataset.width === stored.width && dataset.height === stored.height) return null;
  return { own: { width: dataset.width, height: dataset.height }, stored };
}

/** The part of hls.js's Level that the selection logic needs (height is 0 or
 *  undefined when the master playlist has no RESOLUTION attribute). */
export interface LevelLike {
  bitrate: number;
  height?: number;
}

/**
 * Locks an hls.js instance to its highest-bitrate rendition and disables
 * adaptive switching. The EDITOR's player uses this so the user sees the
 * tallest rendition the dataset offers. The annotation space stays 720p,
 * because VideoPlayer clamps videoSize and every capture rescales with
 * drawImage.
 */
export function pinHlsToTopRendition(hls: Hls): void {
  if (hls.levels.length === 0) return;
  const top = hls.levels.reduce(
    (best, lvl, i, arr) => (lvl.bitrate > arr[best]!.bitrate ? i : best),
    0,
  );
  pinLevel(hls, top);
}

/**
 * Pins hls.js to one level. Setting ``currentLevel`` empties the whole buffer
 * even when that level is already showing, so every capture, and the return
 * to viewing after it, would fetch each segment again. Under load that can
 * take about 10 s per segment, longer than a seek's timeout, and training
 * could not start. When the level is already showing, only ``loadLevel`` is
 * set, which applies to the segments loaded next.
 */
function pinLevel(hls: Hls, level: number): void {
  if (hls.currentLevel === level) hls.loadLevel = level;
  else hls.currentLevel = level;
}

/**
 * Index of the level whose height best matches ``targetHeight``:
 * - the tallest level at-or-below the target (ties → higher bitrate), else
 * - the shortest level above it, else
 * - when no level has a height (older playlists without RESOLUTION), the
 *   highest-bitrate level, which is safe because those ladders top out at 720.
 * Returns -1 for an empty level list. Pure, for unit tests.
 */
export function selectLevelForHeight(levels: LevelLike[], targetHeight: number): number {
  if (levels.length === 0) return -1;
  let atOrBelow = -1;
  let above = -1;
  let anyHeight = false;
  for (let i = 0; i < levels.length; i++) {
    // i is within bounds, and atOrBelow and above only ever contain valid indexes.
    const lvl = levels[i]!;
    const h = lvl.height ?? 0;
    if (h <= 0) continue;
    anyHeight = true;
    if (h <= targetHeight) {
      const best = atOrBelow >= 0 ? levels[atOrBelow]! : null;
      if (!best || h > (best.height ?? 0) || (h === best.height && lvl.bitrate > best.bitrate)) {
        atOrBelow = i;
      }
    } else if (above < 0 || h < (levels[above]!.height ?? 0)) {
      above = i;
    }
  }
  if (!anyHeight) {
    return levels.reduce((best, lvl, i, arr) => (lvl.bitrate > arr[best]!.bitrate ? i : best), 0);
  }
  return atOrBelow >= 0 ? atOrBelow : above;
}

/**
 * Pins an hls.js instance to the rendition nearest ``targetHeight`` and
 * disables adaptive switching. Off-screen CAPTURE instances (fine-tune
 * training frames) use this because they treat el.videoWidth as their
 * coordinate space: they must load the 720p annotation rendition even when the
 * dataset streams a taller view-only one.
 */
export function pinHlsToRenditionHeight(hls: Hls, targetHeight: number): void {
  const idx = selectLevelForHeight(hls.levels, targetHeight);
  if (idx >= 0) pinLevel(hls, idx);
}

/** How many seconds before expiry a token is renewed ahead of a playlist or
 *  segment request. hls.js requests pieces well before they play. */
const HLS_RENEW_MARGIN_S = 30;

/**
 * hls.js `xhrSetup`: sends every playlist and segment request with the
 * session's access token, renewed first when it is about to expire.
 * Otherwise hls.js would retry a piece with an expired token for half a
 * minute while the picture stays frozen.
 */
export async function authorizeHlsRequest(xhr: XMLHttpRequest, url: string): Promise<void> {
  const token = await currentAccessToken(HLS_RENEW_MARGIN_S);
  // A header can only be set on an opened request; hls.js opens it itself
  // only after a first attempt here has failed.
  if (!xhr.readyState) xhr.open('GET', url, true);
  if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
}
