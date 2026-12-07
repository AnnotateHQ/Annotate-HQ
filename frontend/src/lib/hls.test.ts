import { describe, it, expect } from 'vitest';
import type Hls from 'hls.js';
import {
  selectLevelForHeight,
  pinHlsToRenditionHeight,
  pinHlsToTopRendition,
  ANNOTATION_RENDITION_HEIGHT,
  ownSizeChoice,
  storedSize,
  type LevelLike,
} from './hls';

// The level fixtures match real bitrate ladders. Heights come from the master
// playlist's RESOLUTION attribute, which older playlists do not have (height 0
// or undefined).
const legacy: LevelLike[] = [
  { bitrate: 800_000 }, // 360p, no RESOLUTION written
  { bitrate: 2_800_000 }, // 720p, no RESOLUTION written
];

const with1080: LevelLike[] = [
  { bitrate: 800_000, height: 360 },
  { bitrate: 2_800_000, height: 720 },
  { bitrate: 5_000_000, height: 1080 },
];

const with2160: LevelLike[] = [
  { bitrate: 800_000, height: 360 },
  { bitrate: 2_800_000, height: 720 },
  { bitrate: 16_000_000, height: 2160 },
];

describe('selectLevelForHeight', () => {
  it('returns -1 for no levels', () => {
    expect(selectLevelForHeight([], 720)).toBe(-1);
  });

  it('picks the exact annotation rung when present', () => {
    expect(selectLevelForHeight(with1080, ANNOTATION_RENDITION_HEIGHT)).toBe(1);
    expect(selectLevelForHeight(with2160, ANNOTATION_RENDITION_HEIGHT)).toBe(1);
  });

  it('never picks a taller view-only rung for the annotation space', () => {
    // The key property: on a 1080p or 2160p dataset the capture instance must
    // land on 720, not on the top rung, because training pairs are in 720 space.
    const idx1080 = selectLevelForHeight(with1080, 720);
    const idx2160 = selectLevelForHeight(with2160, 720);
    expect(with1080[idx1080]!.height).toBe(720);
    expect(with2160[idx2160]!.height).toBe(720);
  });

  it('falls back to max bitrate when no level has height info (legacy)', () => {
    // This is safe because older ladders top out at the 720 rung, which also has
    // the highest bitrate.
    expect(selectLevelForHeight(legacy, 720)).toBe(1);
  });

  it('picks the tallest level at-or-below the target', () => {
    expect(selectLevelForHeight(with1080, 900)).toBe(1); // 720, not 1080
    expect(selectLevelForHeight(with1080, 1080)).toBe(2);
  });

  it('picks the smallest overshoot when everything is taller', () => {
    const tallOnly: LevelLike[] = [
      { bitrate: 5_000_000, height: 1080 },
      { bitrate: 16_000_000, height: 2160 },
    ];
    expect(selectLevelForHeight(tallOnly, 720)).toBe(0);
  });

  it('breaks height ties by higher bitrate', () => {
    const dup: LevelLike[] = [
      { bitrate: 1_000_000, height: 720 },
      { bitrate: 2_800_000, height: 720 },
    ];
    expect(selectLevelForHeight(dup, 720)).toBe(1);
  });

  it('ignores levels with zero/undefined height when others have it', () => {
    const mixed: LevelLike[] = [
      { bitrate: 9_999_999 }, // unknown height and a huge bitrate: must not be picked
      { bitrate: 2_800_000, height: 720 },
    ];
    expect(selectLevelForHeight(mixed, 720)).toBe(1);
  });
});

describe('pinning a level', () => {
  // A stand-in for hls.js: setting currentLevel empties the buffer.
  function fakeHls(showing: number) {
    const hls = {
      levels: [
        { bitrate: 1_000, height: 360 },
        { bitrate: 3_000, height: 720 },
      ],
      flushes: 0,
      loadLevel: -1,
      _current: showing,
      get currentLevel() {
        return this._current;
      },
      set currentLevel(level: number) {
        this._current = level;
        this.flushes += 1;
      },
    };
    return hls;
  }

  it('keeps the buffer when the level asked for is already showing', () => {
    const hls = fakeHls(1);
    pinHlsToRenditionHeight(hls as unknown as Hls, 720);
    pinHlsToTopRendition(hls as unknown as Hls);
    expect(hls.flushes).toBe(0);
    expect(hls.loadLevel).toBe(1);
  });

  it('switches at once to a level not showing', () => {
    const hls = fakeHls(0);
    pinHlsToRenditionHeight(hls as unknown as Hls, 720);
    expect(hls.flushes).toBe(1);
    expect(hls.currentLevel).toBe(1);
  });
});

// The same sizes as the server's coordinate_space (test_export_coordinates.py).
describe('storedSize', () => {
  it.each([
    [3840, 2160, 1280],
    [1920, 1080, 1280],
    [640, 480, 960],
    [1001, 720, 1002],
    [1080, 1920, 406],
  ])('stores %ix%i at a width of %i, 720 high', (w, h, width) => {
    expect(storedSize(w, h)).toEqual({ width, height: 720 });
  });

  it('is null while the size is not known', () => {
    expect(storedSize(null, null)).toBeNull();
    expect(storedSize(1920, 0)).toBeNull();
  });
});

describe('ownSizeChoice', () => {
  it("offers a video's own size when it is not the stored one", () => {
    expect(ownSizeChoice({ width: 1920, height: 1080, media_kind: 'video' })).toEqual({
      own: { width: 1920, height: 1080 },
      stored: { width: 1280, height: 720 },
    });
  });

  it('offers nothing for a video of the stored size, a CT scan, or an unknown size', () => {
    expect(ownSizeChoice({ width: 1280, height: 720, media_kind: 'video' })).toBeNull();
    expect(ownSizeChoice({ width: 512, height: 512, media_kind: 'ct' })).toBeNull();
    expect(ownSizeChoice({ width: null, height: null })).toBeNull();
  });
});
