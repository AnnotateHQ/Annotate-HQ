import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Layers, Loader2 } from 'lucide-react';
import { chooseScanSeries } from '@/api/media';
import { seriesChoice, seriesFacts, seriesName } from '@/lib/scanSeries';
import { useToastStore } from '@/stores/toastStore';
import { useMutateOnce } from '@/hooks/useMutateOnce';
import type { Dataset, ScanSeriesChoice } from '@/types';
import { extractErrorMessage, isUnreachableError } from '@/lib/apiErrors';

interface Props {
  datasetId: string;
  choice: ScanSeriesChoice;
  /** True for a manager, who is the one allowed to choose. */
  canChoose: boolean;
  /** Called with the datasets that will contain the series, this dataset first. */
  onChosen: (datasets: string[]) => void;
  /** Called when the person chooses to upload another file instead. */
  onUploadAnother?: () => void;
}

/**
 * Lets a manager choose which series of a multi-series DICOM zip to read.
 *
 * A zip exported from a PACS often contains several series (a scout, thin and thick slices,
 * other planes). The series are listed by series number, as DICOM viewers show them, with the
 * main axial series selected. Either one series is read, or each series goes into a dataset
 * of its own.
 */
export default function SeriesChooser({
  datasetId,
  choice,
  canChoose,
  onChosen,
  onUploadAnother,
}: Props) {
  const series = choice.choose_series;
  const [picked, setPicked] = useState(choice.suggested ?? series[0]?.uid ?? '');
  const toast = useToastStore((s) => s.add);
  const queryClient = useQueryClient();
  const titleId = useId();
  const choose = useMutation({
    mutationFn: (c: { seriesUid: string } | { each: true }) => chooseScanSeries(datasetId, c),
    onSuccess: (datasets) => {
      if (datasets.length > 1)
        toast('success', `${datasets.length} datasets, one per series, are being read`);
      onChosen(datasets);
    },
    onError: (err) => {
      const shown = toast('error', extractErrorMessage(err, 'The series could not be chosen'), {
        cause: err,
      });
      // The reply may be lost after the server made the choice, or someone else may have
      // chosen meanwhile. Reloading the dataset and the list removes the chooser when the
      // dataset is no longer waiting for a choice, instead of leaving it on screen where
      // choosing again would fail.
      void queryClient.invalidateQueries({ queryKey: ['dataset', datasetId] }).then(() => {
        // If the choice went through but its reply was lost, the chooser is gone and the scan
        // is being read, so the "server could not be reached" error no longer applies and is
        // removed too.
        const now = queryClient.getQueryData<Dataset>(['dataset', datasetId]);
        if (isUnreachableError(err) && now && !seriesChoice(now)) {
          useToastStore.getState().remove(shown);
        }
      });
      void queryClient.invalidateQueries({ queryKey: ['datasets'] });
    },
  });
  // One dataset per series: this dataset keeps the main axial series, and each other series
  // of more than one image gets its own dataset (single-image series such as scouts are left
  // out).
  const kept = series.find((s) => s.uid === choice.suggested) ?? series[0];
  const datasets = 1 + series.filter((s) => s !== kept && s.images > 1).length;
  const leftOut = series.some((s) => s !== kept && s.images === 1);
  const offerEach = datasets > 1;

  const chooseOnce = useMutateOnce(choose);
  return (
    <section className="page-section px-5 py-4" aria-labelledby={titleId}>
      <div className="flex items-start gap-3">
        <div className="w-8 h-8 rounded-lg bg-brand-50 flex items-center justify-center flex-shrink-0">
          <Layers size={16} className="text-brand-600" />
        </div>
        <div className="min-w-0">
          <h3 id={titleId} className="text-sm font-semibold text-slate-900">
            This zip has {series.length} series
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            {canChoose
              ? offerEach
                ? 'Choose the one to annotate, or make one dataset per series.'
                : 'Choose the one to annotate.'
              : 'A manager chooses which one to annotate.'}
          </p>
        </div>
      </div>

      <fieldset className="mt-3" disabled={!canChoose || choose.isPending}>
        <legend className="sr-only">Series</legend>
        <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
          {series.map((s) => (
            <li key={s.uid}>
              <label className="flex items-center gap-3 px-3 py-2 cursor-pointer hover:bg-slate-50 has-[:checked]:bg-brand-50/60">
                <input
                  type="radio"
                  name={`series-${datasetId}`}
                  value={s.uid}
                  checked={picked === s.uid}
                  onChange={() => setPicked(s.uid)}
                />
                <span className="mono w-10 flex-shrink-0 text-right text-slate-500">
                  {s.number ?? '–'}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-slate-900" title={seriesName(s)}>
                    {seriesName(s)}
                  </span>
                  <span className="block text-xs text-slate-500">{seriesFacts(s)}</span>
                </span>
                {s.uid === choice.suggested && (
                  <span className="badge-slate flex-shrink-0">Main axial</span>
                )}
              </label>
            </li>
          ))}
        </ul>
      </fieldset>

      {canChoose && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            className="btn-primary text-xs"
            disabled={!picked || choose.isPending}
            onClick={() => chooseOnce({ seriesUid: picked })}
          >
            {choose.isPending && <Loader2 size={12} className="animate-spin" />}
            Use this series
          </button>
          {offerEach && (
            <button
              className="btn-secondary text-xs"
              disabled={choose.isPending}
              onClick={() => chooseOnce({ each: true })}
            >
              One dataset per series ({datasets})
            </button>
          )}
          {onUploadAnother && (
            <button
              className="ml-auto text-xs text-slate-500 hover:text-slate-800"
              disabled={choose.isPending}
              onClick={onUploadAnother}
            >
              Upload another file
            </button>
          )}
        </div>
      )}
      {canChoose && offerEach && kept && (
        <p className="mt-2 text-xs text-slate-400">
          One dataset per series: this one takes {seriesName(kept)}, and each other series gets a
          new dataset named after it.
          {leftOut && ' Series of one image, like a scout, are left out.'}
        </p>
      )}
    </section>
  );
}
