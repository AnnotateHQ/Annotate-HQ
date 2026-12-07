import { describe, it, expect } from 'vitest';
import { nextLabelColor } from './labelPalette';

describe('nextLabelColor', () => {
  it('hands out a colour the workspace does not use yet', () => {
    expect(nextLabelColor([])).toBe('#ef4444');
    expect(nextLabelColor(['#ef4444'])).toBe('#3b82f6');
    expect(nextLabelColor(['#EF4444', '#3b82f6', '#123456'])).toBe('#22c55e');
  });

  it('takes the least used once every colour is used', () => {
    const all = [
      '#ef4444',
      '#3b82f6',
      '#22c55e',
      '#f59e0b',
      '#a855f7',
      '#06b6d4',
      '#ec4899',
      '#84cc16',
      '#f97316',
      '#6366f1',
      '#14b8a6',
      '#eab308',
      '#d946ef',
      '#0ea5e9',
      '#78716c',
      '#854d0e',
    ];
    expect(nextLabelColor(all)).toBe('#ef4444');
    expect(nextLabelColor([...all, '#ef4444'])).toBe('#3b82f6');
  });
});
