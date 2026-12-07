import { describe, it, expect } from 'vitest';
import { TRAINING_SOURCES, TRAINING_SOURCE_HELP, provenanceTag, sourceTag } from './trainingSource';

describe('trainingSource', () => {
  it('offers the final set, else the one its rule would build, else your own, first', () => {
    expect(TRAINING_SOURCES[0]!.value).toBe('auto');
    expect(TRAINING_SOURCES.map((o) => o.value)).toEqual([
      'auto',
      'final',
      'all',
      'mine',
      'person',
    ]);
    for (const o of TRAINING_SOURCES) expect(TRAINING_SOURCE_HELP[o.value]).toBeTruthy();
  });

  it('names where each sample’s examples came from', () => {
    expect(sourceTag({ source: 'final', layers: null })).toBe('final set');
    expect(sourceTag({ source: 'rule', layers: 3, rule: 'majority' })).toBe('majority of 3 layers');
    expect(sourceTag({ source: 'rule', layers: 2, rule: 'intersection' })).toBe(
      'intersection of 2 layers',
    );
    expect(sourceTag({ source: 'rule', layers: 1, rule: 'union' })).toBe('its one annotator');
    // The layer count was not computed (the server ran out of time): no count.
    expect(sourceTag({ source: 'rule', layers: null, rule: 'union' })).toBe('union');
    expect(sourceTag({ source: 'all', layers: null })).toBe('every layer');
    expect(sourceTag({ source: 'person', layers: null }, 'Ann')).toBe('Ann');
    expect(sourceTag({ source: 'mine', layers: null })).toBe('your own');
  });

  it("records the trainer's own, not 'your own', in a model read by others", () => {
    expect(provenanceTag({ source: 'mine', layers: null })).toBe('trainer’s own');
    expect(provenanceTag({ source: 'final', layers: null })).toBe('final set');
  });
});
