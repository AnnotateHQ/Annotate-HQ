import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, Film, Pencil, Scan, Settings, Trash2, X } from 'lucide-react';
import { renameDataset } from '@/api/datasets';
import { extractErrorMessage } from '@/lib/apiErrors';
import { MAX_LENGTH } from '@/lib/fieldChecks';
import { isBlankName } from '@/lib/names';
import { useToastStore } from '@/stores/toastStore';
import ExportCocoMenu from '@/components/dashboard/ExportCocoMenu';
import { namingFor, type FrameNaming } from '@/lib/frameNaming';
import { roundMm } from '@/lib/scanSeries';
import { QUALITY_LABELS, formatFps } from '@/lib/streamQuality';
import { formatDurationShort } from '@/lib/time';
import type { Dataset, ScanMeta } from '@/types';
import { formatNumber } from '@/lib/formatNumber';

interface Props {
  dataset: Dataset;
  thumbSrc: string | null;
  /** The text of the status badge: the dataset's status, or what it is waiting for. */
  statusLabel: string;
  videoStatus: Dataset['video_status'];
  /** The scan's metadata once the scan is ready, else null. */
  scan: ScanMeta | null;
  hasSamples: boolean;
  /** True when the person manages the workspace, which shows export, quality and delete. */
  canManage: boolean;
  naming: FrameNaming;
  onQuality: () => void;
  onDelete: () => void;
}

/** The dataset's name, with a button to rename it (managers and above, the server checks it). */
function DatasetName({ dataset }: { dataset: Dataset }) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const [name, setName] = useState<string | null>(null);
  const mut = useMutation({
    mutationFn: (next: string) => renameDataset(dataset.id, next),
    onSuccess: () => {
      setName(null);
      void queryClient.invalidateQueries({ queryKey: ['dataset', dataset.id] });
      void queryClient.invalidateQueries({ queryKey: ['datasets', dataset.workspace_id] });
      toast('success', 'Dataset renamed');
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to rename dataset'), { cause: err }),
  });
  if (name === null)
    return (
      <div className="group flex min-w-0 items-center gap-1">
        <h2
          className="text-base font-semibold text-slate-900 tracking-tight truncate"
          title={dataset.name}
        >
          {dataset.name}
        </h2>
        <button
          onClick={() => setName(dataset.name)}
          className="p-0.5 text-slate-300 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:text-brand-600 transition-all flex-shrink-0"
          title="Rename dataset"
          aria-label="Rename dataset"
        >
          <Pencil size={12} />
        </button>
      </div>
    );
  return (
    <form
      className="flex min-w-0 flex-1 items-center gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (isBlankName(name) || mut.isPending) return;
        if (name.trim() === dataset.name) setName(null);
        else mut.mutate(name.trim());
      }}
    >
      <input
        className="input py-0.5 text-sm flex-1 min-w-0"
        aria-label="Dataset name"
        value={name}
        maxLength={MAX_LENGTH.datasetName}
        onChange={(e) => setName(e.target.value)}
        autoFocus
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !e.nativeEvent.isComposing) setName(null);
        }}
      />
      <button
        type="submit"
        disabled={isBlankName(name) || mut.isPending}
        className="p-0.5 text-brand-600 hover:text-brand-800 disabled:text-slate-300"
        title="Save"
        aria-label="Save"
      >
        <Check size={14} />
      </button>
      <button
        type="button"
        onClick={() => setName(null)}
        className="p-0.5 text-slate-400 hover:text-slate-600"
        title="Cancel"
        aria-label="Cancel"
      >
        <X size={14} />
      </button>
    </form>
  );
}

/** The header of a dataset's page: thumbnail, name, status, video or scan details, and the
 *  manager's actions. */
export default function DatasetHeader({
  dataset,
  thumbSrc,
  statusLabel,
  videoStatus,
  scan,
  hasSamples,
  canManage,
  naming,
  onQuality,
  onDelete,
}: Props) {
  // The icon shown until a thumbnail exists, as on the dataset cards.
  const Placeholder = naming.thing === 'scan' ? Scan : Film;
  return (
    <div className="page-section px-5 py-4">
      {/* Wraps on a narrow screen, so that the buttons do not cover the name. */}
      <div className="flex flex-wrap items-start gap-4">
        {thumbSrc ? (
          <img
            src={thumbSrc}
            alt=""
            className="w-10 h-10 rounded-xl object-cover flex-shrink-0 bg-slate-200"
          />
        ) : (
          <div className="w-10 h-10 rounded-xl bg-brand-50 flex items-center justify-center flex-shrink-0">
            <Placeholder size={18} className="text-brand-600" />
          </div>
        )}
        <div className="flex-1 min-w-[12rem]">
          <div className="flex items-center gap-2 min-w-0">
            {canManage ? (
              <DatasetName dataset={dataset} />
            ) : (
              <h2
                className="text-base font-semibold text-slate-900 tracking-tight truncate"
                title={dataset.name}
              >
                {dataset.name}
              </h2>
            )}
            <span className="badge-slate flex-shrink-0">{statusLabel}</span>
          </div>
          {dataset.description && (
            // At most three lines, with the whole text on hover, so a long description (or one
            // without spaces) cannot stretch the card.
            <p
              className="text-xs text-slate-500 mt-0.5 line-clamp-3 [overflow-wrap:anywhere]"
              title={dataset.description}
            >
              {dataset.description}
            </p>
          )}
          {/* For a CT scan: the slice count, slice size and voxel size, instead of stream
              details. */}
          {scan && (
            <div
              data-testid="scan-info"
              className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2 text-xs text-slate-500"
            >
              <span className="mono">{namingFor('ct').count(scan.shape[0])}</span>
              <span className="text-slate-300">·</span>
              <span className="mono">
                {scan.shape[2]}×{scan.shape[1]}
              </span>
              <span className="text-slate-300">·</span>
              <span className="mono" title="Voxel size: across, front to back, between slices">
                {scan.spacing.map(roundMm).join(' × ')} mm
              </span>
              {(scan.modality || scan.description) && (
                <>
                  <span className="text-slate-300">·</span>
                  <span>{[scan.modality, scan.description].filter(Boolean).join(' · ')}</span>
                </>
              )}
            </div>
          )}
          {/* Compact video info */}
          {videoStatus === 'ready' && dataset.media_kind !== 'ct' && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2 text-xs text-slate-500">
              {dataset.frame_count != null && (
                <span className="mono">{formatNumber(dataset.frame_count)} frames</span>
              )}
              {dataset.fps != null && (
                <>
                  <span className="text-slate-300">·</span>
                  {/* The frame rate of the stream, which is the rate annotations
                      are keyed to. When it was reduced from the source, the
                      source rate follows in brackets, so two datasets cut from
                      the same source can be told apart. */}
                  <span className="mono" title="Frame rate of the stream you annotate">
                    {formatFps(dataset.fps)} fps
                    {dataset.source_fps != null && dataset.source_fps > dataset.fps + 0.5 && (
                      <span className="text-slate-400">
                        {' '}
                        (from {formatFps(dataset.source_fps)})
                      </span>
                    )}
                  </span>
                </>
              )}
              {dataset.stream_quality && (
                <>
                  <span className="text-slate-300">·</span>
                  {/* The resolution actually streamed. The source dimensions
                      follow in brackets when they differ, so a 4K video cut to
                      720p is distinguishable from one kept at 4K. */}
                  <span className="mono" title="Resolution of the stream you annotate">
                    {QUALITY_LABELS[dataset.stream_quality]}
                    {dataset.width && dataset.height && (
                      <span className="text-slate-400">
                        {' '}
                        (source {dataset.width}×{dataset.height})
                      </span>
                    )}
                  </span>
                </>
              )}
              {dataset.duration_seconds != null && (
                <>
                  <span className="text-slate-300">·</span>
                  <span className="mono">{formatDurationShort(dataset.duration_seconds)}</span>
                </>
              )}
            </div>
          )}
        </div>
        {/* Right-side actions: export + (manager) delete */}
        {(hasSamples || canManage) && (
          <div className="flex flex-wrap gap-2">
            {hasSamples && canManage && (
              <ExportCocoMenu datasetId={dataset.id} datasetName={dataset.name} video={dataset} />
            )}
            {canManage &&
              videoStatus === 'ready' &&
              dataset.stream_quality &&
              dataset.media_kind !== 'ct' && (
                <button
                  className="btn-secondary gap-1 text-xs py-1 px-2"
                  onClick={onQuality}
                  title="Change the resolution this video streams at"
                >
                  <Settings size={11} /> Video quality
                </button>
              )}
            {canManage && (
              <button
                className="btn-secondary gap-1 text-xs py-1 px-2 text-red-600 hover:border-red-300 hover:bg-red-50 disabled:opacity-50"
                onClick={onDelete}
                // Disabled until the name is loaded, because the confirmation asks the person to
                // type the name (as for deleting a workspace).
                disabled={!dataset.name}
                // The server reports pending until it has the whole file.
                title={
                  dataset.video_status === 'pending'
                    ? 'Delete this dataset'
                    : `Delete this dataset and its ${naming.thing}`
                }
              >
                <Trash2 size={11} /> Delete
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
