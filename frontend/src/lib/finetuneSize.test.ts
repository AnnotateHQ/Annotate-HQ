import { describe, it, expect } from 'vitest';
import {
  FINETUNE_SIZES,
  sizeTag,
  trainedOn,
  trainingExamples,
  tunedModelName,
} from './finetuneSize';

describe('finetuneSize', () => {
  it('lists large (the default) first and MedSAM2 last', () => {
    expect(FINETUNE_SIZES.map((s) => s.value)).toEqual(['large', 'small', 'medsam2']);
  });

  it('names the size on a card, and treats a model without a size as small', () => {
    expect(sizeTag('large')).toBe('Large model · ');
    expect(sizeTag('small')).toBe('Small model · ');
    expect(sizeTag(undefined)).toBe('Small model · ');
    expect(sizeTag(null)).toBe('Small model · ');
    expect(sizeTag('medsam2')).toBe('MedSAM2, research only · ');
  });

  // The card said "12 frames" for 12 training examples (one object on one frame each).
  it('counts what a model trained on, leaving out what was kept aside', () => {
    expect(trainedOn({ num_frames: 16, train_frames: 14, val_frames: 2 })).toBe(14);
    expect(trainedOn({ num_frames: 13, val_frames: 2 })).toBe(11);
    expect(trainedOn({ num_frames: 13 })).toBe(13);
    expect(trainedOn({ num_frames: null })).toBeNull();
  });

  it('counts training examples on a card, not frames', () => {
    expect(trainingExamples({ num_frames: 12 })).toBe('12 training examples');
    expect(trainingExamples({ num_frames: 1 })).toBe('1 training example');
    expect(trainingExamples({ num_frames: 1500 })).toBe('1,500 training examples');
    expect(trainingExamples({ num_frames: null })).toBe('– training examples');
  });

  // The training said "Training on 12 examples, 1 kept aside to check it".
  it('leaves out the examples kept aside to check the model', () => {
    expect(trainingExamples({ num_frames: 13, train_frames: 12, val_frames: 1 })).toBe(
      '12 training examples',
    );
    expect(trainingExamples({ num_frames: 16, val_frames: 2 })).toBe('14 training examples');
    expect(trainingExamples({ num_frames: 4, train_frames: 4, val_frames: 0 })).toBe(
      '4 training examples',
    );
  });

  it('names the model a label uses when it is not base SAM2', () => {
    const tuned = { a: { name: 'Liver L' } };
    expect(tunedModelName('a', tuned, {}, 'large')).toBe('Liver L');
    expect(tunedModelName('b', tuned, { b: 'surgisam2' }, 'large')).toBe('SurgiSAM2');
    expect(tunedModelName('c', tuned, {}, 'surgisam2')).toBe('SurgiSAM2');
    // A label's own size goes before the workspace's.
    expect(tunedModelName('d', tuned, { d: 'small' }, 'surgisam2')).toBeNull();
    expect(tunedModelName('e', tuned, {}, 'large')).toBeNull();
  });
});
