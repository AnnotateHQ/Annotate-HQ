import { describe, it, expect } from 'vitest';
import { isOwnAnnotation, isOthersAnnotation, ownerKey, raterLanes } from './annotationOwnership';

const ME = 'user-me';
const A = 'user-alice';
const B = 'user-bob';

describe('isOwnAnnotation', () => {
  it('claims annotations with no author yet', () => {
    // Drawn locally, not yet saved: the server stamps the author on the way in.
    expect(isOwnAnnotation({ createdById: null }, ME)).toBe(true);
    expect(isOwnAnnotation({}, ME)).toBe(true);
  });
  it('matches on author id', () => {
    expect(isOwnAnnotation({ createdById: ME }, ME)).toBe(true);
    expect(isOwnAnnotation({ createdById: A }, ME)).toBe(false);
  });
  it('claims nothing authored when the viewer is unknown', () => {
    // Signed-out render: someone else's work must not become editable.
    expect(isOwnAnnotation({ createdById: A }, undefined)).toBe(false);
  });
  it('is the exact complement of isOthersAnnotation', () => {
    for (const ann of [{ createdById: null }, { createdById: ME }, { createdById: A }]) {
      expect(isOthersAnnotation(ann, ME)).toBe(!isOwnAnnotation(ann, ME));
    }
  });
});

describe('ownerKey', () => {
  it('gives a new, unsaved piece the same owner as its saved siblings', () => {
    expect(ownerKey({ createdById: null }, 'me')).toBe(ownerKey({ createdById: 'me' }, 'me'));
  });

  it("keeps someone else's work under their own id", () => {
    expect(ownerKey({ createdById: 'them' }, 'me')).toBe('them');
  });
});

describe('raterLanes', () => {
  it('gives a solo sample one lane', () => {
    const { laneOf, laneCount } = raterLanes([{ createdById: ME }], ME);
    expect(laneCount).toBe(1);
    expect(laneOf({ createdById: ME })).toBe(0);
  });

  it('keeps own work on lane 0 and pushes everyone else below', () => {
    // The main case: reviewer and annotator both annotate the same frames, and
    // their ranges must never be drawn on the same pixels.
    const { laneOf, laneCount } = raterLanes([{ createdById: ME }, { createdById: A }], ME);
    expect(laneCount).toBe(2);
    expect(laneOf({ createdById: ME })).toBe(0);
    expect(laneOf({ createdById: A })).toBe(1);
  });

  it('gives every rater a lane of their own', () => {
    const anns = [{ createdById: A }, { createdById: B }, { createdById: ME }];
    const { laneOf, laneCount } = raterLanes(anns, ME);
    expect(laneCount).toBe(3);
    expect(new Set(anns.map(laneOf)).size).toBe(3);
  });

  it('assigns lanes in a stable order regardless of arrival', () => {
    // Annotations stream in; a lane that changed owner mid-load would make the
    // timeline appear to reshuffle itself.
    const forward = raterLanes([{ createdById: A }, { createdById: B }], ME);
    const reversed = raterLanes([{ createdById: B }, { createdById: A }], ME);
    expect(forward.laneOf({ createdById: A })).toBe(reversed.laneOf({ createdById: A }));
    expect(forward.laneOf({ createdById: B })).toBe(reversed.laneOf({ createdById: B }));
  });

  it('does not multiply lanes for repeated work by one rater', () => {
    const anns = Array.from({ length: 50 }, () => ({ createdById: A }));
    expect(raterLanes(anns, ME).laneCount).toBe(2);
  });

  it('files unsaved work alongside the rest of your own', () => {
    const { laneOf } = raterLanes([{ createdById: A }], ME);
    expect(laneOf({ createdById: null })).toBe(0);
  });

  it('still reserves lane 0 when you have drawn nothing yet', () => {
    // A reviewer opening a sample before touching it: their empty lane stays
    // theirs, so their first correction does not shove the others down a row.
    const { laneOf, laneCount } = raterLanes([{ createdById: A }], ME);
    expect(laneCount).toBe(2);
    expect(laneOf({ createdById: A })).toBe(1);
    expect(laneOf({ createdById: ME })).toBe(0);
  });
});
