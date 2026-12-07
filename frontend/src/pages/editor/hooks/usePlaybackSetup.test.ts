import { describe, it, expect } from 'vitest';
import { stepRateOf } from './usePlaybackSetup';

describe('stepRateOf', () => {
  it("plays a video reduced at upload at its source's rate", () => {
    expect(stepRateOf({ fps: 1, source_fps: 30 })).toBe(30);
  });

  it('has no step rate for a video kept at its own rate', () => {
    expect(stepRateOf({ fps: 30, source_fps: 30 })).toBeNull();
    expect(stepRateOf({ fps: 29.97, source_fps: 29.975 })).toBeNull();
  });

  it('has no step rate when a rate is unknown', () => {
    expect(stepRateOf({ fps: null, source_fps: 30 })).toBeNull();
    expect(stepRateOf({ fps: 1, source_fps: null })).toBeNull();
  });
});
