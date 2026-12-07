import type { EditorAnnotation, ToolId, WorkspaceMode } from '@/stores/editor/types';
import { SHAPE_DRAWING_TOOLS } from './tools';
import { eventWords } from './eventWords';
import { isScanNow } from './frameNaming';

/**
 * Whether an annotation belongs to the mode the editor is currently in.
 *
 * Events are tags, which have a frame but no geometry. Texts belong to Text
 * mode, and shapes are everything else. The modes therefore partition a sample
 * cleanly, and switching mode changes what you are looking at, not only which
 * tools are available: shapes left on screen in Events mode would be clutter
 * you cannot act on.
 *
 * Shared rather than inlined because the canvas and the object list have to
 * agree. A shape listed in the panel but missing from the frame, or the
 * reverse, looks like data loss to the person looking at it.
 */
export function belongsToMode(type: EditorAnnotation['type'], mode: WorkspaceMode): boolean {
  return modeOf(type) === mode;
}

function modeOf(type: EditorAnnotation['type']): WorkspaceMode {
  return type === 'tag' ? 'events' : type === 'text' ? 'text' : 'standard';
}

/** The name of a mode, as the header has it (Slice marks on a CT scan). */
export function modeName(mode: WorkspaceMode): string {
  return mode === 'events' ? eventWords(isScanNow()).mode : mode === 'text' ? 'Text' : 'Shapes';
}

function modeNoun(mode: WorkspaceMode): string {
  if (mode === 'events') return isScanNow() ? 'slice mark' : 'event tag';
  return mode === 'text' ? 'text' : 'shape';
}

/**
 * Whether a tool may be ACTIVATED in the current mode. This mirrors
 * belongsToMode, for tools instead of their output. A tool that creates what
 * the mode hides (the polygon tool in Events, the tag tool in Shapes) would
 * produce work that disappears as it is made: a user who presses W or a number
 * key out of habit draws, sees nothing appear, and draws again. Neutral tools
 * (select, comment, delete-range…) are allowed in every mode.
 */
export function toolBelongsToMode(tool: ToolId, mode: WorkspaceMode): boolean {
  if (tool === 'tag') return mode === 'events';
  if (SHAPE_DRAWING_TOOLS.has(tool)) return mode === 'standard';
  return true;
}

/**
 * Describes an undo/redo step whose changes are all invisible in the current
 * mode, or returns null when any of it is on screen (a visible change is its
 * own feedback).
 *
 * Undo history spans all modes. An annotator who tags a hundred frames,
 * switches to Shapes, and presses Ctrl+Z one time too many removes all hundred
 * tags with no visible difference. The caller shows this summary as a toast,
 * so the change is not silent.
 */
export function hiddenChangeSummary(
  diff: { added: EditorAnnotation[]; removed: EditorAnnotation[]; modified?: EditorAnnotation[] },
  mode: WorkspaceMode,
): { count: number; noun: string; otherMode: WorkspaceMode } | null {
  // Modified annotations count like added and removed ones: a vertex drag
  // keeps the id, and undoing it from another mode is just as invisible as
  // undoing a deletion.
  const changed = [...diff.added, ...diff.removed, ...(diff.modified ?? [])];
  if (changed.length === 0) return null;
  if (changed.some((a) => belongsToMode(a.type, mode))) return null;
  const otherMode = modeOf(changed[0]!.type);
  return { count: changed.length, noun: modeNoun(otherMode), otherMode };
}
