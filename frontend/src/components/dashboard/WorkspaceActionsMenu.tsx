import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useInWindow } from '@/hooks/useInWindow';

export interface WorkspaceAction {
  label: string;
  icon: ReactNode;
  onSelect: () => void;
}

/**
 * The workspace page's "Workspace actions" button: a menu of what can be done
 * across the workspace's datasets. Like any menu, it closes on a click anywhere
 * else or on Escape.
 */
export default function WorkspaceActionsMenu({ actions }: { actions: WorkspaceAction[] }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useInWindow(menuRef, open);
  const close = useCallback(() => setOpen(false), []);
  useEscapeKey(close, open);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        className="btn-secondary gap-1.5"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        Workspace actions
        <ChevronDown size={14} />
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Workspace actions"
          className="absolute right-0 top-full z-30 mt-1 min-w-48 rounded-lg border border-slate-200 bg-white py-1 shadow-lg"
        >
          {actions.map((a) => (
            <button
              key={a.label}
              role="menuitem"
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-slate-800 hover:bg-slate-50"
              onClick={() => {
                setOpen(false);
                a.onSelect();
              }}
            >
              {a.icon}
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
