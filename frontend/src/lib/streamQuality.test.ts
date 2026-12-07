import { describe, it, expect } from 'vitest';
import {
  formatFps,
  nativeQuality,
  qualitiesFor,
  qualityChoiceLabel,
  streamSize,
} from './streamQuality';

describe('streamSize', () => {
  it('scales to the quality height, the width following the picture', () => {
    expect(streamSize('1080p', 1920, 1080)).toEqual({ width: 1920, height: 1080 });
    // The backend's _even_scaled_width: 720 x 1080/1920 = 405, made even
    // the way ffmpeg rounds.
    expect(streamSize('720p', 1080, 1920)).toEqual({ width: 406, height: 720 });
  });

  // As media_service.rung_size builds them: a view-only rung of a portrait
  // video is named by its short side, not scaled by its height (608x1080).
  it("names a portrait video's taller streams by the short side", () => {
    expect(streamSize('1080p', 1080, 1920)).toEqual({ width: 1080, height: 1920 });
    expect(streamSize('1080p', 1440, 2560)).toEqual({ width: 1080, height: 1920 });
    expect(streamSize('2160p', 2160, 3840)).toEqual({ width: 2160, height: 3840 });
  });
});

describe('qualitiesFor', () => {
  // A 720x1280 video must not be offered "608x1080", which the server does not build.
  it('offers what the short side can fill, as the server builds it', () => {
    expect(qualitiesFor(1280, 720)).toEqual(['720p']);
    expect(nativeQuality(1280, 720)).toBe('720p');
    expect(qualitiesFor(1920, 1080)).toEqual(['720p', '1080p']);
    expect(qualitiesFor(3840, 2160)).toEqual(['720p', '1080p', '2160p']);
    expect(qualitiesFor(1080, 1920)).toEqual(['720p', '1080p']);
    expect(qualitiesFor(1440)).toEqual(['720p', '1080p']);
    expect(qualitiesFor(null)).toEqual(['720p']);
  });
});

/**
 * "Original" appears only for a stream that keeps the picture as it is, so a
 * 2560x1440 video is not offered "Keep 1080p (original)".
 */
describe('qualityChoiceLabel', () => {
  it('keeps a landscape original whose height a stream has', () => {
    expect(qualityChoiceLabel('1080p', 1080, 1920)).toBe('Keep 1080p (original)');
    expect(qualityChoiceLabel('2160p', 2160, 3840)).toBe('Keep 4K (original)');
    expect(qualityChoiceLabel('720p', 2160, 3840)).toBe('Reduce to 720p');
  });

  it('labels the top stream as the highest available when the original is taller', () => {
    expect(qualitiesFor(1440, 2560)).toEqual(['720p', '1080p']);
    expect(qualityChoiceLabel('1080p', 1440, 2560)).toBe(
      '1080p, the highest stream available (the original is 1440p)',
    );
    expect(qualityChoiceLabel('720p', 1440, 2560)).toBe('Reduce to 720p');
    expect(qualityChoiceLabel('2160p', 2880, 5120)).toBe(
      '4K, the highest stream available (the original is 2880p)',
    );
  });

  it('names a portrait video by the pictures its streams give', () => {
    expect(qualityChoiceLabel('1080p', 1920, 1080)).toBe('Keep 1080×1920 (original)');
    expect(qualityChoiceLabel('720p', 1920, 1080)).toBe('Reduce to 406×720');
    expect(qualityChoiceLabel('1080p', 2560, 1440)).toBe(
      '1080×1920, the highest stream available (the original is 1440×2560)',
    );
    // A 720x1280 video has no taller stream, so its 720p stream is the highest.
    expect(qualityChoiceLabel('720p', 1280, 720)).toBe(
      '406×720, the highest stream available (the original is 720×1280)',
    );
  });

  it('labels by height when only the height is known', () => {
    expect(qualityChoiceLabel('1080p', 1080)).toBe('Keep 1080p (original)');
    expect(qualityChoiceLabel('720p', 1080)).toBe('Reduce to 720p');
  });
});

describe('formatFps', () => {
  // The server stores a rate exactly (29.97002997002997, not 29.97), so
  // printing it unformatted would show every digit.
  it('prints an exact rate to two places at most', () => {
    expect(formatFps(30000 / 1001)).toBe('29.97');
    expect(formatFps(60000 / 1001)).toBe('59.94');
    expect(formatFps(24000 / 1001)).toBe('23.98');
    expect(formatFps(25)).toBe('25');
    expect(formatFps(null)).toBe('–');
  });
});
