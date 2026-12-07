import { describe, it, expect } from 'vitest';
import {
  LABELLED_TOOLS,
  NO_LABEL_NOTICE_TOOLS,
  SHAPE_CHANGING_TOOLS,
  SHAPE_DRAWING_TOOLS,
} from './tools';

describe('tool sets', () => {
  it('every shape drawing tool is labelled and changes shapes', () => {
    for (const tool of SHAPE_DRAWING_TOOLS) {
      expect(LABELLED_TOOLS.has(tool)).toBe(true);
      expect(SHAPE_CHANGING_TOOLS.has(tool)).toBe(true);
    }
  });

  it('the brush tools of a scan are shape drawing tools', () => {
    expect(SHAPE_DRAWING_TOOLS.has('paint')).toBe(true);
    expect(SHAPE_DRAWING_TOOLS.has('erase')).toBe(true);
  });

  it('the tag tool is labelled but makes no shape; group and slice change shapes only', () => {
    expect(LABELLED_TOOLS.has('tag')).toBe(true);
    expect(SHAPE_CHANGING_TOOLS.has('tag')).toBe(false);
    expect(SHAPE_CHANGING_TOOLS.has('group')).toBe(true);
    expect(SHAPE_CHANGING_TOOLS.has('slice')).toBe(true);
    expect(LABELLED_TOOLS.has('group')).toBe(false);
  });

  // Cutting a shape keeps its label, so no label needs choosing first.
  it('asks for a label first with every labelled tool but AI tools, and not with group or slice', () => {
    for (const tool of LABELLED_TOOLS) {
      expect(NO_LABEL_NOTICE_TOOLS.has(tool)).toBe(tool === 'ai_tools');
    }
    expect(NO_LABEL_NOTICE_TOOLS.has('group')).toBe(true);
    expect(NO_LABEL_NOTICE_TOOLS.has('slice')).toBe(true);
  });
});
