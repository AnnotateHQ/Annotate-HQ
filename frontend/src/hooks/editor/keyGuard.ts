import { pageTakesKeys } from '../../stores/authStore';

/**
 * Whether the editor should act on a key pressed now, for its window-wide
 * shortcuts (useEditorShortcuts, the canvas, AI Segment).
 *
 * It does not act while a modal dialog is open (Sample details, Ontology, All
 * shortcuts, the status prompt, the sign-in panel), or on a key pressed inside
 * any dialog. Otherwise keys pressed in a dialog would change the annotation
 * behind it without the user seeing it (Delete removing the selected shape,
 * Ctrl+Z undoing, Space playing the video). It also leaves Enter on a focused
 * button or link to the browser, which presses the button; otherwise Enter
 * would finish a polygon instead of pressing, for example, "Mark Complete".
 * Space still plays the video when a button has the focus: toolbar buttons
 * keep the focus after a click, and people expect Space to play.
 *
 * ``enterOnButtons``: the editor takes Enter on a button as well. Text mode
 * uses this: there Tab moves between frames, a button can only have the focus
 * because it was clicked, and Enter returns the focus to the text box.
 */
export function editorTakesKey(e: KeyboardEvent, enterOnButtons = false): boolean {
  if (!pageTakesKeys()) return false;
  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest('[role="dialog"]')) return false;
  if (document.querySelector('[role="dialog"][aria-modal="true"]')) return false;
  if (!enterOnButtons && e.key === 'Enter' && target?.closest('button, a[href], [role="button"]')) {
    return false;
  }
  return true;
}

/**
 * Whether a key was typed with AltGr. Windows reports AltGr as Ctrl+Alt, and
 * on French, German, Spanish and Nordic keyboards [ and ] are typed with it,
 * so such a key is the character it types, not a Ctrl or Alt shortcut.
 */
export function typedWithAltGr(e: { getModifierState(key: string): boolean }): boolean {
  return e.getModifierState('AltGraph');
}
