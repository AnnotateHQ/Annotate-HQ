import { describe, expect, it } from 'vitest';
import { annotationLabels } from './meta';

describe('annotationLabels', () => {
  it('calls tags events on videos, slice marks on CT scans, and both when mixed', () => {
    expect(annotationLabels(new Set(['video'])).tag).toBe('Events');
    expect(annotationLabels(new Set(['ct'])).tag).toBe('Slice marks');
    expect(annotationLabels(new Set(['video', 'ct'])).tag).toBe('Events and slice marks');
    // No dataset yet: the video words.
    expect(annotationLabels(new Set()).tag).toBe('Events');
    expect(annotationLabels(new Set(['ct'])).polygon).toBe('Polygons');
  });
});
