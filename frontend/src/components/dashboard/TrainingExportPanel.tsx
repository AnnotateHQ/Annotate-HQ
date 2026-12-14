import { useId, useMemo, useState } from 'react';
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import { Download, FolderDown, Loader2, Square, Trash2 } from 'lucide-react';
import type { Label } from '../../api/labels';
import {
  createTrainingExport,
  deleteTrainingExport,
  listMarkedSamples,
  listTrainingExports,
  stopTrainingExport,
  trainingExportLink,
  type FrameRun,
  type ExportSource,
  type MarkedSample,
  type TrainingExport,
} from '../../api/trainingExports';
import type { ClipSource } from '../../api/ai';
import { TRAINING_SOURCES, TRAINING_SOURCE_HELP, sourceTag } from '../../lib/trainingSource';
import { namingFor } from '../../lib/frameNaming';
import { formatNumber } from '../../lib/formatNumber';
import { fileSize } from '../../lib/fileSize';
import { extractErrorMessage } from '../../lib/apiErrors';
import { fetchLabelSamples, type SampleFrames } from '../../lib/finetuneCapture';
import { mergeLabelSamples, namesInWords } from '../../lib/yoloTraining';
import ClipsFromNote from './ClipsFromNote';
import {
  ALL_FRAMES,
  FRAME_PICK_MAX,
  framePickRequest,
  framePickValid,
  pickedFromSizes,
  type FramePick,
} from '../../lib/framePick';
import { useWorkspaceKind } from '../../hooks/useWorkspaceKind';
import { useSelectedSamples } from '../../hooks/useTrainingForm';
import { useMutateOnce } from '../../hooks/useMutateOnce';
import { useToastStore } from '@/stores/toastStore';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import FramePickField from '../finetune/FramePickField';

const VAL_SHARES = [0, 0.1, 0.2, 0.3];
/** The most frames one export takes (the server's limit). */
const MAX_EXPORT_FRAMES = FRAME_PICK_MAX.random;

type LabelList = { samples: SampleFrames[] };

/** A sample as the export takes it: its frames with shapes, and its events
 *  and texts with the frames they give. */
interface ExportSample {
  sampleId: string;
  sampleName: string;
  datasetId: string;
  datasetName: string;
  /** Its frames with shapes. */
  shapeFrames: Set<number>;
  /** The frames of its events and texts (MarkedSample.runs). */
  runs: FrameRun[];
  /** How many frames it gives: those with shapes, and those of its events
   *  and texts, each once. */
  frameCount: number;
  events: number;
  texts: number;
  sourceTag: string;
  note: string | null;
  /** For a video joined from clips, the videos its clips come from. */
  clipsFrom: ClipSource[];
}

/** What a choice gives, when events or text are exported too. */
function marksSourceHelp(source: ExportSource): string {
  switch (source) {
    case 'auto':
      return (
        'For each sample: its final set if it has one. If not, the final set its rule would ' +
        'build (the workspace’s, unless the sample has its own). If nobody annotated it, your ' +
        'own annotations.'
      );
    case 'final':
      return 'Only samples that have a final set.';
    case 'all':
      return (
        'Each annotator’s annotations. A reviewer’s correction replaces what it corrects; ' +
        'rejected annotations are left out.'
      );
    case 'mine':
      return 'Only your own annotations.';
  }
}

const NO_LISTS: SampleFrames[][] = [];
const NO_MARKS: MarkedSample[] = [];
const NO_SAMPLES: ExportSample[] = [];

/** The samples with shapes (each label's merged) and those with events or
 *  texts, one row per sample, by video and sample name. */
function mergeExportSamples(perLabel: SampleFrames[][], marked: MarkedSample[]): ExportSample[] {
  const out = new Map<string, ExportSample>();
  const joinTags = (...tags: string[]) =>
    [...new Set(tags.flatMap((t) => (t ? t.split(', ') : [])))].join(', ');
  for (const s of mergeLabelSamples(perLabel)) {
    out.set(s.sampleId, {
      sampleId: s.sampleId,
      sampleName: s.sampleName,
      datasetId: s.datasetId,
      datasetName: s.datasetName,
      shapeFrames: new Set(s.framesByNumber.keys()),
      runs: [],
      frameCount: 0,
      events: 0,
      texts: 0,
      sourceTag: s.sourceTag,
      note: s.note,
      clipsFrom: s.clipsFrom ?? [],
    });
  }
  for (const m of marked) {
    let row = out.get(m.sample_id);
    if (!row) {
      row = {
        sampleId: m.sample_id,
        sampleName: m.sample_name,
        datasetId: m.dataset_id,
        datasetName: m.dataset_name,
        shapeFrames: new Set(),
        runs: [],
        frameCount: 0,
        events: 0,
        texts: 0,
        sourceTag: '',
        note: null,
        clipsFrom: m.clips_from ?? [],
      };
      out.set(m.sample_id, row);
    }
    for (const run of m.runs) row.runs.push(run);
    row.events += m.events;
    row.texts += m.texts;
    // As for shapes, only a layer that gave something is named.
    if (m.events + m.texts > 0) row.sourceTag = joinTags(row.sourceTag, sourceTag(m));
    if (m.note) row.note = row.note ? `${row.note}\n${m.note}` : m.note;
  }
  const byName = (a: ExportSample, b: ExportSample) =>
    a.datasetName.localeCompare(b.datasetName) ||
    a.datasetId.localeCompare(b.datasetId) ||
    a.sampleName.localeCompare(b.sampleName) ||
    a.sampleId.localeCompare(b.sampleId);
  const rows = [...out.values()];
  for (const row of rows) row.frameCount = distinctFrames([row]);
  return rows.sort(byName);
}

/** How many frames samples of one video give, each frame once. A run of a
 *  long video has millions of frames: they are counted, never listed. */
function distinctFrames(samples: Pick<ExportSample, 'shapeFrames' | 'runs'>[]): number {
  let end = 0;
  for (const s of samples) {
    for (const f of s.shapeFrames) end = Math.max(end, f + 1);
    for (const [, last] of s.runs) end = Math.max(end, last + 1);
  }
  const seen = new Uint8Array(end);
  for (const s of samples) {
    for (const f of s.shapeFrames) seen[f] = 1;
    for (const [first, last, step] of s.runs) {
      if (step === 1) seen.fill(1, first, last + 1);
      else for (let f = first; f <= last; f += Math.max(1, step)) seen[f] = 1;
    }
  }
  let count = 0;
  for (const one of seen) count += one;
  return count;
}

/** How many frames each video gives, each once whichever of the samples
 *  give it, as the export writes them. */
function videoSizes(samples: ExportSample[]): number[] {
  const byVideo = new Map<string, ExportSample[]>();
  for (const s of samples) {
    const group = byVideo.get(s.datasetId);
    if (group) group.push(s);
    else byVideo.set(s.datasetId, [s]);
  }
  return [...byVideo.values()].map((group) => distinctFrames(group));
}

// Outside the component so that they keep their identity between renders.
const combineSamples = (results: UseQueryResult<LabelList>[]) => ({
  // Every label's list, or null until all have arrived.
  perLabel:
    results.length > 0 && results.every((r) => r.data) ? results.map((r) => r.data!.samples) : null,
  fetching: results.some((r) => r.isFetching),
  error: results.find((r) => r.error)?.error ?? null,
  refetch: () => results.forEach((r) => void r.refetch()),
});
const givesSomething = (s: ExportSample) => s.frameCount > 0 || s.events + s.texts > 0;

/**
 * Export for training: the workspace's annotations as a dataset to train a
 * model on: a ZIP of the frames as JPEG pictures, with the shapes as text
 * files and in the COCO format, the events as a JSON file and a table, the
 * text as JSON Lines, and part of the videos kept out of training as a
 * validation set. The samples are listed as in the training forms; a sample
 * with events gives every one of its own frames. Managers make exports; the
 * list shows each one's progress, and its download once it is made.
 */
export default function TrainingExportPanel({
  workspaceId,
  labels,
}: {
  workspaceId: string;
  labels: Label[];
}) {
  const id = useId();
  const qc = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const kind = useWorkspaceKind(workspaceId) ?? 'video';
  const ct = kind === 'ct';
  const naming = namingFor(kind);
  const videoWord = ct ? 'scan' : 'video';
  const videosWord = ct ? 'scans' : 'videos';

  const eventsWord = ct ? 'slice marks' : 'events';
  const groups = useMemo(
    () =>
      [
        { kind: 'shape', title: 'Shapes' },
        { kind: 'event', title: ct ? 'Slice marks' : 'Events' },
        { kind: 'text', title: 'Text' },
      ]
        .map((g) => ({ ...g, labels: labels.filter((l) => l.label_type === g.kind) }))
        .filter((g) => g.labels.length > 0),
    [labels, ct],
  );
  const { data: exports = [] } = useQuery({
    queryKey: ['training-exports', workspaceId],
    queryFn: () => listTrainingExports(workspaceId),
    // Follows an export being made.
    refetchInterval: (q) =>
      (q.state.data ?? []).some((e) => e.status === 'queued' || e.status === 'running')
        ? 3000
        : false,
  });

  // Unticked labels (everything starts ticked, new ones too).
  const [offLabels, setOffLabels] = useState<Set<string>>(new Set());
  const [source, setSource] = useState<ExportSource>('auto');
  const [textShapes, setTextShapes] = useState<'boxes' | 'outlines'>('boxes');
  const [valShare, setValShare] = useState(0.2);
  const [frames, setFrames] = useState<FramePick>(ALL_FRAMES);
  const [deleting, setDeleting] = useState<TrainingExport | null>(null);

  // By kind, as listed: shapes first, so their class numbers follow the list.
  const chosen = groups.flatMap((g) => g.labels).filter((l) => !offLabels.has(l.id));
  const chosenLabels = chosen.map((l) => l.id);
  const shapeIds = chosen.filter((l) => l.label_type === 'shape').map((l) => l.id);
  const markIds = chosen.filter((l) => l.label_type !== 'shape').map((l) => l.id);
  const names = namesInWords(chosen.map((l) => l.name));

  // The samples with shapes of the chosen labels, label by label, as the
  // detector form lists them (the same requests, so they share the answers).
  const listed = useQueries({
    queries: shapeIds.map((labelId) => ({
      queryKey: ['finetune-label-samples', workspaceId, labelId, source, '', 'boxes'],
      queryFn: () =>
        fetchLabelSamples(workspaceId, labelId, source, undefined, {
          outlines: false,
          boxes: true,
        }),
      staleTime: 30_000,
      retry: false,
      refetchOnWindowFocus: false,
    })),
    combine: combineSamples,
  });
  // The samples with events or texts of the chosen labels.
  const marked = useQuery({
    queryKey: ['training-export-marks', workspaceId, markIds, source],
    queryFn: () => listMarkedSamples(workspaceId, markIds, source),
    enabled: markIds.length > 0,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const perLabel = shapeIds.length > 0 ? listed.perLabel : NO_LISTS;
  const markList = markIds.length > 0 ? (marked.data ?? null) : NO_MARKS;
  const ready = perLabel !== null && markList !== null;
  const samples = useMemo(
    () => (perLabel && markList ? mergeExportSamples(perLabel, markList) : NO_SAMPLES),
    [perLabel, markList],
  );
  const listError = listed.error ?? (markIds.length > 0 ? marked.error : null);
  const fetching = listed.fetching || marked.isFetching;
  const tickable = samples.filter(givesSomething);
  const [selectedIds, setSelectedIds] = useSelectedSamples(samples, givesSomething);
  const selected = useMemo(
    () => samples.filter((s) => givesSomething(s) && selectedIds.has(s.sampleId)),
    [samples, selectedIds],
  );
  // The export writes each frame of a video once, whichever samples have it.
  const sizes = useMemo(() => videoSizes(selected), [selected]);
  const frameCount = sizes.reduce((n, size) => n + size, 0);
  const pickedCount = pickedFromSizes(sizes, frames);
  const tooMany = pickedCount > MAX_EXPORT_FRAMES;

  const busy = exports.some((e) => e.status === 'queued' || e.status === 'running');
  const refresh = () => qc.invalidateQueries({ queryKey: ['training-exports', workspaceId] });

  const create = useMutation({
    mutationFn: () =>
      createTrainingExport({
        workspace_id: workspaceId,
        label_ids: chosenLabels,
        // Every sample: none listed, so the request stays small.
        sample_ids: selected.length === tickable.length ? null : selected.map((s) => s.sampleId),
        source,
        text_shapes: textShapes,
        val_share: valShare,
        ...framePickRequest(frames),
      }),
    // Pending until the list shows the new export, so it cannot be started twice.
    onSuccess: () => refresh(),
    onError: (e) => toast('error', extractErrorMessage(e, 'The export could not start.')),
  });
  const createOnce = useMutateOnce(create);
  const stop = useMutation({
    mutationFn: (e: TrainingExport) => stopTrainingExport(e.id),
    onSettled: () => void refresh(),
    onError: (e) => toast('error', extractErrorMessage(e, 'The export could not be stopped.')),
  });
  const remove = useMutation({
    mutationFn: (e: TrainingExport) => deleteTrainingExport(e.id),
    onSettled: () => void refresh(),
    onError: (e) => toast('error', extractErrorMessage(e, 'The export could not be deleted.')),
  });
  const download = async (e: TrainingExport) => {
    try {
      const url = await trainingExportLink(e.id);
      // The browser saves the file itself (Content-Disposition: attachment).
      const a = document.createElement('a');
      a.href = url;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      toast('error', extractErrorMessage(err, 'The download could not start.'));
    }
  };

  const canStart =
    chosenLabels.length > 0 &&
    ready &&
    !fetching &&
    !listError &&
    selected.length > 0 &&
    framePickValid(frames) &&
    !tooMany &&
    !busy;
  const toggle = (set: Set<string>, value: string) => {
    const next = new Set(set);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return next;
  };

  return (
    <div className="space-y-4">
      <div className="page-section overflow-hidden">
        <div className="page-section-header band">
          <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-500">
            <FolderDown size={13} /> Export for training
          </h3>
        </div>
        <div className="space-y-4 p-4 text-sm">
          <p className="text-slate-600">
            {groups.every((g) => g.kind === 'shape')
              ? `Makes a ZIP file to train a model on: the ${naming.words} with shapes, as JPEG pictures, with their labels as text files and in the COCO format.`
              : `Makes a ZIP file to train a model on: the ${naming.words} as JPEG pictures; ${groups
                  .map((g) =>
                    g.kind === 'shape'
                      ? 'shapes as text files and in the COCO format'
                      : g.kind === 'event'
                        ? `${eventsWord} as a JSON file and a table`
                        : 'text as a JSON Lines file',
                  )
                  .join('; ')}.`}
          </p>

          {groups.length === 0 ? (
            <p className="text-slate-500">Create labels first.</p>
          ) : (
            <fieldset>
              <legend className="mb-1.5 font-medium text-slate-700">Labels</legend>
              <div className="space-y-1.5">
                {groups.map((g) => (
                  <div
                    key={g.kind}
                    role="group"
                    aria-label={g.title}
                    className="flex items-start gap-2"
                  >
                    <span className="w-20 shrink-0 pt-0.5 text-xs text-slate-500">{g.title}</span>
                    <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1.5">
                      {g.labels.map((l) => (
                        <label key={l.id} className="flex items-center gap-1.5 text-slate-700">
                          <input
                            type="checkbox"
                            checked={!offLabels.has(l.id)}
                            onChange={() => setOffLabels((s) => toggle(s, l.id))}
                          />
                          <span
                            className="inline-block h-2.5 w-2.5 rounded-sm"
                            style={{ backgroundColor: l.color }}
                            aria-hidden
                          />
                          {l.name}
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </fieldset>
          )}

          <label className="block font-medium text-slate-700">
            Annotations
            <select
              data-own-keys
              value={source}
              onChange={(e) => setSource(e.target.value as ExportSource)}
              className="mt-1.5 block w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-normal sm:w-1/2"
            >
              {TRAINING_SOURCES.filter((o) => o.value !== 'person').map((o) => (
                <option key={o.value} value={o.value}>
                  {o.value === 'all' && markIds.length > 0
                    ? 'Every annotator’s annotations'
                    : o.label}
                </option>
              ))}
            </select>
            <span className="mt-1 block text-xs font-normal text-slate-500">
              {markIds.length > 0 ? marksSourceHelp(source) : TRAINING_SOURCE_HELP[source]}
            </span>
          </label>

          {groups.length > 0 && (
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span id={`${id}-samples`} className="font-medium text-slate-700">
                  Samples
                </span>
                {tickable.length > 0 && (
                  <div className="flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      className="text-brand-600 hover:underline"
                      onClick={() => setSelectedIds(new Set(tickable.map((s) => s.sampleId)))}
                    >
                      All
                    </button>
                    <button
                      type="button"
                      className="text-slate-500 hover:underline"
                      onClick={() => setSelectedIds(new Set())}
                    >
                      None
                    </button>
                  </div>
                )}
              </div>
              {chosenLabels.length === 0 ? (
                <p className="py-1 text-xs text-slate-500">Tick at least one label.</p>
              ) : listError ? (
                <p className="py-1 text-xs text-red-600">
                  {extractErrorMessage(listError, 'Could not read the annotations.')}{' '}
                  <button
                    type="button"
                    className="text-brand-600 underline"
                    onClick={() => {
                      listed.refetch();
                      if (markIds.length > 0) void marked.refetch();
                    }}
                  >
                    Try again
                  </button>
                </p>
              ) : !ready ? (
                <div className="flex items-center gap-2 py-2 text-xs text-slate-400">
                  <Loader2 size={13} className="animate-spin" /> Finding samples with {names}{' '}
                  annotations…
                </div>
              ) : samples.length === 0 ? (
                <p className="py-1 text-xs text-amber-600">
                  No sample has <strong>{names}</strong>{' '}
                  {markIds.length > 0 ? 'annotations' : 'shapes'} from this choice.
                </p>
              ) : (
                <div
                  role="group"
                  aria-labelledby={`${id}-samples`}
                  className="max-h-44 divide-y divide-slate-50 overflow-y-auto rounded-lg border border-slate-200"
                >
                  {samples.map((s) => {
                    const n = s.frameCount;
                    const usable = givesSomething(s);
                    const checked = selectedIds.has(s.sampleId);
                    return (
                      <label
                        key={s.sampleId}
                        // In a narrow list the details go to a second line
                        // rather than squeezing the name to a letter.
                        className="flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-1.5 text-xs hover:bg-slate-50"
                      >
                        <input
                          type="checkbox"
                          disabled={!usable}
                          checked={checked && usable}
                          onChange={() => setSelectedIds((prev) => toggle(prev, s.sampleId))}
                        />
                        <span className="min-w-[8rem] flex-1 text-slate-700">
                          <span className="block truncate">
                            <span className="text-slate-400">{s.datasetName} / </span>
                            {s.sampleName}
                          </span>
                          {s.note && (
                            <span className="block whitespace-pre-line text-amber-600">
                              {s.note}
                            </span>
                          )}
                          <ClipsFromNote from={s.clipsFrom} />
                        </span>
                        <span className="ml-auto shrink-0 text-slate-400">
                          {s.sourceTag ? `${s.sourceTag} · ` : ''}
                          {naming.count(n)}
                          {s.events > 0 &&
                            ` · ${formatNumber(s.events)} ${s.events === 1 ? eventsWord.slice(0, -1) : eventsWord}`}
                          {s.texts > 0 &&
                            ` · ${formatNumber(s.texts)} text${s.texts === 1 ? '' : 's'}`}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor={`${id}-frames`} className="block font-medium text-slate-700">
                {naming.Words}
              </label>
              <div className="mt-1.5 space-y-1 text-xs">
                <FramePickField
                  id={`${id}-frames`}
                  value={frames}
                  onChange={setFrames}
                  naming={naming}
                  counts={ready ? { total: frameCount, picked: pickedCount } : null}
                  withWhat={markIds.length > 0 ? '' : 'with shapes'}
                  selectClassName="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
                  inputClassName="w-28 rounded-md border border-slate-300 px-3 py-2 text-sm"
                  noteClassName="text-slate-500"
                  errorClassName="text-red-600"
                />
                {tooMany && framePickValid(frames) && (
                  <p className="text-amber-600">
                    One export takes at most {naming.count(MAX_EXPORT_FRAMES)}.
                  </p>
                )}
              </div>
            </div>
            <label className="block font-medium text-slate-700">
              Validation set
              <select
                data-own-keys
                value={valShare}
                onChange={(e) => setValShare(Number(e.target.value))}
                className="mt-1.5 w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-normal"
              >
                {VAL_SHARES.map((v) => (
                  <option key={v} value={v}>
                    {v === 0 ? 'None' : `${v * 100}% of the ${videosWord}`}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-xs font-normal text-slate-500">
                {ct ? 'Scans' : 'Videos'} kept out of training, to test the model on {videosWord} it
                has not seen.
              </span>
            </label>
            {shapeIds.length > 0 && (
              <fieldset>
                <legend className="font-medium text-slate-700">Shapes in the text files</legend>
                <div className="mt-1.5 space-y-1">
                  <label className="flex items-center gap-1.5 text-slate-700">
                    <input
                      type="radio"
                      name={`${id}-text`}
                      checked={textShapes === 'boxes'}
                      onChange={() => setTextShapes('boxes')}
                    />
                    Boxes, for detection
                  </label>
                  <label className="flex items-center gap-1.5 text-slate-700">
                    <input
                      type="radio"
                      name={`${id}-text`}
                      checked={textShapes === 'outlines'}
                      onChange={() => setTextShapes('outlines')}
                    />
                    Outlines, for segmentation
                  </label>
                </div>
                <span className="mt-1 block text-xs text-slate-500">
                  One text file per picture. The COCO file has both boxes and outlines.
                </span>
              </fieldset>
            )}
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              className="btn-primary gap-1.5"
              disabled={!canStart || create.isPending}
              onClick={() => createOnce()}
            >
              {create.isPending ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <FolderDown size={14} />
              )}
              Export
            </button>
            {busy && (
              <span className="text-xs text-slate-500">
                An export is being made. Wait for it to end.
              </span>
            )}
          </div>
        </div>
      </div>

      {exports.length > 0 && (
        <div className="page-section overflow-hidden">
          <div className="page-section-header band">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Exports
            </h3>
            <span className="badge-slate">{exports.length}</span>
          </div>
          <ul className="divide-y divide-slate-50" aria-label="Exports">
            {exports.map((e) => (
              <ExportRow
                key={e.id}
                e={e}
                frameWords={naming.words}
                videoWord={videoWord}
                videosWord={videosWord}
                onStop={() => stop.mutate(e)}
                onDelete={() => setDeleting(e)}
                onDownload={() => void download(e)}
              />
            ))}
          </ul>
        </div>
      )}

      <ConfirmDialog
        open={deleting !== null}
        title="Delete this export?"
        message="Its file is deleted. You can make the export again later."
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          if (deleting) remove.mutate(deleting);
          setDeleting(null);
        }}
        onClose={() => setDeleting(null)}
      />
    </div>
  );
}

function ExportRow({
  e,
  frameWords,
  videoWord,
  videosWord,
  onStop,
  onDelete,
  onDownload,
}: {
  e: TrainingExport;
  frameWords: string;
  videoWord: string;
  videosWord: string;
  onStop: () => void;
  onDelete: () => void;
  onDownload: () => void;
}) {
  const when = new Date(e.created_at).toLocaleString();
  const active = e.status === 'queued' || e.status === 'running';
  const share = e.frames_total > 0 ? e.frames_done / e.frames_total : 0;
  return (
    <li className="flex flex-col gap-1.5 px-4 py-3 text-sm" data-testid="training-export">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-slate-800">
            {when}
            {e.created_by_name && <span className="text-slate-500"> · {e.created_by_name}</span>}
          </div>
          <div className="text-xs text-slate-500">
            {e.status === 'queued' && 'Waiting to start'}
            {e.status === 'running' &&
              (e.frames_total > 0
                ? `Reading ${frameWords}: ${formatNumber(e.frames_done)} of ${formatNumber(e.frames_total)}`
                : 'Reading the annotations')}
            {e.status === 'ready' &&
              `${formatNumber(e.frames_total)} pictures${e.objects > 0 ? ` · ${formatNumber(e.objects)} objects` : ''} · ${formatNumber(e.videos)} ${e.videos === 1 ? videoWord : videosWord}${e.file_size ? ` · ${fileSize(e.file_size)}` : ''}`}
            {e.status === 'stopped' && 'Stopped'}
            {e.status === 'failed' && <span className="text-red-600">{e.error}</span>}
          </div>
        </div>
        {e.status === 'ready' && (
          <button type="button" className="btn-secondary gap-1.5 text-xs" onClick={onDownload}>
            <Download size={13} /> Download
          </button>
        )}
        {active ? (
          <button type="button" className="btn-ghost gap-1 text-xs" onClick={onStop}>
            <Square size={12} /> Stop
          </button>
        ) : (
          <button
            type="button"
            className="btn-ghost p-1.5 text-slate-400 hover:text-red-600"
            onClick={onDelete}
            aria-label="Delete this export"
          >
            <Trash2 size={14} />
          </button>
        )}
      </div>
      {e.status === 'running' && e.frames_total > 0 && (
        <div
          className="h-1.5 overflow-hidden rounded bg-slate-100"
          role="progressbar"
          aria-valuenow={Math.round(share * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="h-full bg-brand-500" style={{ width: `${share * 100}%` }} />
        </div>
      )}
      {e.notes.length > 0 && (
        <details className="text-xs text-slate-500">
          <summary className="cursor-pointer">
            {e.notes.length} note{e.notes.length === 1 ? '' : 's'}
          </summary>
          <ul className="mt-1 space-y-0.5 pl-4">
            {e.notes.map((n, i) => (
              <li key={i}>
                <span className="text-slate-700">{n.sample}:</span> {n.note}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}
