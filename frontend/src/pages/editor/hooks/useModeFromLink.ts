import { useEffect, useRef } from 'react';
import { useEditorUIStore } from '@/stores/editor';
import type { WorkspaceMode } from '@/stores/editor/types';

const MODES: Record<string, WorkspaceMode> = {
  shapes: 'standard',
  events: 'events',
  text: 'text',
};

/**
 * Opens the editor in the mode a link asks for, with ?mode=shapes, events or text (the
 * Insights page links a text to Text mode, an event to Events mode). Applied once per
 * sample, after the workspace is known: entering a workspace resets the mode to Shapes,
 * and that reset must not undo the link's mode.
 */
export function useModeFromLink(sampleId: string | undefined, workspaceId: string | undefined) {
  const applied = useRef<string | null>(null);
  useEffect(() => {
    if (!sampleId || !workspaceId || applied.current === sampleId) return;
    applied.current = sampleId;
    const mode = MODES[new URLSearchParams(window.location.search).get('mode') ?? ''];
    if (mode) useEditorUIStore.getState().openMode(mode);
  }, [sampleId, workspaceId]);
}
