import { describe, it, expect } from 'vitest';
import type { EditorAnnotation } from '@/stores/editor/types';
import { useScanStore } from '@/stores/editor/scanStore';
import { undoNotice } from './undoNotice';

const ann = (type: EditorAnnotation['type'], frameNumber: number): EditorAnnotation => ({
  id: `a-${type}-${frameNumber}-${Math.random()}`,
  labelId: 'l1',
  labelName: 'Thing',
  labelColor: '#123456',
  frameNumber,
  type,
  geometry: [],
  source: 'manual',
  visible: true,
});

describe('undoNotice', () => {
  // One Ctrl+Z on frame 55 that removes a box on frame 52 must say so.
  it('names the frame of a shape undone on another frame', () => {
    const n = undoNotice(
      'Undid',
      { added: [], removed: [ann('bounding_box', 52)] },
      'standard',
      55,
    );
    expect(n).toBe('Undid 1 shape on frame 52');
  });

  it('names the stretch when the shapes are on several other frames', () => {
    const n = undoNotice(
      'Redid',
      { added: [ann('polygon', 30), ann('polygon', 31), ann('polygon', 33)], removed: [] },
      'standard',
      55,
    );
    expect(n).toBe('Redid 3 shapes on frames 30 to 33');
  });

  it('counts a moved shape on another frame too', () => {
    const n = undoNotice(
      'Undid',
      { added: [], removed: [], modified: [ann('point', 7)] },
      'standard',
      8,
    );
    expect(n).toBe('Undid 1 shape on frame 7');
  });

  it('stays quiet when a shape it changed is on the frame shown', () => {
    const diff = { added: [ann('polygon', 30)], removed: [ann('polygon', 55)] };
    expect(undoNotice('Undid', diff, 'standard', 55)).toBeNull();
  });

  it('still reports a step that was in the other mode', () => {
    const diff = { added: [], removed: [ann('tag', 3), ann('tag', 4)] };
    expect(undoNotice('Undid', diff, 'standard', 55)).toBe(
      'Undid 2 event tags (visible in Events mode)',
    );
  });

  it('names slice marks and their mode on a CT scan', () => {
    useScanStore.setState({ isScan: true });
    try {
      const diff = { added: [], removed: [ann('tag', 3)] };
      expect(undoNotice('Redid', diff, 'standard', 55)).toBe(
        'Redid 1 slice mark (visible in Slice marks mode)',
      );
    } finally {
      useScanStore.setState({ isScan: false });
    }
  });

  it('gives no message for a step with nothing in it', () => {
    expect(undoNotice('Undid', null, 'standard', 0)).toBeNull();
    expect(undoNotice('Undid', { added: [], removed: [] }, 'standard', 0)).toBeNull();
  });
});
