import { useEffect } from 'react';
import { pageTakesKeys } from '@/stores/authStore';
import Modal from '@/components/ui/Modal';
import { useIsScan } from '@/stores/editor/scanStore';

interface KeybindModalProps {
  onClose: () => void;
}

interface Bind {
  keys: string[];
  /** Separator between keys: '+' for a chord (Ctrl+Z), '/' for alternatives (Q/E). */
  sep?: '+' | '/';
  action: string;
}

interface Section {
  title: string;
  note?: string;
  binds: Bind[];
}

// The mouse and keys of a CT scan's three views.
const scanViews: Section = {
  title: 'Views',
  binds: [
    { keys: ['Wheel', '↑', '↓'], sep: '/', action: 'Previous / next slice of the active view' },
    { keys: ['PgUp', 'PgDn'], sep: '/', action: 'Back / forward 10 slices of the active view' },
    { keys: ['Click'], action: 'On a side view: go to that point' },
    { keys: ['Shift', 'Drag'], sep: '+', action: 'Measure a length' },
    { keys: ['Right-drag'], action: 'Window level and width (Select tool)' },
  ],
};

// Kept deliberately short and accurate: only the shortcuts people actually use.
// The wording follows what is open, a video's frames or a CT scan's slices (on a
// scan, tools 2 and 4 paint and erase instead of drawing boxes and points).
const sections = (scan: boolean): Section[] => [
  {
    title: scan ? 'Slices' : 'Playback',
    binds: [
      { keys: ['Space'], action: 'Play / pause' },
      { keys: ['Q', 'E'], sep: '/', action: `Previous / next ${scan ? 'slice' : 'frame'}` },
      {
        keys: ['Tab'],
        action: `Next ${scan ? 'slice' : 'frame'} in Text mode, from the text box too`,
      },
      { keys: ['C', 'V'], sep: '/', action: `Back / forward 10 ${scan ? 'slices' : 'frames'}` },
      {
        keys: ['A', 'D'],
        sep: '/',
        action: scan
          ? 'Previous / next sampled slice on a sample of chosen slices, otherwise the previous / next annotation visible on the timeline (follows the timeline filter)'
          : 'Previous / next sampled frame on a sampled clip, otherwise the previous / next annotation visible on the timeline (follows the timeline filter)',
      },
      { keys: ['Home', 'End'], sep: '/', action: `First / last ${scan ? 'slice' : 'frame'}` },
    ],
  },
  ...(scan ? [scanViews] : []),
  {
    title: 'Tools',
    note: 'Press the number, then pick a label',
    binds: [
      { keys: ['1'], action: 'Polygon' },
      { keys: ['2'], action: scan ? 'Paint' : 'Rectangle' },
      { keys: ['3'], action: 'AI Segment (SAM2)' },
      { keys: ['4'], action: scan ? 'Erase' : 'Point' },
      { keys: ['N'], action: 'Issue' },
      { keys: ['G'], action: 'Group' },
      { keys: ['Alt', 'J'], sep: '+', action: 'Cut a shape in two' },
    ],
  },
  {
    title: scan ? 'Slice marks mode' : 'Events mode',
    binds: [
      {
        keys: ['1-9', '0'],
        sep: '/',
        action: scan
          ? 'Mark this slice with a slice mark label (0 is the tenth)'
          : 'Tag this frame with an event label (0 is the tenth)',
      },
      {
        keys: ['Enter'],
        action: scan
          ? 'Mark this slice with the current label'
          : 'Tag this frame with the current label',
      },
      {
        keys: ['[', ']'],
        sep: '/',
        action: scan
          ? 'Start / end a slice range, then pick its label'
          : 'Start / end an event range, then pick its label',
      },
    ],
  },
  {
    title: 'Draw & edit',
    binds: [
      { keys: ['Click'], action: 'Add point / vertex' },
      { keys: ['Shift'], action: 'Continuous drawing while pressed' },
      { keys: ['W'], action: 'Finish shape / resume drawing' },
      { keys: ['Enter'], action: 'Finish polygon' },
      { keys: ['Drag vertex'], action: 'Reshape a polygon' },
      { keys: ['R'], action: 'Delete hovered vertex or shape' },
      { keys: ['Alt', 'Click'], sep: '+', action: 'Delete a vertex' },
      { keys: ['Shift', 'Click'], sep: '+', action: 'Redraw part of an outline from a vertex' },
      { keys: ['T', 'Del'], sep: '/', action: 'Delete selected' },
      { keys: ['Esc'], action: 'Cancel / deselect' },
    ],
  },
  {
    title: 'General',
    binds: [
      { keys: ['Ctrl', 'Z'], sep: '+', action: 'Undo' },
      { keys: ['Ctrl', 'Shift', 'Z'], sep: '+', action: 'Redo' },
      { keys: ['Ctrl', 'Y'], sep: '+', action: 'Redo' },
      { keys: ['Ctrl', 'S'], sep: '+', action: 'Save' },
      { keys: ['+', '−'], sep: '/', action: 'Zoom in / out' },
      // On a CT scan the wheel alone moves through the slices.
      scan
        ? { keys: ['Ctrl', 'Wheel'], sep: '+', action: 'Zoom in / out at the mouse' }
        : { keys: ['Wheel'], action: 'Zoom in / out at the mouse' },
      { keys: ['Drag'], action: 'Pan the view when zoomed in (from empty space)' },
      { keys: ['Alt', 'Drag'], sep: '+', action: 'Pan the view from anywhere' },
      { keys: ['Double-click'], action: 'Reset zoom and pan' },
      { keys: ['Right-click'], action: 'Context menu' },
      { keys: ['F1', '?'], sep: '/', action: 'Toggle this help' },
    ],
  },
];

function Kbd({ children }: { children: string }) {
  return (
    <kbd className="inline-flex items-center justify-center min-w-[1.375rem] h-[1.375rem] px-1.5 text-[0.6875rem] font-medium font-mono rounded bg-slate-100 dark:bg-gray-800 border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 shadow-[0_1px_0_0_rgba(0,0,0,0.06)]">
      {children}
    </kbd>
  );
}

export default function KeybindModal({ onClose }: KeybindModalProps) {
  const isScan = useIsScan();
  // F1 and ? also close the list, as its header says. The editor's shortcuts
  // open it with those keys but ignore keys while a dialog is open, so the list
  // handles them itself, in the capture phase, as it does Escape.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'F1' && e.key !== '?') return;
      if (e.ctrlKey || e.metaKey || e.altKey || !pageTakesKeys()) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [onClose]);
  return (
    <Modal
      open
      onClose={onClose}
      title="Keyboard Shortcuts"
      subtitle="Press F1 or ? to toggle"
      width="max-w-[40rem]"
      captureEscape
    >
      <div className="grid grid-cols-2 gap-4">
        {sections(isScan).map(({ title, note, binds }) => (
          <div
            key={title}
            className="rounded-lg bg-[#f6f8f6] dark:bg-gray-900 border border-slate-200 dark:border-slate-700 p-3.5"
          >
            <h3 className="text-[0.6875rem] font-semibold text-brand-600 dark:text-brand-200 uppercase tracking-widest">
              {title}
            </h3>
            {note && <p className="text-[0.625rem] text-slate-400 mb-2 mt-0.5">{note}</p>}
            <div className={note ? 'space-y-1.5' : 'space-y-1.5 mt-2.5'}>
              {binds.map(({ keys, sep, action }) => (
                <div key={action} className="flex items-center justify-between gap-3 py-0.5">
                  <span className="text-[0.75rem] text-slate-700 dark:text-slate-200 leading-tight">
                    {action}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    {keys.map((k, i) => (
                      <span key={i} className="flex items-center gap-1">
                        {i > 0 && (
                          <span className="text-[0.625rem] text-slate-400">{sep ?? '+'}</span>
                        )}
                        <Kbd>{k}</Kbd>
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}
