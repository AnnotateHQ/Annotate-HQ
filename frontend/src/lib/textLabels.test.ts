import { describe, expect, it } from 'vitest';
import type { Label } from '../api/labels';
import { textLabelsInKeyOrder } from './textLabels';

const label = (id: string, over: Partial<Label> = {}): Label => ({
  id,
  workspace_id: 'w',
  name: id,
  color: '#000000',
  label_type: 'text',
  description: null,
  sort_order: 0,
  free_text: false,
  category_id: 1,
  created_at: '',
  updated_at: '',
  ...over,
});

describe('textLabelsInKeyOrder', () => {
  it('puts Free text first whatever its place and name', () => {
    const labels = [
      label('blood'),
      label('notes', { free_text: true }),
      label('tool', { label_type: 'shape' }),
    ];
    expect(textLabelsInKeyOrder(labels).map((l) => l.id)).toEqual(['notes', 'blood']);
  });

  it('takes the name from the list, the identity from the server', () => {
    const stale = label('free', { name: 'Free text', free_text: true });
    const labels = [label('blood'), label('free', { name: 'Notes', free_text: true })];
    expect(textLabelsInKeyOrder(labels, stale).map((l) => l.name)).toEqual(['Notes', 'blood']);
  });

  it('shows Free text before the list has it', () => {
    const free = label('free', { free_text: true });
    expect(textLabelsInKeyOrder([label('blood')], free).map((l) => l.id)).toEqual([
      'free',
      'blood',
    ]);
  });
});
