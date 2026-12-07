import type { StreamQuality } from '@/api/media';

/**
 * Streaming-quality choices, shared by the upload prompt and the dataset's
 * quality setting.
 *
 * A dataset's "quality" is the ceiling of its streaming ladder. The transcoder
 * always produces the 360p + 720p rungs (720p is the annotation coordinate
 * space) and adds at most one taller rung, which it skips when the source is
 * shorter, since video is never upscaled. So the only real decision is whether
 * to keep the source's own resolution or stream something smaller.
 */

/** Minimum source short side a rung needs, mirroring the backend ladder's
 *  gate (build_hls_ladder, given media_service._short_side). */
const MIN_SOURCE_HEIGHT: Record<StreamQuality, number> = {
  '720p': 0,
  '1080p': 1080,
  '2160p': 2160,
};

export const QUALITY_LABELS: Record<StreamQuality, string> = {
  '720p': '720p',
  '1080p': '1080p',
  '2160p': '4K',
};

/** Ordered low → high, matching the ladder. */
const ALL_QUALITIES: StreamQuality[] = ['720p', '1080p', '2160p'];

/** The side of the picture that gives its quality name: the shorter one, as
 *  the server computes it (a 1080x1920 phone video is a 1080p source), or the
 *  height when the width is not known. */
function shortSide(height: number, width: number | null | undefined): number {
  return width && width > 0 ? Math.min(width, height) : height;
}

/**
 * The qualities a source of this size can actually be streamed at: 720p
 * always, plus every taller rung its short side can fill. The short side is
 * used rather than the height because a 720x1280 portrait video is a 720p
 * source, and the server builds no 1080p stream for it. An unknown height (the
 * browser could not read it) gives 720p only, since the backend would silently
 * drop a rung the source cannot fill.
 */
export function qualitiesFor(
  height: number | null | undefined,
  width?: number | null,
): StreamQuality[] {
  if (height == null || height <= 0) return ['720p'];
  const side = shortSide(height, width);
  return ALL_QUALITIES.filter((q) => side >= MIN_SOURCE_HEIGHT[q]);
}

/**
 * The quality asked for to keep a source whose size the browser could not
 * read (an MKV or WebM it cannot decode, an AVI anywhere) at its own
 * resolution: the server, which reads the size, makes the tallest stream the
 * source can fill and no taller (build_hls_ladder), and records that one.
 */
export const KEEP_ORIGINAL: StreamQuality = '2160p';

/** The quality that keeps a source at its own resolution (its tallest rung). */
export function nativeQuality(
  height: number | null | undefined,
  width?: number | null,
): StreamQuality {
  const options = qualitiesFor(height, width);
  return options[options.length - 1] ?? '720p';
}

/** The height each quality's stream has. */
const QUALITY_HEIGHT: Record<StreamQuality, number> = {
  '720p': 720,
  '1080p': 1080,
  '2160p': 2160,
};

/** ffmpeg's scale=-2 arithmetic (the backend's _even_scaled_width): the other
 *  side of a picture scaled to `side`, keeping its shape, made even. */
function evenScaled(side: number, along: number, across: number): number {
  return 2 * Math.floor((side * along + across) / (2 * across));
}

/**
 * The size of the picture a quality streams at, as the backend builds it
 * (media_service.rung_size). The 720p stream is 720 high whatever the shape,
 * since it is the annotation space: for a 1080x1920 phone video it is 406x720.
 * A taller, view-only stream is named by its short side, like the source: the
 * same video's 1080p stream is 1080x1920, its own size.
 */
export function streamSize(
  q: StreamQuality,
  sourceWidth: number,
  sourceHeight: number,
): { width: number; height: number } {
  const side = QUALITY_HEIGHT[q];
  if (q !== '720p' && sourceHeight > sourceWidth) {
    return { width: side, height: evenScaled(side, sourceHeight, sourceWidth) };
  }
  return { width: evenScaled(side, sourceWidth, sourceHeight), height: side };
}

/** What a landscape picture of this height is called: "4K", "1440p". */
function heightName(height: number): string {
  return height === 2160 ? '4K' : `${height}p`;
}

/**
 * The label of a quality choice, relative to the source. "Original" appears
 * only for a stream that keeps the picture as it is. When the source is taller
 * than every stream, the tallest stream is labelled as the highest available
 * and the label names the original (a 2560x1440 video gets "1080p, the highest
 * stream available (the original is 1440p)"). A portrait video's choices are
 * named by their picture size, since "1080p" reads as 1920x1080 while its 720p
 * stream is 406x720.
 */
export function qualityChoiceLabel(
  q: StreamQuality,
  sourceHeight: number | null | undefined,
  sourceWidth?: number | null,
): string {
  const top = q === nativeQuality(sourceHeight, sourceWidth);
  if (sourceWidth && sourceHeight && sourceHeight > sourceWidth) {
    const size = streamSize(q, sourceWidth, sourceHeight);
    const name = `${size.width}×${size.height}`;
    if (size.width === sourceWidth && size.height === sourceHeight) {
      return `Keep ${name} (original)`;
    }
    return top
      ? `${name}, the highest stream available (the original is ${sourceWidth}×${sourceHeight})`
      : `Reduce to ${name}`;
  }
  if (QUALITY_HEIGHT[q] === sourceHeight) return `Keep ${QUALITY_LABELS[q]} (original)`;
  return top && sourceHeight
    ? `${QUALITY_LABELS[q]}, the highest stream available (the original is ${heightName(sourceHeight)})`
    : `Reduce to ${QUALITY_LABELS[q]}`;
}

/**
 * The note shown in place of the quality choices for a video with only one
 * stream, giving the size it streams at. That size can differ from the
 * source's: a 720x1280 phone video streams at 406x720.
 */
export function singleStreamNote(
  sourceHeight: number | null | undefined,
  sourceWidth: number | null | undefined,
): string {
  if (!sourceHeight || !sourceWidth) {
    return 'This video streams at the standard 720p, the annotation stream. No other quality exists for it.';
  }
  const { width, height } = streamSize('720p', sourceWidth, sourceHeight);
  const name = `${width}×${height}`;
  if (width === sourceWidth && height === sourceHeight) {
    return `This video streams at its original resolution, ${name}, the annotation stream. No other quality exists for it.`;
  }
  return (
    `This video streams at ${name}, the annotation stream. No higher quality exists for it: ` +
    'a taller stream needs a picture at least 1080 pixels on its shorter side.'
  );
}

/* ── Frame rate ─────────────────────────────────────────────────────────────
 * The same shape of decision as resolution: keep what the source has, or run
 * the stream slower to save space. Never faster, since that would invent frames.
 *
 * Unlike resolution, this is an upload-time decision only. Annotations and
 * sampled frame sets are both stored as frame numbers, so re-timing a video
 * moves every one of them onto a different frame; there is deliberately no way
 * to change it once a dataset exists. */

/** Reductions offered at upload, high → low. The backend ignores any rate at or
 *  above the source, so the dialog offers only those below the rate it reads
 *  from the file (videoFrameRate), all of them when it cannot read one. */
export const FRAME_RATE_CHOICES = [60, 30, 25, 15, 10, 5, 2, 1];

export function formatFps(fps: number | null | undefined): string {
  if (fps == null) return '–';
  // 59.94 reads better as 59.94; 30.0 as 30.
  return Number.isInteger(fps)
    ? `${fps}`
    : `${fps.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}`;
}
