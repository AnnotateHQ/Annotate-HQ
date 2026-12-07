import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useAnnotationStore } from '../../stores/editor/annotationStore';
import { useToastStore } from '../../stores/toastStore';
import {
  labelLockedWords,
  refusedAsAnyShapesLocked,
  refusedAsShapesLocked,
  shapesLockedWords,
} from './readOnlyNotice';

const messages = () => useToastStore.getState().toasts.map((t) => t.message);

describe('shapesLockedWords', () => {
  // On a CT scan the reason said "Events and Text can be used".
  it('names events on a video and slice marks on a CT scan', () => {
    expect(shapesLockedWords(false)).toMatch(/\. Events and Text can be used\.$/);
    expect(shapesLockedWords(true)).toMatch(/\. Slice marks and Text can be used\.$/);
  });

  // A run may track many labels: the label lists mark them with a lock.
  it('does not name the labels of a run of some labels', () => {
    expect(shapesLockedWords(false, false)).toBe(
      'Your Track run is going: tracked labels are locked until it ends.',
    );
    expect(shapesLockedWords(true, false)).toBe(
      'Your Track run is going: tracked labels are locked until it ends.',
    );
  });
});

describe('refusedAsShapesLocked', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    useToastStore.setState({ toasts: [] });
  });
  afterEach(() => {
    useAnnotationStore.setState({ shapesLocked: null });
    vi.useRealTimers();
  });

  it('lets a change through while shapes are not locked', () => {
    useAnnotationStore.setState({ shapesLocked: null });
    expect(refusedAsShapesLocked()).toBe(false);
    expect(messages()).toEqual([]);
  });

  it('refuses while the Track run goes, saying why once every three seconds', () => {
    useAnnotationStore.setState({ shapesLocked: 'Your Track run is going.' });
    expect(refusedAsShapesLocked()).toBe(true);
    expect(refusedAsShapesLocked()).toBe(true);
    expect(messages()).toEqual(['Your Track run is going.']);
    vi.advanceTimersByTime(1000);
    useToastStore.setState({ toasts: [] });
    expect(refusedAsShapesLocked()).toBe(true);
    expect(messages()).toEqual([]);
    vi.advanceTimersByTime(2001);
    expect(refusedAsShapesLocked()).toBe(true);
    expect(messages()).toEqual(['Your Track run is going.']);
  });
});

describe('a lock of some labels', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-01T00:00:00Z'));
    useToastStore.setState({ toasts: [] });
    useAnnotationStore.setState({ shapesLocked: 'Hook locked.', lockedLabelIds: ['hook'] });
  });
  afterEach(() => {
    useAnnotationStore.setState({ shapesLocked: null, lockedLabelIds: null });
    vi.useRealTimers();
  });

  it('refuses a change of the locked label only', () => {
    expect(refusedAsShapesLocked(['liver'])).toBe(false);
    expect(messages()).toEqual([]);
    expect(refusedAsShapesLocked(['liver', 'hook'])).toBe(true);
    expect(messages()).toEqual(['Hook locked.']);
  });

  it('lets a tool be picked before its label', () => {
    expect(refusedAsShapesLocked()).toBe(false);
  });

  it('says whether a label is locked', () => {
    expect(labelLockedWords('hook')).toBe('Hook locked.');
    expect(labelLockedWords('liver')).toBeNull();
    expect(labelLockedWords(null)).toBeNull();
  });

  it('refuses an import, which can touch any label', () => {
    expect(refusedAsAnyShapesLocked()).toBe(true);
  });
});
