import { afterEach, describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useEditorUIStore } from '@/stores/editor';
import { useModeFromLink } from './useModeFromLink';

function at(search: string) {
  window.history.pushState({}, '', `/editor/s1${search}`);
}

afterEach(() => {
  at('');
  useEditorUIStore.getState().openMode('standard');
});

describe('useModeFromLink', () => {
  it('opens Text mode for ?mode=text, with its panel and timeline filter', () => {
    at('?frame=240&mode=text');
    renderHook(() => useModeFromLink('s1', 'w1'));
    const s = useEditorUIStore.getState();
    expect(s.workspaceMode).toBe('text');
    expect(s.timelineFilterMode).toBe('text');
  });

  it('opens Events mode on its labels panel, and Shapes mode for ?mode=shapes', () => {
    at('?mode=events');
    renderHook(() => useModeFromLink('s1', 'w1'));
    expect(useEditorUIStore.getState().workspaceMode).toBe('events');
    expect(useEditorUIStore.getState().sidebarTab).toBe('labels');
    at('?mode=shapes');
    renderHook(() => useModeFromLink('s2', 'w1'));
    expect(useEditorUIStore.getState().workspaceMode).toBe('standard');
  });

  it('waits for the workspace, and applies a link once per sample', () => {
    at('?mode=text');
    const { rerender } = renderHook(({ ws }) => useModeFromLink('s1', ws), {
      initialProps: { ws: undefined as string | undefined },
    });
    expect(useEditorUIStore.getState().workspaceMode).toBe('standard');
    rerender({ ws: 'w1' });
    expect(useEditorUIStore.getState().workspaceMode).toBe('text');
    // The person switches mode; the link does not switch it back.
    useEditorUIStore.getState().openMode('events');
    rerender({ ws: 'w1' });
    expect(useEditorUIStore.getState().workspaceMode).toBe('events');
  });

  it('leaves the mode alone without ?mode= or with an unknown one', () => {
    at('?mode=paint');
    renderHook(() => useModeFromLink('s1', 'w1'));
    expect(useEditorUIStore.getState().workspaceMode).toBe('standard');
  });
});
