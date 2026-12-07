import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { useToastStore } from '../../stores/toastStore';
import { undoNotice } from '@/lib/undoNotice';
import { refusedAsReadOnly } from './readOnlyNotice';

/**
 * Undoes or redoes one step, for both Ctrl+Z and the header's buttons. Undo
 * and redo are edits too, so they are refused while the editor is read-only,
 * with the reason shown. The history covers both modes and every frame, so
 * when a step changes something the user cannot see where they are looking, a
 * toast says what it changed (undoNotice). Otherwise one Ctrl+Z too many could
 * silently remove a hundred event tags while the Shapes mode is shown.
 */
export function undoWithNotice(redo: boolean): void {
  if (refusedAsReadOnly()) return;
  const ann = useAnnotationStore.getState();
  const diff = redo ? ann.redo() : ann.undo();
  const notice = undoNotice(
    redo ? 'Redid' : 'Undid',
    diff,
    useEditorUIStore.getState().workspaceMode,
    usePlaybackStore.getState().currentFrame,
  );
  if (notice) useToastStore.getState().add('warning', notice);
}
