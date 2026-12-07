import { describe, it, expect } from 'vitest';
import { coversWhole, keptText, rangeAndKept, rangeText } from './sampleRange';

const sample = (over: object) =>
  ({
    sample_type: 'frame_range',
    start_frame: 0,
    end_frame: null,
    keyframes: null,
    ...over,
  }) as Parameters<typeof rangeText>[0];

describe('the part a sample covers', () => {
  it('says Full video for a sample from the first frame to the end, sampled or not', () => {
    expect(rangeText(sample({ sample_type: 'full_video' }), false)).toBe('Full video');
    const sampled = sample({ sample_type: 'reduced_fps', keyframes: { fps: 1, frames: [0, 30] } });
    expect(rangeText(sampled, false)).toBe('Full video');
    expect(rangeAndKept(sampled, false)).toBe('Full video · 1 fps');
    expect(rangeText(sample({}), true)).toBe('Whole scan');
  });

  it('gives the range of a part, slices counted from 1', () => {
    expect(rangeText(sample({ start_frame: 100, end_frame: 900 }), false)).toBe('Frames 100–900');
    expect(rangeText(sample({ start_frame: 100, end_frame: 900 }), true)).toBe('Slices 101–901');
    expect(rangeText(sample({ start_frame: 100 }), false)).toBe('Frames 100–end');
  });

  it('says what a sampled sample kept, a rate or a number of frames', () => {
    const even = sample({ sample_type: 'keyframes', keyframes: { frames: [0, 5, 10] } });
    expect(keptText(even, false)).toBe('3 frames');
    expect(keptText(even, true)).toBe('3 slices');
    expect(keptText(sample({}), false)).toBeNull();
  });

  it('does not call a sample of clips whole', () => {
    expect(coversWhole(sample({ sample_type: 'clips' }))).toBe(false);
  });
});
