import { useCallback, useEffect, useRef, useState } from 'react';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useInWindow } from '@/hooks/useInWindow';
import { ChevronDown, Download, Loader2 } from 'lucide-react';
import { downloadExport, type ExportContent } from '@/api/exports';
import { useToastStore } from '@/stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';
import { saveBlob } from '@/lib/saveBlob';
import { ownSizeChoice } from '@/lib/hls';
import { sizeText } from '@/lib/cocoImport';

const CHOICES: { content: ExportContent; title: string; detail: string }[] = [
  {
    content: 'final',
    title: 'Final set only',
    detail: "Per sample, the annotators' work combined by the rule.",
  },
  {
    content: 'all',
    title: 'All layers + final set',
    detail: "Every annotator's work and the final set, each annotation marked final or not.",
  },
];

/**
 * The dataset's "Export COCO" button.
 *
 * Clicking it opens a menu of the two export choices. Each one downloads a ZIP with one COCO
 * file per sample. For a video whose own size is not the size its shapes are
 * stored at, a box below them chooses the video's own size.
 */
export default function ExportCocoMenu({
  datasetId,
  datasetName,
  video,
}: {
  datasetId: string;
  datasetName?: string;
  /** The dataset's size and kind, for the choice of the video's own size. */
  video?: { width?: number | null; height?: number | null; media_kind?: string };
}) {
  const toast = useToastStore((s) => s.add);
  const [open, setOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const sizeChoice = video ? ownSizeChoice(video) : null;
  const [atOwnSize, setAtOwnSize] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useInWindow(menuRef, open);

  // Like any menu, it closes on a click anywhere else or on Escape.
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

  const run = async (content: ExportContent) => {
    setOpen(false);
    setExporting(true);
    try {
      const own = sizeChoice && atOwnSize ? sizeChoice.own : null;
      const blob = await downloadExport(datasetId, content, own ? 'native' : 'stored');
      saveBlob(
        blob,
        `${datasetName ?? 'export'}_${content}_coco${own ? `_${own.width}x${own.height}` : ''}.zip`,
      );
      toast(
        'success',
        content === 'final'
          ? 'Final sets downloaded. final_set_status.csv in the ZIP says which ' +
              "samples' final sets are built."
          : 'COCO export downloaded',
      );
    } catch (err) {
      toast('error', extractErrorMessage(err, 'Export failed'), { cause: err });
    } finally {
      setExporting(false);
    }
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        disabled={exporting}
        className="btn-secondary gap-1 text-xs py-1 px-2"
        title="Download all samples as COCO (a ZIP with one file per sample)"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {exporting ? <Loader2 size={11} className="animate-spin" /> : <Download size={11} />}
        Export COCO
        <ChevronDown size={11} />
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="What to export"
          className="absolute right-0 top-full z-30 mt-1 w-72 rounded-lg border border-slate-200 bg-white py-1 shadow-lg"
        >
          {CHOICES.map((c) => (
            <button
              key={c.content}
              role="menuitem"
              className="block w-full px-3 py-2 text-left hover:bg-slate-50"
              onClick={() => void run(c.content)}
            >
              <span className="block text-xs font-medium text-slate-800">{c.title}</span>
              <span className="block text-[0.6875rem] text-slate-500">{c.detail}</span>
            </button>
          ))}
          {sizeChoice && (
            <label
              className="flex cursor-pointer items-center gap-2 border-t border-slate-100 px-3 py-2 text-xs text-slate-700"
              title={`Otherwise at ${sizeText(sizeChoice.stored)}, the resolution the shapes are stored at`}
            >
              <input
                type="checkbox"
                checked={atOwnSize}
                onChange={(e) => setAtOwnSize(e.target.checked)}
              />
              Original video resolution, {sizeText(sizeChoice.own)}
            </label>
          )}
        </div>
      )}
    </div>
  );
}
