import { describe, it, expect } from 'vitest';
import { frameRateFromHeader, ratesBelow, readVideoFrameRate } from './videoFrameRate';

// ── A tiny file builder: boxes as MP4 and MOV lay them out ──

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

const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const u32le = (v: number) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));

function box(type: string, ...content: (Uint8Array | number[])[]): Uint8Array {
  const body = bytes(...content);
  return bytes(u32(8 + body.length), ascii(type), body);
}

/** A track: its handler, time scale and frame durations (count, duration). */
function trak(handler: string, timescale: number, runs: [number, number][], version = 0) {
  const mdhd =
    version === 1
      ? box('mdhd', [1, 0, 0, 0], new Array(16).fill(0), u32(timescale), new Array(8).fill(0))
      : box('mdhd', [0, 0, 0, 0], new Array(8).fill(0), u32(timescale), u32(0));
  const hdlr = box('hdlr', [0, 0, 0, 0], u32(0), ascii(handler), new Array(12).fill(0));
  const stts = box(
    'stts',
    [0, 0, 0, 0],
    u32(runs.length),
    ...runs.map(([c, d]) => [...u32(c), ...u32(d)]),
  );
  return box('trak', box('mdia', mdhd, hdlr, box('minf', box('stbl', stts))));
}

async function rateOf(file: Uint8Array) {
  return (await readVideoFrameRate(new Blob([file])))?.fps ?? null;
}

describe('readVideoFrameRate', () => {
  it('reads an MP4 video track, past a sound track', async () => {
    const file = bytes(
      box('ftyp', ascii('isom'), u32(0)),
      box('moov', trak('soun', 48000, [[100, 1024]]), trak('vide', 30, [[300, 1]])),
      box('mdat', new Array(64).fill(0)),
    );
    expect(await rateOf(file)).toBe(30);
  });

  it('reads 29.97 fps, and goes by the duration most frames have', async () => {
    const file = bytes(
      box('ftyp', ascii('isom')),
      box(
        'moov',
        trak('vide', 30000, [
          [899, 1001],
          [1, 500],
        ]),
      ),
    );
    expect(await rateOf(file)).toBeCloseTo(29.97, 2);
  });

  it('finds the header at the end of the file, after a 64-bit sized media box', async () => {
    const payload = new Array(32).fill(7);
    // size 1: the real size follows the type, in 64 bits.
    const mdat = bytes(u32(1), ascii('mdat'), u32(0), u32(16 + payload.length), payload);
    const file = bytes(
      box('ftyp', ascii('qt  ')),
      mdat,
      box('moov', trak('vide', 600, [[50, 24]])),
    );
    expect(await rateOf(file)).toBe(25);
  });

  it('reads a version 1 time header', async () => {
    const file = bytes(box('moov', trak('vide', 60000, [[10, 1000]], 1)));
    expect(await rateOf(file)).toBe(60);
  });

  it("reads AVI's main header", async () => {
    const head = bytes(
      ascii('RIFF'),
      u32le(1000),
      ascii('AVI '),
      ascii('LIST'),
      u32le(200),
      ascii('hdrl'),
      ascii('avih'),
      u32le(56),
      u32le(40000), // microseconds per frame: 25 fps
      new Array(52).fill(0),
    );
    expect(await rateOf(head)).toBe(25);
  });

  it('returns null for a file it cannot parse', async () => {
    expect(await rateOf(Uint8Array.from(ascii('this is not a video at all')))).toBeNull();
    expect(await rateOf(new Uint8Array(0))).toBeNull();
    // A sound track alone.
    expect(await rateOf(box('moov', trak('soun', 48000, [[10, 1024]])))).toBeNull();
    // A box claiming more than the file has.
    expect(await rateOf(bytes(u32(1_000_000), ascii('moov'), [0, 0, 0, 0]))).toBeNull();
  });

  it('reads only what it needs, through slices', async () => {
    const file = bytes(box('moov', trak('vide', 30, [[3, 1]])));
    const reads: number[] = [];
    const rate = await frameRateFromHeader(async (start, length) => {
      reads.push(length);
      return new DataView(file.slice(start, start + length).buffer);
    }, file.length);
    expect(rate).toEqual({ fps: 30, variable: false });
    expect(Math.max(...reads)).toBeLessThanOrEqual(36);
  });

  // Going by the most common frame interval would show a clip averaging 23
  // fps as 60 fps and offer "Reduce to 30 fps", which would do nothing.
  it('flags a varying rate and gives its average, not its fastest stretch', async () => {
    const file = bytes(
      box(
        'moov',
        trak('vide', 600, [
          [100, 10],
          [30, 50],
          [40, 40],
          [20, 60],
        ]),
      ),
    );
    const timing = await readVideoFrameRate(new Blob([file]));
    expect(timing?.variable).toBe(true);
    // 190 frames over 1000 + 1500 + 1600 + 1200 = 5300 ticks of 1/600 s.
    expect(timing?.fps).toBeCloseTo((600 * 190) / 5300, 5);
  });

  it('takes a steady rate with a last frame of its own length as steady', async () => {
    const file = bytes(
      box(
        'moov',
        trak('vide', 30000, [
          [9, 1001],
          [1, 500],
        ]),
      ),
    );
    const timing = await readVideoFrameRate(new Blob([file]));
    expect(timing?.variable).toBe(false);
    expect(timing?.fps).toBeCloseTo(29.97, 2);
  });
});

describe('ratesBelow', () => {
  const choices = [60, 30, 25, 15];

  it('keeps only the rates below the source, all of them when it is unknown', () => {
    expect(ratesBelow(choices, 30)).toEqual([25, 15]);
    expect(ratesBelow(choices, 30000 / 1001)).toEqual([25, 15]);
    expect(ratesBelow(choices, 120)).toEqual(choices);
    expect(ratesBelow(choices, null)).toEqual(choices);
    expect(ratesBelow(choices, 10)).toEqual([]);
  });
});
