import { useEffect, useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { isTopDialog, useDialogFocus } from './useDialogFocus';

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
  /**
   * Called on Enter in one of the dialog's one-line boxes, as Enter submits a
   * form. The caller does nothing when the dialog cannot be submitted yet (the
   * same check that disables its button).
   */
  onSubmit?: () => void;
  /** Shown before the title. */
  icon?: ReactNode;
  /** A line under the title. */
  subtitle?: string;
  /**
   * Take Escape before the page's own shortcuts see it. The editor's
   * window-wide shortcuts treat Escape as "cancel the current tool", so a
   * dialog over the editor closes on Escape without also resetting the tool.
   */
  captureEscape?: boolean;
}

/** The input types in which Enter submits the dialog (not a text area, a list or a
 *  checkbox, where Enter means something else or nothing). */
const ENTER_SUBMITS = new Set(['text', 'email', 'password', 'search', 'url', 'tel', 'number']);

export default function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  width,
  onSubmit,
  icon,
  subtitle,
  captureEscape = false,
}: Props) {
  const panelRef = useRef<HTMLDivElement>(null);
  // Whether the press that started this click landed on the backdrop itself.
  const pressedBackdrop = useRef(false);
  const titleId = useId();

  // Focus moves into the dialog on open, stays inside while it is open (Tab cycles), and
  // returns to the previously focused element on close.
  useDialogFocus(panelRef, open);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      // Only the dialog on top closes, so Escape in a dialog opened over another one does not
      // close both. Nothing closes while the page is kept inert behind the session panel.
      // Escape while an input method is composing only cancels the word.
      if (
        e.key === 'Escape' &&
        !e.isComposing &&
        isTopDialog(panelRef.current) &&
        !panelRef.current?.closest('[inert]')
      ) {
        if (captureEscape) e.stopPropagation();
        onClose();
      }
    };
    if (captureEscape) {
      window.addEventListener('keydown', handleKey, true);
      return () => window.removeEventListener('keydown', handleKey, true);
    }
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [open, onClose, captureEscape]);

  if (!open) return null;

  return (
    <div
      className="overlay-backdrop"
      // The dialog is rendered where it is placed, often inside a "space-y-*" stack whose top
      // margin would shift the fixed backdrop down and leave the top of the window uncovered.
      // An inline style wins over any such rule.
      style={{ margin: 0 }}
      onMouseDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        // Dismiss only when both the press and the release happen on the backdrop. A click
        // event fires on the nearest common ancestor of its mousedown and mouseup, so dragging
        // to select text inside the panel and releasing past its edge would report a click on
        // the backdrop and close the dialog mid-selection, losing whatever had been typed.
        if (e.target !== e.currentTarget || !pressedBackdrop.current) return;
        onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`overlay-panel outline-none ${width ?? 'max-w-lg'}`}
        onKeyDown={(e) => {
          if (!onSubmit || e.key !== 'Enter' || e.defaultPrevented) return;
          if (e.nativeEvent.isComposing || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
          const box = e.target;
          if (!(box instanceof HTMLInputElement) || !ENTER_SUBMITS.has(box.type)) return;
          // Only this dialog's own boxes, not those of one opened inside it.
          if (box.closest('[role="dialog"]') !== panelRef.current) return;
          e.preventDefault();
          onSubmit();
        }}
      >
        <div className="overlay-header" data-dialog-header>
          <div className="flex min-w-0 items-center gap-2">
            {icon}
            <div className="min-w-0">
              <h3 id={titleId} className="text-sm font-semibold text-slate-900 dark:text-white">
                {title}
              </h3>
              {subtitle && <p className="text-xs text-slate-500 dark:text-slate-400">{subtitle}</p>}
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors rounded hover:bg-slate-100 dark:hover:bg-gray-700"
          >
            <X size={16} />
          </button>
        </div>
        <div className="overlay-body">{children}</div>
        {footer && <div className="overlay-footer">{footer}</div>}
      </div>
    </div>
  );
}
