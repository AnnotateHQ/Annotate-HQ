import { boxesIn, child, fourCC, type ReadAt } from './videoFrameRate';

interface Size {
  width: number;
  height: number;
}

/**
 * Reads a chosen video's resolution in the browser, before uploading it.
 *
 * The upload flow asks whether to keep the source resolution or stream
 * something smaller, and that question only makes sense once the source size
 * is known. The browser can read it from the file's metadata alone, instantly
 * and with no bytes sent, so the user is asked before a multi-gigabyte upload
 * rather than after it.
 *
 * A file the browser cannot decode (HEVC in Chromium, for example) still has
 * its size in an MP4 or MOV header, and that size is returned, so the same
 * file is offered the same qualities in every browser. Returns null when
 * neither gives a size (an MKV or AVI the browser cannot decode). Callers
 * treat that as "unknown" rather than failing the upload.
 *
 * The size returned is the one the server records after processing. For a
 * video with non-square pixels the browser stretches the height (a 1920x1080
 * video reads as 1920x1088) where the server narrows the width (1906x1080), so
 * the browser's size alone would make the dialog call a 1080p video "1088p".
 */
export async function readVideoSize(file: File, timeoutMs = 10_000): Promise<Size | null> {
  const [shown, stored] = await Promise.all([
    shownVideoSize(file, timeoutMs),
    storedSizeFromHeader(
      async (start, length) => new DataView(await file.slice(start, start + length).arrayBuffer()),
      file.size,
    ),
  ]);
  return shown ? serverPictureSize(shown, stored) : stored;
}

/**
 * The stored picture size of an MP4 or MOV file's video track: the width and
 * height of its first sample entry, before any pixel shape or rotation. Null
 * for any other file, or for a file this code cannot parse.
 */
export async function storedSizeFromHeader(read: ReadAt, fileSize: number): Promise<Size | null> {
  try {
    const moov = (await boxesIn(read, 0, fileSize)).find((b) => b.type === 'moov');
    if (!moov) return null;
    for (const trak of await boxesIn(read, moov.body, moov.end)) {
      if (trak.type !== 'trak') continue;
      const mdia = await child(read, trak, 'mdia');
      const hdlr = mdia && (await child(read, mdia, 'hdlr'));
      // As for the frame rate: 'vide' is the video track's handler.
      if (!mdia || !hdlr || fourCC(await read(hdlr.body + 8, 4), 0) !== 'vide') continue;
      const minf = await child(read, mdia, 'minf');
      const stbl = minf && (await child(read, minf, 'stbl'));
      const stsd = stbl && (await child(read, stbl, 'stsd'));
      if (!stsd) return null;
      // Version and flags (4) and the entry count (4), then the first entry:
      // its box header (8) and 24 bytes of other fields before the width and
      // the height, 16 bits each.
      const view = await read(stsd.body + 8 + 8 + 24, 4);
      if (view.byteLength < 4) return null;
      const width = view.getUint16(0);
      const height = view.getUint16(2);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The size the server records for a video the browser shows at `shown` and
 * that stores its pictures at `stored`. The server keeps the stored height and
 * gives the width the picture's shape (rounded to an even number), then turns
 * a phone's portrait video upright; the browser, for pixels taller than wide,
 * keeps the width and stretches the height instead. With square pixels the two
 * agree. Without the stored size (not an MP4 or MOV), the browser's size is
 * returned.
 */
export function serverPictureSize(shown: Size, stored: Size | null): Size {
  if (!stored) return shown;
  // Turned upright for display: the stored picture is the other way round.
  const turned = shown.width > shown.height !== stored.width > stored.height;
  const upright = turned ? { width: stored.height, height: stored.width } : stored;
  if (upright.width === shown.width && upright.height === shown.height) return shown;
  const even = (v: number) => Math.max(2, 2 * Math.round(v / 2));
  const shape = shown.width / shown.height;
  return turned
    ? { width: upright.width, height: even(upright.width / shape) }
    : { width: even(upright.height * shape), height: upright.height };
}

/** The size the browser shows the video at, from its metadata. */
function shownVideoSize(file: File, timeoutMs: number): Promise<Size | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    let settled = false;

    const finish = (result: Size | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      resolve(result);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    video.preload = 'metadata';
    video.muted = true;
    video.onloadedmetadata = () =>
      finish(
        video.videoWidth > 0 && video.videoHeight > 0
          ? { width: video.videoWidth, height: video.videoHeight }
          : null,
      );
    video.onerror = () => finish(null);
    video.src = url;
  });
}
