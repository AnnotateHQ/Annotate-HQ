import { describe, expect, it } from 'vitest';
import { cutAtWord, fileNamePart } from './fileName';

describe('fileNamePart', () => {
  it('keeps letters of any script and replaces the rest', () => {
    expect(fileNamePart('oss5 样本 C')).toBe('oss5_样本_C');
    expect(fileNamePart('Patient: 12/3')).toBe('Patient_12_3');
    expect(fileNamePart('')).toBe('export');
    expect(fileNamePart('a'.repeat(80))).toHaveLength(60);
  });
});

describe('cutAtWord', () => {
  // "25 Nov 18:56" was cut to "25_No".
  it('cuts a long name after a whole word', () => {
    expect(cutAtWord('Instrument_track_video_final_segment_finetune_AL_owner_25_Nov_18_56')).toBe(
      'Instrument_track_video_final_segment_finetune_AL_owner_25',
    );
  });

  it('keeps a short name, and cuts one long word at the limit', () => {
    expect(cutAtWord('Hook_model')).toBe('Hook_model');
    expect(cutAtWord('a'.repeat(80))).toHaveLength(60);
    expect(cutAtWord(`${'a'.repeat(59)}_b`)).toBe('a'.repeat(59));
  });
});
