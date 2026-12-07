import type { ReactNode } from 'react';
import { X } from 'lucide-react';

/** The frame of a panel next to the picture (Track, Object detection,
 *  TotalSegmentator): a title bar with a close button, and the panel below it. */
export default function SidePanelShell({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <aside
      aria-label={title}
      className="w-72 flex-shrink-0 flex flex-col bg-white dark:bg-gray-800 border-r border-slate-300 dark:border-slate-500 overflow-hidden"
    >
      <div className="flex items-center justify-between px-3 py-2 border-b border-slate-200 dark:border-slate-700">
        <h2 className="text-sm font-semibold text-slate-700 dark:text-slate-200">{title}</h2>
        <button
          onClick={onClose}
          aria-label={`Close ${title}`}
          className="p-1 rounded hover:bg-slate-100 dark:hover:bg-gray-700 text-slate-500 dark:text-slate-400"
        >
          <X size={16} />
        </button>
      </div>
      <div className="flex-1 min-h-0">{children}</div>
    </aside>
  );
}
