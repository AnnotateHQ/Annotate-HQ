import { describe, it, expect, vi } from 'vitest';
import { readVideoSize, serverPictureSize, storedSizeFromHeader } from './videoMeta';

// For a 1920x1080 video with slightly narrow pixels (108031:108800), the
// browser stretches the height to 1088, while the server narrows the width and
// records 1906x1080. The upload dialog must show the server's size.
describe('serverPictureSize', () => {
  it('pixels taller than wide: the stored height, the width narrowed', () => {
    expect(serverPictureSize({ width: 1920, height: 1088 }, { width: 1920, height: 1080 })).toEqual(
      { width: 1906, height: 1080 },
    );
  });

  it('pixels wider than tall: the browser and the server agree', () => {
    // 1440x1080 at 4:3, shown 1920x1080.
    expect(serverPictureSize({ width: 1920, height: 1080 }, { width: 1440, height: 1080 })).toEqual(
      { width: 1920, height: 1080 },
    );
  });

  it('square pixels: the size as it is, odd numbers included', () => {
    expect(serverPictureSize({ width: 1279, height: 721 }, { width: 1279, height: 721 })).toEqual({
      width: 1279,
      height: 721,
    });
  });

  it('a phone video stored on its side and shown upright', () => {
    expect(serverPictureSize({ width: 1080, height: 1920 }, { width: 1920, height: 1080 })).toEqual(
      { width: 1080, height: 1920 },
    );
    // The same with narrow pixels: the stored height becomes the width.
    expect(serverPictureSize({ width: 1088, height: 1920 }, { width: 1920, height: 1080 })).toEqual(
      { width: 1080, height: 1906 },
    );
  });

  it("without the stored size (not an MP4 or MOV), the browser's", () => {
    expect(serverPictureSize({ width: 1920, height: 1088 }, null)).toEqual({
      width: 1920,
      height: 1088,
    });
  });
});

// ── A tiny MP4 header, as in videoFrameRate.test.ts ──

function bytes(...parts: (Uint8Array | number[])[]): Uint8Array {
  const all = parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
const u16 = (v: number) => [(v >>> 8) & 255, v & 255];
const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
function box(type: string, ...content: (Uint8Array | number[])[]): Uint8Array {
  const body = bytes(...content);
  return bytes(u32(8 + body.length), ascii(type), body);
}

/** A track with its handler and, for a video one, a sample entry of this size. */
function trak(handler: string, width = 0, height = 0) {
  const hdlr = box('hdlr', [0, 0, 0, 0], u32(0), ascii(handler), new Array(12).fill(0));
  const entry = box('avc1', new Array(24).fill(0), u16(width), u16(height), new Array(50).fill(0));
  const stsd = box('stsd', [0, 0, 0, 0], u32(1), entry);
  return box('trak', box('mdia', hdlr, box('minf', box('stbl', stsd))));
}

function reader(file: Uint8Array) {
  return async (start: number, length: number) =>
    new DataView(file.buffer.slice(start, Math.min(start + length, file.length)));
}

describe('storedSizeFromHeader', () => {
  it("reads the video track's stored size, past a sound track", async () => {
    const file = bytes(
      box('ftyp', ascii('isom'), u32(0)),
      box('moov', trak('soun'), trak('vide', 1920, 1080)),
      box('mdat', new Array(32).fill(0)),
    );
    expect(await storedSizeFromHeader(reader(file), file.length)).toEqual({
      width: 1920,
      height: 1080,
    });
  });

  it('gives null for a file that is not an MP4 or MOV', async () => {
    const file = Uint8Array.from(ascii('RIFF....AVI LIST....hdrlavih'));
    expect(await storedSizeFromHeader(reader(file), file.length)).toBeNull();
  });
});

describe('readVideoSize', () => {
  /** jsdom decodes nothing (the video's metadata never loads) and has no
   *  object URLs, so both are replaced with stand-ins while `run` executes. */
  async function undecodable(run: () => Promise<void>) {
    const url = URL as unknown as Record<string, unknown>;
    url.createObjectURL = () => 'blob:video';
    url.revokeObjectURL = () => {};
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    try {
      await run();
    } finally {
      delete url.createObjectURL;
      delete url.revokeObjectURL;
      load.mockRestore();
    }
  }

  // When the browser cannot decode the file (HEVC in Chromium, for example),
  // the size from its header is used, so the dialog offers the same qualities
  // as in a browser that can decode it.
  it('keeps the size from an MP4 or MOV header when the browser cannot decode the file', () =>
    undecodable(async () => {
      const file = new File(
        [bytes(box('ftyp', ascii('qt  '), u32(0)), box('moov', trak('vide', 1920, 1080)))],
        'hevc_1080.mov',
      );
      expect(await readVideoSize(file, 20)).toEqual({ width: 1920, height: 1080 });
    }));

  it('gives null when neither the browser nor the header gives a size', () =>
    undecodable(async () => {
      const file = new File([Uint8Array.from(ascii('RIFF....AVI LIST....hdrlavih'))], 'a.avi');
      expect(await readVideoSize(file, 20)).toBeNull();
    }));
});
