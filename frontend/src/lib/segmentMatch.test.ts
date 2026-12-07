import { describe, it, expect } from 'vitest';
import { matchStructures, structureName } from './segmentMatch';

const known = [
  'spleen',
  'kidney_right',
  'kidney_left',
  'gallbladder',
  'liver',
  'urinary_bladder',
  'lung_upper_lobe_left',
  'lung_lower_lobe_left',
  'lung_upper_lobe_right',
  'lung_middle_lobe_right',
  'lung_lower_lobe_right',
  'adrenal_gland_right',
  'adrenal_gland_left',
];

describe('which structures a label stands for', () => {
  it('is the same name, in any case or spacing', () => {
    expect(matchStructures('Liver', known)).toEqual(['liver']);
    expect(matchStructures('  SPLEEN ', known)).toEqual(['spleen']);
    expect(matchStructures('Adrenal gland', known)).toEqual([
      'adrenal_gland_left',
      'adrenal_gland_right',
    ]);
  });

  it('is both sides of a paired organ, or one side named first', () => {
    expect(matchStructures('Kidney', known)).toEqual(['kidney_left', 'kidney_right']);
    expect(matchStructures('Kidneys', known)).toEqual(['kidney_left', 'kidney_right']);
    expect(matchStructures('Left kidney', known)).toEqual(['kidney_left']);
    expect(matchStructures('kidney right', known)).toEqual(['kidney_right']);
  });

  it('knows a few common names, and matches nothing when unsure', () => {
    expect(matchStructures('Lungs', known)).toHaveLength(5);
    expect(matchStructures('Bladder', known)).toEqual(['urinary_bladder']);
    expect(matchStructures('Gall bladder', known)).toEqual(['gallbladder']);
    expect(matchStructures('Tumour', known)).toEqual([]);
    expect(matchStructures('', known)).toEqual([]);
  });

  it('names structures for people', () => {
    expect(structureName('kidney_left')).toBe('Kidney left');
  });
});
