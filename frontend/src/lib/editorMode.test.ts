import { describe, it, expect } from 'vitest';
import { belongsToMode, hiddenChangeSummary, toolBelongsToMode } from './editorMode';
import type { EditorAnnotation, ToolId, WorkspaceMode } from '@/stores/editor/types';

const TYPES: EditorAnnotation['type'][] = [
  'polygon',
  'bounding_box',
  'point',
  'tag',
  'polyline',
  'mask',
];

// Use the REAL mode values. Vitest does not type-check, so a wrong literal
// such as 'shapes' (not a WorkspaceMode) could still pass, because the
// implementation compares with === 'events'. The literals here must be the
// ones the app actually passes.
const MODES: WorkspaceMode[] = ['standard', 'events'];

describe('belongsToMode', () => {
  it('shows only events in Events mode', () => {
    expect(TYPES.filter((t) => belongsToMode(t, 'events'))).toEqual(['tag']);
  });

  it('shows every geometry and no events in standard (Shapes) mode', () => {
    expect(TYPES.filter((t) => belongsToMode(t, 'standard'))).toEqual(
      TYPES.filter((t) => t !== 'tag'),
    );
  });

  it('partitions cleanly: every type belongs to exactly one mode', () => {
    // The canvas and the object list both filter through this. A type in no
    // mode would disappear from the editor entirely, and a type in several
    // modes would make switching mode meaningless.
    for (const t of TYPES) {
      expect(MODES.map((m) => belongsToMode(t, m)).filter(Boolean)).toHaveLength(1);
    }
  });
});

describe('toolBelongsToMode', () => {
  it('keeps the tag tool out of Shapes mode and shape tools out of Events mode', () => {
    // A tool whose output the mode hides produces work that disappears as it
    // is made. The number keys and the W shortcut both check this.
    expect(toolBelongsToMode('tag', 'standard')).toBe(false);
    expect(toolBelongsToMode('tag', 'events')).toBe(true);
    for (const t of ['polygon', 'rectangle', 'point', 'ai_tools'] as ToolId[]) {
      expect(toolBelongsToMode(t, 'events')).toBe(false);
      expect(toolBelongsToMode(t, 'standard')).toBe(true);
    }
  });

  it('lets neutral tools through in both modes', () => {
    for (const m of MODES) {
      expect(toolBelongsToMode('select', m)).toBe(true);
    }
  });
});

describe('hiddenChangeSummary', () => {
  const ann = (type: EditorAnnotation['type']): EditorAnnotation => ({
    id: `a-${type}-${Math.random()}`,
    labelId: 'l1',
    labelName: 'Thing',
    labelColor: '#123456',
    frameNumber: 0,
    type,
    geometry: [],
    source: 'manual',
    visible: true,
  });

  it('reports a step that only touched the hidden mode', () => {
    // The silent case: undoing a 100-tag event range while looking at Shapes
    // changes nothing on screen. This summary becomes the toast.
    const s = hiddenChangeSummary({ added: [], removed: [ann('tag'), ann('tag')] }, 'standard');
    expect(s).toEqual({ count: 2, noun: 'event tag', otherMode: 'events' });
  });

  it('reports hidden shapes when looking at Events', () => {
    const s = hiddenChangeSummary({ added: [ann('polygon')], removed: [] }, 'events');
    expect(s).toEqual({ count: 1, noun: 'shape', otherMode: 'standard' });
  });

  it('reports a hidden geometry edit, which keeps its id', () => {
    // A vertex drag adds and removes nothing. Undone from Events mode, it is
    // just as invisible as a deletion, so `modified` annotations count too.
    const s = hiddenChangeSummary({ added: [], removed: [], modified: [ann('polygon')] }, 'events');
    expect(s).toEqual({ count: 1, noun: 'shape', otherMode: 'standard' });
  });

  it('stays quiet when any of the change is visible', () => {
    // A visible change is its own feedback; a toast on top would be noise.
    const s = hiddenChangeSummary({ added: [ann('polygon')], removed: [ann('tag')] }, 'standard');
    expect(s).toBeNull();
  });

  it('stays quiet on a no-op step', () => {
    expect(hiddenChangeSummary({ added: [], removed: [] }, 'standard')).toBeNull();
  });
});

describe('Text mode', () => {
  it('contains text and nothing else, and text is in no other mode', () => {
    expect(belongsToMode('text', 'text')).toBe(true);
    expect(belongsToMode('text', 'events')).toBe(false);
    expect(belongsToMode('text', 'standard')).toBe(false);
    expect(belongsToMode('polygon', 'text')).toBe(false);
    expect(belongsToMode('tag', 'text')).toBe(false);
  });

  it('takes no drawing tool', () => {
    expect(toolBelongsToMode('polygon', 'text')).toBe(false);
    expect(toolBelongsToMode('tag', 'text')).toBe(false);
    expect(toolBelongsToMode('select', 'text')).toBe(true);
  });
});
