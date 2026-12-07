/**
 * Reads a chosen video's frame rate in the browser, before uploading it.
 *
 * The upload dialog offers to stream at a lower frame rate, and the server
 * ignores a rate at or above the source's, so offering "Reduce to 60 fps" for
 * a 30 fps video would offer a choice that does nothing. The browser does not
 * report a video's frame rate, so it is read from the file's own header,
 * through slices of the file: only a few kilobytes are read, wherever they
 * are, even in a file of many gigabytes.
 *
 * MP4 and MOV (by far the most common) store it in the video track's sample
 * table, and AVI in its main header. Any other format, or a file this code
 * cannot parse, gives null, and the dialog then offers every rate.
 */

/** A file's frame rate, and whether it varies from frame to frame. */
export interface VideoTiming {
  /** Frames per second: the steady rate, or for a varying one its average
   *  (what the stream ends up with), never its fastest stretch. */
  fps: number;
  /** The frames are not evenly spaced (a phone or screen recording). */
  variable: boolean;
}

/** Reads `length` bytes at `start` (fewer at the end of the file). */
export type ReadAt = (start: number, length: number) => Promise<DataView>;

interface Box {
  type: string;
  /** Where the box starts, and where its content starts and ends. */
  start: number;
  body: number;
  end: number;
}

// Limits on the parsing, so a damaged or hostile file cannot keep it running.
const MAX_BOXES = 4096;
const MAX_STTS_ENTRIES = 4096;

export function fourCC(view: DataView, at: number): string {
  let out = '';
  for (let i = 0; i < 4; i++) out += String.fromCharCode(view.getUint8(at + i));
  return out;
}

/** The boxes laid end to end between `from` and `to` (ISO BMFF, as in MP4 and MOV). */
export async function boxesIn(read: ReadAt, from: number, to: number): Promise<Box[]> {
  const out: Box[] = [];
  let at = from;
  while (at + 8 <= to && out.length < MAX_BOXES) {
    const head = await read(at, 16);
    if (head.byteLength < 8) break;
    let size = head.getUint32(0);
    const type = fourCC(head, 4);
    let body = at + 8;
    if (size === 1) {
      // A 64-bit size follows the type.
      if (head.byteLength < 16) break;
      size = head.getUint32(8) * 2 ** 32 + head.getUint32(12);
      body = at + 16;
    } else if (size === 0) {
      size = to - at; // to the end of the enclosing box
    }
    if (size < body - at || at + size > to) break;
    out.push({ type, start: at, body, end: at + size });
    at += size;
  }
  return out;
}

export async function child(read: ReadAt, parent: Box, type: string): Promise<Box | undefined> {
  return (await boxesIn(read, parent.body, parent.end)).find((b) => b.type === type);
}

/** The video track's frame rate from its sample table: the time scale over
 *  the duration most of its frames have, unless the durations vary, when it
 *  is their average. */
async function isoFrameRate(read: ReadAt, fileSize: number): Promise<VideoTiming | null> {
  const moov = (await boxesIn(read, 0, fileSize)).find((b) => b.type === 'moov');
  if (!moov) return null;
  for (const trak of await boxesIn(read, moov.body, moov.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = await child(read, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = await child(read, mdia, 'hdlr');
    // version and flags (4), then pre_defined, or QuickTime's component type
    // (4), then the handler: 'vide' for a video track.
    if (!hdlr || fourCC(await read(hdlr.body + 8, 4), 0) !== 'vide') continue;
    const mdhd = await child(read, mdia, 'mdhd');
    if (!mdhd) continue;
    const head = await read(mdhd.body, 24);
    // Version 1 has 64-bit creation and modification times before the scale.
    const timescale = head.getUint32(head.getUint8(0) === 1 ? 20 : 12);
    const minf = await child(read, mdia, 'minf');
    const stbl = minf && (await child(read, minf, 'stbl'));
    const stts = stbl && (await child(read, stbl, 'stts'));
    if (!stts || !timescale) continue;
    const count = Math.min((await read(stts.body + 4, 4)).getUint32(0), MAX_STTS_ENTRIES);
    const table = await read(stts.body + 8, count * 8);
    // Frames per duration: the one most frames have is the video's rate (a
    // last frame of another length, or a few dropped ones, do not count).
    const runs: [number, number][] = [];
    for (let i = 0; i + 8 <= table.byteLength; i += 8) {
      const frames = table.getUint32(i);
      const delta = table.getUint32(i + 4);
      if (delta > 0 && frames > 0) runs.push([frames, delta]);
    }
    const framesBy = new Map<number, number>();
    for (const [frames, delta] of runs) framesBy.set(delta, (framesBy.get(delta) ?? 0) + frames);
    let best = 0;
    let bestFrames = 0;
    for (const [delta, frames] of framesBy) {
      if (frames > bestFrames) [best, bestFrames] = [delta, frames];
    }
    if (best <= 0) continue;
    const steady = timescale / best;
    // A varying rate: the average frame duration differs from the most common
    // one. Going by the most common duration would show a clip averaging 23
    // fps as "60 fps" and offer "Reduce to 30 fps", which would do nothing. A
    // last frame of a different length does not count as variation.
    const last = runs[runs.length - 1];
    const body = last && last[0] === 1 && runs.length > 1 ? runs.slice(0, -1) : runs;
    const frames = body.reduce((n, [f]) => n + f, 0);
    const duration = body.reduce((n, [f, d]) => n + f * d, 0);
    const average = duration > 0 ? (timescale * frames) / duration : steady;
    if (Math.abs(average - steady) / steady > 0.02) return { fps: average, variable: true };
    return { fps: steady, variable: false };
  }
  return null;
}

/** AVI's main header: microseconds per frame, at a fixed place after
 *  RIFF....AVI LIST....hdrl avih.... */
async function aviFrameRate(read: ReadAt): Promise<VideoTiming | null> {
  const head = await read(0, 36);
  if (head.byteLength < 36) return null;
  if (fourCC(head, 0) !== 'RIFF' || fourCC(head, 8) !== 'AVI ' || fourCC(head, 24) !== 'avih') {
    return null;
  }
  const microsPerFrame = head.getUint32(32, true);
  return microsPerFrame > 0 ? { fps: 1_000_000 / microsPerFrame, variable: false } : null;
}

/** The frame rate of a video file of this size, read through `read`, or null. */
export async function frameRateFromHeader(
  read: ReadAt,
  fileSize: number,
): Promise<VideoTiming | null> {
  try {
    const timing = (await aviFrameRate(read)) ?? (await isoFrameRate(read, fileSize));
    // Anything outside what a video can be is a misread.
    const rate = timing?.fps;
    return rate != null && Number.isFinite(rate) && rate >= 0.1 && rate <= 1000 ? timing : null;
  } catch {
    return null;
  }
}

/** A picked file's frame rate, or null when it cannot be read here. */
export function readVideoFrameRate(file: Blob): Promise<VideoTiming | null> {
  const read: ReadAt = async (start, length) =>
    new DataView(await file.slice(start, start + length).arrayBuffer());
  return frameRateFromHeader(read, file.size);
}

/** The rates offered at upload for a source of this rate: only those below
 *  it (the server ignores the others), all of them when it is not known. A
 *  small tolerance keeps a 29.97 fps source from being offered 30. */
export function ratesBelow(choices: readonly number[], sourceFps: number | null): number[] {
  if (sourceFps == null) return [...choices];
  return choices.filter((r) => r < sourceFps * 0.999);
}
