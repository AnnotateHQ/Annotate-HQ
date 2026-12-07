import { describe, it, expect } from 'vitest';
import { labelsPart, shortWhen, suggestedModelName, wherePart } from './modelName';

describe('the name suggested for a model', () => {
  const at = new Date(2026, 10, 7, 15, 4);

  it('names what it learns, where from, who trained it and when', () => {
    expect(
      suggestedModelName({
        labels: 'Suction tool',
        where: ['Cholec80', 'Case 4'],
        person: 'Alex Kim',
        at,
      }),
    ).toBe('Suction tool · Cholec80 · Case 4 · Alex Kim · 7 Nov 15:04');
    expect(shortWhen(at)).toBe('7 Nov 15:04');
  });

  it('leaves out what it does not know, and keeps within 100 characters', () => {
    expect(suggestedModelName({ labels: 'Blood', at })).toBe('Blood · 7 Nov 15:04');
    const long = 'x'.repeat(80);
    const name = suggestedModelName({ labels: long, where: [long, long], person: long, at });
    expect(name.length).toBeLessThanOrEqual(100);
    expect(name).toMatch(/^x{31}…/);
  });

  it('names one sample, or counts several', () => {
    const s = (datasetName: string, sampleName: string) => ({ datasetName, sampleName });
    expect(wherePart([s('Cholec80', 'Case 4')])).toEqual(['Cholec80', 'Case 4']);
    expect(wherePart([s('Cholec80', 'A'), s('Cholec80', 'B')])).toEqual(['Cholec80', '2 samples']);
    expect(wherePart([s('One', 'A'), s('Two', 'B'), s('Two', 'C')])).toEqual(['3 samples']);
    expect(wherePart([])).toEqual([]);
  });

  it('puts several labels in a short part', () => {
    expect(labelsPart(['Box', 'Hand'])).toBe('Box, Hand');
    expect(labelsPart(['Suction tool', 'Grasper', 'Clip applier', 'Scissors'])).toBe(
      'Suction tool and 3 more',
    );
  });
});
