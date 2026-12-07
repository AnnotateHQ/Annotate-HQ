import { trainedOn } from '@/lib/finetuneSize';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Download, Loader2, Pencil, ScanSearch, Trash2 } from 'lucide-react';
import { deleteDetector, downloadDetector, type DetectorModel } from '../../api/ai';
import { useToastStore } from '@/stores/toastStore';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import ModelDescriptionDialog from './ModelDescriptionDialog';
import { formatEpochDate } from '@/lib/time';
import {
  YOLO_SIZE_NAME,
  detectorChoiceKey,
  yoloModelsKey,
  yoloScoreShort,
} from '../../lib/yoloTraining';
import { frameNaming } from '@/lib/frameNaming';
import { extractErrorMessage } from '@/lib/apiErrors';

interface Props {
  workspaceId: string;
  models: DetectorModel[];
  /** Managers describe, download and delete; everyone sees the list. */
  canManage: boolean;
  /** 'card': bordered rows, as the editor lists its models. 'row': rows that
   *  show their buttons on hover, as the Models page does. */
  variant: 'card' | 'row';
  /** Every label's name, by id. Given, each detector shows its labels' current names and the
   *  labels Detect uses it for. */
  labelNames?: Map<string, string>;
}

/**
 * A workspace's YOLO detectors. Each label of the workspace can have one that Detect uses
 * for it (chosen on the Models page); otherwise one is chosen each time objects are detected.
 */
export default function YoloModelList({
  workspaceId,
  models,
  canManage,
  variant,
  labelNames,
}: Props) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const [deleting, setDeleting] = useState<DetectorModel | null>(null);
  const [describing, setDescribing] = useState<DetectorModel | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const deleteMut = useMutation({
    mutationFn: ({ id, password }: { id: string; password: string }) =>
      deleteDetector(id, workspaceId, password),
    onSuccess: (_data, { id }) => {
      queryClient.setQueryData<DetectorModel[]>(yoloModelsKey(workspaceId), (old) =>
        old?.filter((m) => m.model_id !== id),
      );
      // The labels it was chosen for go back to no detector.
      void queryClient.invalidateQueries({ queryKey: detectorChoiceKey(workspaceId) });
      setDeleting(null);
      toast('success', 'Detector deleted');
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to delete the detector'), { cause: err }),
  });

  const handleDownload = async (m: DetectorModel) => {
    setDownloadingId(m.model_id);
    try {
      await downloadDetector(m.model_id, workspaceId, m.name);
    } catch (err) {
      toast('error', extractErrorMessage(err, 'Failed to download the detector'), { cause: err });
    } finally {
      setDownloadingId(null);
    }
  };

  const card = variant === 'card';
  // In 'row' mode the buttons appear on hover, like the SAM2 model rows on the same page.
  const reveal = card
    ? ''
    : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100';

  return (
    <>
      <div className={card ? 'space-y-2' : 'divide-y divide-slate-50 dark:divide-slate-700'}>
        {models.map((m) => {
          const date = m.created_at ? formatEpochDate(m.created_at) : null;
          const labels = m.classes
            .map((c) => (c.label_id && labelNames?.get(c.label_id)) || c.label_name)
            .filter(Boolean)
            .join(', ');
          const usedFor = labelNames
            ? (m.used_for_labels ?? [])
                .map((id) => labelNames.get(id))
                .filter((n): n is string => !!n)
            : [];
          return (
            <div
              key={m.model_id}
              className={
                // On a phone the buttons go on a line of their own, so the name keeps its width.
                card
                  ? 'flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-slate-200 px-3 py-2.5 sm:flex-nowrap dark:border-slate-700'
                  : 'group flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 transition-colors hover:bg-slate-50/50 sm:flex-nowrap dark:hover:bg-gray-800'
              }
            >
              <ScanSearch size={14} className="shrink-0 text-slate-300" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium text-slate-800 dark:text-slate-100">
                  {m.name}
                </div>
                {m.description && (
                  <div
                    className="line-clamp-2 text-xs text-slate-600 [overflow-wrap:anywhere] dark:text-slate-300"
                    title={m.description}
                  >
                    {m.description}
                  </div>
                )}
                <div className="truncate text-xs text-slate-400" title={labels}>
                  finds{' '}
                  <span className="font-medium text-slate-500 dark:text-slate-400">
                    {labels || 'no labels'}
                  </span>{' '}
                  · {YOLO_SIZE_NAME[m.model_size] ?? m.model_size} ·{' '}
                  {m.uploaded ? 'uploaded' : frameNaming().count(trainedOn(m) ?? 0)}
                  {m.created_by && <> · by {m.created_by}</>}
                  {date && <> · {date}</>}
                </div>
                <div className="truncate text-xs text-slate-400">
                  {m.uploaded
                    ? `from ${m.source_file || 'a file'}, not trained here`
                    : yoloScoreShort(m)}
                </div>
                {usedFor.length > 0 && (
                  <div className="truncate text-xs text-brand-700" title={usedFor.join(', ')}>
                    used for {usedFor.join(', ')}
                  </div>
                )}
              </div>
              {canManage && (
                <div className="flex shrink-0 items-center gap-3 max-sm:w-full max-sm:justify-end">
                  <button
                    onClick={() => setDescribing(m)}
                    className={`shrink-0 p-1.5 text-slate-300 transition-colors hover:text-brand-600 dark:hover:text-brand-200 ${reveal}`}
                    title="Edit description"
                    aria-label={`Edit the description of ${m.name}`}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    onClick={() => void handleDownload(m)}
                    disabled={downloadingId === m.model_id}
                    className={`shrink-0 p-1.5 text-slate-300 transition-colors hover:text-brand-600 dark:hover:text-brand-200 disabled:opacity-100 ${reveal}`}
                    title="Download the detector: a ZIP with its weights and training report"
                    aria-label={`Download ${m.name}`}
                  >
                    {downloadingId === m.model_id ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <Download size={13} />
                    )}
                  </button>
                  <button
                    onClick={() => setDeleting(m)}
                    className={`shrink-0 p-1.5 text-slate-300 transition-colors hover:text-red-500 dark:hover:text-red-400 ${reveal}`}
                    title="Delete detector"
                    aria-label={`Delete ${m.name}`}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={(password) => {
          if (deleting) deleteMut.mutate({ id: deleting.model_id, password });
        }}
        title="Delete detector"
        message={`Delete "${deleting?.name}"? This cannot be undone.`}
        confirmLabel="Delete"
        danger
        askPassword
        loading={deleteMut.isPending}
      />
      <ModelDescriptionDialog
        workspaceId={workspaceId}
        kind="detector"
        model={describing}
        onClose={() => setDescribing(null)}
      />
    </>
  );
}
