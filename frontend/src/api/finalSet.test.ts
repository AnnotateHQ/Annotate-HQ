import { describe, it, expect } from 'vitest';
import { emptyAgainstWork, ruleExplained, shortLabelLines, type FinalSet } from './finalSet';

const built: FinalSet = {
  rule: 'majority',
  sample_rule: null,
  workspace_rule: 'majority',
  built: true,
  built_at: '2026-10-11T10:00:00Z',
  built_rule: 'majority',
  stale: false,
  final_shapes: 0,
  final_events: 0,
  final_texts: 0,
  tracked_left: 0,
  holder_id: 'rev',
  holder_name: 'Rev',
  annotators: [
    { id: 'a1', full_name: 'Ann', annotations: 90 },
    { id: 'a2', full_name: 'Bo', annotations: 90 },
  ],
  short_labels: [],
};

// On a CT workspace the explanation must say "slice marks", as the rest of
// the CT screens do, not "events".
describe('ruleExplained', () => {
  it('speaks of events on a video, of slice marks on a CT scan', () => {
    expect(ruleExplained('majority', false)).toBe(
      'Shapes and events are combined, keeping what more than half the annotators covered.',
    );
    expect(ruleExplained('intersection', true)).toBe(
      'Shapes and slice marks are combined, keeping only what every annotator covered.',
    );
    expect(ruleExplained('union', true)).toBe(
      'Shapes and slice marks are combined, keeping everything any annotator covered.',
    );
  });
});

describe('emptyAgainstWork', () => {
  // The reviewer is asked before approving an empty set when the annotators
  // drew shapes.
  it('is true for a built, empty set over work that exists', () => {
    expect(emptyAgainstWork(built)).toBe(true);
  });

  it('is false for a set that has content, is not built, or has no work to combine', () => {
    expect(emptyAgainstWork({ ...built, final_shapes: 3 })).toBe(false);
    expect(emptyAgainstWork({ ...built, final_events: 1 })).toBe(false);
    expect(emptyAgainstWork({ ...built, built: false })).toBe(false);
    expect(
      emptyAgainstWork({
        ...built,
        annotators: built.annotators.map((a) => ({ ...a, annotations: 0 })),
      }),
    ).toBe(false);
  });
});

describe('shortLabelLines', () => {
  it('names who drew none, grouping the labels they left out', () => {
    const short = [
      { label: 'Liver', drawn_by: 5, missing: ['Chris'] },
      { label: 'Kidney', drawn_by: 5, missing: ['Chris'] },
      { label: 'Pancreas', drawn_by: 4, missing: ['Chris', 'Maya'] },
    ];
    expect(shortLabelLines(short, 'intersection', 6)).toEqual([
      'Liver, Kidney: Chris drew none, so the intersection of these labels is null.',
      'Pancreas: Chris and Maya drew none, so the intersection of this label is null.',
    ]);
  });

  it('says how many annotators the majority needs, both of two', () => {
    const short = [
      { label: 'Kidney', drawn_by: 1, missing: ['Bo Beta'] },
      { label: 'Spleen', drawn_by: 1, missing: ['Bo Beta'] },
    ];
    expect(shortLabelLines(short, 'majority', 2)).toEqual([
      'Kidney, Spleen: Bo Beta drew none, so the majority (2 of 2) of these labels is null.',
    ]);
  });

  it('counts instead of naming when three or more drew none', () => {
    const short = [{ label: 'Aorta', drawn_by: 2, missing: ['A', 'B', 'C', 'D'] }];
    expect(shortLabelLines(short, 'majority', 6)).toEqual([
      'Aorta: drawn by 2 of 6 annotators, so the majority (4 of 6) of this label is null.',
    ]);
  });
});
