import { describe, it, expect } from 'vitest';
import { visibleAnnotationFrames, nearestAnnotatedFrame } from './timelineNav';
import type { EditorAnnotation } from '@/stores/editor';

const labels = [
  { id: 'shape1', label_type: 'shape' },
  { id: 'evt1', label_type: 'event' },
];

function ann(labelId: string, frameNumber: number, createdById?: string): EditorAnnotation {
  return {
    id: `${labelId}-${frameNumber}`,
    labelId,
    labelName: labelId,
    labelColor: '#fff',
    frameNumber,
    type: labelId.startsWith('evt') ? 'tag' : 'point',
    geometry: [],
    source: 'manual',
    visible: true,
    createdById: createdById ?? null,
  };
}

const anns = [ann('shape1', 3), ann('shape1', 12), ann('evt1', 7), ann('evt1', 20)];

const base = { labels, customLabelIds: new Set<string>(), hiddenAnnotatorIds: new Set<string>() };

describe('visibleAnnotationFrames', () => {
  it('shapes mode sees only shape-label frames', () => {
    expect(visibleAnnotationFrames(anns, { ...base, mode: 'shapes' })).toEqual([3, 12]);
  });

  it('events mode sees only event-label frames', () => {
    expect(visibleAnnotationFrames(anns, { ...base, mode: 'events' })).toEqual([7, 20]);
  });

  it('all mode sees everything', () => {
    expect(visibleAnnotationFrames(anns, { ...base, mode: 'all' })).toEqual([3, 7, 12, 20]);
  });

  it('custom mode follows the picked label set', () => {
    expect(
      visibleAnnotationFrames(anns, { ...base, mode: 'custom', customLabelIds: new Set(['evt1']) }),
    ).toEqual([7, 20]);
  });

  it('an empty custom set means no filter, matching the timeline', () => {
    expect(visibleAnnotationFrames(anns, { ...base, mode: 'custom' })).toEqual([3, 7, 12, 20]);
  });

  it('annotations from hidden annotator layers are skipped', () => {
    const withOwner = [...anns, ann('shape1', 30, 'colleague')];
    expect(
      visibleAnnotationFrames(withOwner, {
        ...base,
        mode: 'all',
        hiddenAnnotatorIds: new Set(['colleague']),
      }),
    ).toEqual([3, 7, 12, 20]);
  });
});

describe('nearestAnnotatedFrame', () => {
  const frames = [3, 7, 12, 20];

  it('finds the next frame after the cursor', () => {
    expect(nearestAnnotatedFrame(frames, 7, 1)).toBe(12);
  });

  it('finds the previous frame before the cursor', () => {
    expect(nearestAnnotatedFrame(frames, 7, -1)).toBe(3);
  });

  it('returns null at the ends', () => {
    expect(nearestAnnotatedFrame(frames, 20, 1)).toBeNull();
    expect(nearestAnnotatedFrame(frames, 3, -1)).toBeNull();
  });

  it('never returns the current frame itself', () => {
    expect(nearestAnnotatedFrame([5], 5, 1)).toBeNull();
    expect(nearestAnnotatedFrame([5], 5, -1)).toBeNull();
  });
});
