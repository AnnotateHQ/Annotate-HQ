import { useEffect, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',');
const FIELD =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled])';

/** The dialogs open right now, the top-most last. Only that one keeps focus
 *  and answers Escape. */
const openDialogs: HTMLElement[] = [];

/** The latest focus move in the page: the element that took focus and the one
 *  that had it. A dialog field with autoFocus takes focus before the dialog's
 *  effect runs, so on close focus goes back to the element it came from. */
let lastMove: { to: EventTarget | null; from: EventTarget | null } = { to: null, from: null };
if (typeof document !== 'undefined') {
  document.addEventListener(
    'focusin',
    (e) => {
      lastMove = { to: e.target, from: e.relatedTarget };
    },
    true,
  );
}

/** The element that had focus before the dialog opened. */
function focusBefore(panel: HTMLElement): HTMLElement | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  if (!panel.contains(active)) return active;
  // A field of the dialog with autoFocus already took it.
  return lastMove.to === active && lastMove.from instanceof HTMLElement ? lastMove.from : null;
}

/** Whether `panel` is the dialog on top (the one Escape should close). */
export function isTopDialog(panel: HTMLElement | null): boolean {
  return panel != null && openDialogs[openDialogs.length - 1] === panel;
}

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
}

/** Where focus goes when the dialog opens: the first field, else the first
 *  button of its content or its footer, else anything focusable in it. The
 *  header's close button comes last deliberately: Tab from it would start at
 *  the top of the form anyway, and Enter on it would discard the dialog. */
function initialTarget(panel: HTMLElement): HTMLElement {
  const field = panel.querySelector<HTMLElement>(FIELD);
  if (field) return field;
  const header = panel.querySelector('[data-dialog-header]');
  const outsideHeader = focusables(panel).find((el) => !header?.contains(el));
  return outsideHeader ?? focusables(panel)[0] ?? panel;
}

/**
 * Keyboard focus for a modal dialog.
 *
 * Marked aria-modal, a dialog promises that the page behind it is out of
 * reach. So Tab must not leave it, and the dialog must take focus when it
 * opens rather than leave a keyboard user on the button behind the backdrop.
 *
 * While `open`: focus moves into the panel (unless something in it already
 * took it, such as an autoFocus field), Tab and Shift+Tab cycle inside it, and
 * on close focus returns to the element that had it before. The panel needs
 * tabIndex={-1} so it can take focus itself when nothing in it is focusable.
 */
export function useDialogFocus(panelRef: RefObject<HTMLElement | null>, open: boolean): void {
  useEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    const before = focusBefore(panel);
    openDialogs.push(panel);
    if (!panel.contains(document.activeElement)) initialTarget(panel).focus();

    const onKeyDown = (e: KeyboardEvent) => {
      // For a dialog in a page kept inert behind the "Your session has ended" panel, Tab
      // belongs to the panel. Pulling focus back into a dialog that cannot take it would leave
      // the panel's own fields unreachable.
      if (e.key !== 'Tab' || !isTopDialog(panel) || panel.closest('[inert]')) return;
      const items = focusables(panel);
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!first || !last) {
        e.preventDefault();
        panel.focus();
      } else if (!panel.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (active === first || active === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const i = openDialogs.indexOf(panel);
      if (i >= 0) openDialogs.splice(i, 1);
      // Back to where the person was, unless they have moved on meanwhile.
      const now = document.activeElement;
      const lost = now == null || now === document.body || panel.contains(now);
      if (lost && before?.isConnected) before.focus();
    };
  }, [open, panelRef]);
}
