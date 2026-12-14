import { describe, expect, it } from 'vitest';
import { noSoundText } from './soundNote';

describe('noSoundText', () => {
  it('is nothing for a video with sound', () => {
    expect(noSoundText({ has_sound: true, keep_sound: true, video_warning: null })).toBeNull();
  });

  it('gives the reason processing gave', () => {
    expect(
      noSoundText({
        has_sound: false,
        keep_sound: true,
        video_warning: 'Frames repeated. No sound: the sound track could not be read. Other note.',
      }),
    ).toBe('No sound: the sound track could not be read.');
  });

  it('says the sound was not kept, or that the video has none', () => {
    expect(noSoundText({ has_sound: false, keep_sound: false, video_warning: null })).toBe(
      'No sound: it was not kept at upload.',
    );
    expect(noSoundText({ has_sound: false, keep_sound: true, video_warning: null })).toBe(
      'No sound: this video has no sound track.',
    );
  });
});
