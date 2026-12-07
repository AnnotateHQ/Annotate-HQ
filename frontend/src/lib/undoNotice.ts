import type { EditorAnnotation, WorkspaceMode } from '@/stores/editor/types';
import { belongsToMode, hiddenChangeSummary, modeName } from './editorMode';
import { stretchName } from './frameNaming';

interface StepDiff {
  added: EditorAnnotation[];
  removed: EditorAnnotation[];
  modified?: EditorAnnotation[];
}

/**
 * The message to show after an undo or redo whose change cannot be seen where
 * the person is looking, or null when it can (a visible change is its own
 * feedback). A change can be missed in two ways: every change is in another
 * mode ("Undid 3 event tags (visible in Events mode)"), or, in Shapes mode,
 * every shape it changed is on another frame ("Undid 1 shape on frame 52").
 * Without the message, one Ctrl+Z too many could remove a box on another frame
 * unnoticed. Ctrl+Z and the header's Undo and Redo buttons both use this, so
 * they show the same message.
 */
export function undoNotice(
  verb: 'Undid' | 'Redid',
  diff: StepDiff | null,
  mode: WorkspaceMode,
  frame: number,
): string | null {
  if (!diff) return null;
  const hidden = hiddenChangeSummary(diff, mode);
  if (hidden) {
    const plural = hidden.count === 1 ? '' : 's';
    return `${verb} ${hidden.count} ${hidden.noun}${plural} (visible in ${modeName(hidden.otherMode)} mode)`;
  }
  if (mode !== 'standard') return null;
  const shapes = [...diff.added, ...diff.removed, ...(diff.modified ?? [])].filter((a) =>
    belongsToMode(a.type, 'standard'),
  );
  if (shapes.length === 0 || shapes.some((a) => a.frameNumber === frame)) return null;
  const frames = shapes.map((a) => a.frameNumber);
  const where = stretchName(Math.min(...frames), Math.max(...frames));
  return `${verb} ${shapes.length} shape${shapes.length === 1 ? '' : 's'} on ${where}`;
}
