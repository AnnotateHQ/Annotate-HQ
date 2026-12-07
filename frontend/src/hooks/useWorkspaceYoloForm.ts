import { useMemo, useState } from 'react';
import { useQueries, type UseQueryResult } from '@tanstack/react-query';
import type { TrainingPerson, TrainingSource } from '../api/ai';
import type { Label } from '../api/labels';
import { useToastStore } from '../stores/toastStore';
import { useYoloSize } from './useFinetuneSize';
import { useOpenedAt, useSelectedSamples, useTrainingPerson } from './useTrainingForm';
import { droppedMessage } from './useWorkspaceFinetune';
import type { YoloTraining } from './useYoloTraining';
import {
  fetchLabelSamples,
  unlockPlayback,
  withOutlines,
  type SampleFrames,
} from '../lib/finetuneCapture';
import { captureVideoFrames } from '../lib/yoloCapture';
import {
  capYoloFrames,
  foldYoloVideos,
  frameTotal,
  labelsNeverShown,
  mergeLabelSamples,
  mergePeople,
} from '../lib/yoloTraining';
import { labelsPart, suggestedModelName, wherePart } from '../lib/modelName';
import { useAuthStore } from '../stores/authStore';
import { isBlankName } from '../lib/names';
import {
  ALL_FRAMES,
  framePickValid,
  pickVideoFrames,
  samplesWithFramesIn,
  type FramePick,
} from '../lib/framePick';

type LabelList = { samples: SampleFrames[]; people: TrainingPerson[] };

// Defined outside the hook so they are stable: the combined results keep their
// identity between renders, and the effects that read them run only when they
// change.
const combinePeople = (results: UseQueryResult<TrainingPerson[]>[]) => ({
  people:
    results.length > 0 && results.every((r) => r.data)
      ? mergePeople(results.map((r) => r.data!))
      : null,
  fetching: results.some((r) => r.isFetching),
});
const combineSamples = (results: UseQueryResult<LabelList>[]) => ({
  // Every label's list, or null until all have arrived. Otherwise a sample
  // could be counted for some labels only, and change while the person
  // chooses.
  perLabel:
    results.length > 0 && results.every((r) => r.data) ? results.map((r) => r.data!.samples) : null,
  fetching: results.some((r) => r.isFetching),
  error: results.find((r) => r.error)?.error ?? null,
  refetch: () => results.forEach((r) => void r.refetch()),
});
const hasFrames = (s: { framesByNumber: Map<number, unknown> }) => s.framesByNumber.size > 0;

/**
 * The Models page's YOLO training choices: the labels to detect, the layer,
 * the samples, the model size and the name.
 *
 * The state lives in this hook so that the dialog's footer can start the run.
 * The samples are fetched label by label, as the SAM2 form fetches them but
 * with drawn boxes included, then merged by sample and frame.
 */
export function useWorkspaceYoloForm({
  workspaceId,
  shapeLabels,
  defaultLabelId,
  active,
  training,
}: {
  workspaceId: string;
  /** The workspace's shape labels, in their order, which is the class order. */
  shapeLabels: Label[];
  /** The label ticked at first: the one the dialog has chosen for SAM2. */
  defaultLabelId: string;
  /** True when the dialog shows YOLO and nothing is running. The lists are
   *  fetched only then. */
  active: boolean;
  training: YoloTraining;
}) {
  const toast = useToastStore((s) => s.add);

  const [ticked, setTicked] = useState<string[] | null>(null);
  const chosen = new Set(ticked ?? (defaultLabelId ? [defaultLabelId] : []));
  const labels = shapeLabels.filter((l) => chosen.has(l.id));
  const labelIds = labels.map((l) => l.id);
  const [source, setSource] = useState<TrainingSource>('auto');
  const [frames, setFrames] = useState<FramePick>(ALL_FRAMES);
  const { size, setSize, sizes } = useYoloSize();
  const [name, setName] = useState('');

  const toggle = (id: string) => {
    const next = new Set(chosen);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setTicked([...next]);
    setName('');
  };
  /** Resets the ticked labels to the dialog's label when the dialog opens
   *  again. */
  const clear = () => {
    setTicked(null);
    setName('');
  };

  const { people, fetching: peopleFetching } = useQueries({
    queries: labelIds.map((labelId) => ({
      // The people who drew boxes or outlines of the label. The SAM2 list
      // counts outlines only, which would leave out someone who drew only
      // boxes.
      queryKey: ['finetune-label-samples', workspaceId, labelId, 'people', 'boxes'],
      queryFn: async () =>
        (await fetchLabelSamples(workspaceId, labelId, 'mine', undefined, { boxes: true })).people,
      enabled: active && source === 'person',
      staleTime: 30_000,
      retry: false,
      refetchOnWindowFocus: false,
    })),
    combine: combinePeople,
  });
  // The person who drew these labels most, unless the person already chosen
  // has drawn them too.
  const [person, setPerson] = useTrainingPerson(source, people);
  const needsPerson = source === 'person' && !person;
  const personId = source === 'person' ? person : undefined;

  const listed = useQueries({
    queries: labelIds.map((labelId) => ({
      queryKey: [
        'finetune-label-samples',
        workspaceId,
        labelId,
        source,
        source === 'person' ? person : '',
        'boxes',
      ],
      // Outlines combined by a rule are computed when training starts. Drawn
      // boxes are included, since a detector learns from boxes too.
      queryFn: () =>
        fetchLabelSamples(workspaceId, labelId, source, personId, {
          outlines: false,
          boxes: true,
        }),
      enabled: active && !needsPerson,
      staleTime: 30_000,
      retry: false,
      refetchOnWindowFocus: false,
    })),
    combine: combineSamples,
  });
  const perLabel = listed.perLabel;
  const samples = useMemo(() => mergeLabelSamples(perLabel ?? []), [perLabel]);

  const [selectedIds, setSelectedIds] = useSelectedSamples(samples, hasFrames);
  const selected = useMemo(
    () => samples.filter((s) => s.framesByNumber.size > 0 && selectedIds.has(s.sampleId)),
    [samples, selectedIds],
  );
  const videos = useMemo(() => foldYoloVideos(selected), [selected]);
  // The frames the choice of frames takes, then at most the limit of them.
  const picked = useMemo(() => pickVideoFrames(videos, frames), [videos, frames]);
  const frameCount = frameTotal(videos);
  const pickedCount = frameTotal(picked);
  const sentCount = frameTotal(capYoloFrames(picked));
  // The name the model gets unless one is typed: the labels it detects, where
  // the samples come from, who trains it, and when (the time the form opened).
  const trainer = useAuthStore((st) => st.user?.full_name);
  const openedAt = useOpenedAt(active);
  const placeholder = suggestedModelName({
    labels: labelsPart(labels.map((l) => l.name)),
    where: wherePart(selected),
    person: trainer,
    at: openedAt,
  });
  // Ticked labels that have no shapes in the chosen samples.
  const neverShown = useMemo(
    () =>
      selected.length
        ? labelsNeverShown(
            labels.map((l) => l.name),
            perLabel,
            new Set(selected.map((s) => s.sampleId)),
          )
        : [],
    [labels, perLabel, selected],
  );

  const canStart =
    labelIds.length > 0 &&
    !needsPerson &&
    !!perLabel &&
    !listed.fetching &&
    selected.length > 0 &&
    framePickValid(frames) &&
    // A detector needs 2 frames with objects or more (useYoloTraining).
    pickedCount >= 2 &&
    !training.busy;

  const start = () => {
    if (!canStart || !perLabel) return;
    // On the click, while the page is on screen (see unlockPlayback).
    unlockPlayback();
    const chosenIds = new Set(selected.map((s) => s.sampleId));
    void training.run({
      labelIds,
      name: isBlankName(name) ? placeholder : name.trim(),
      size,
      capture: async (ctx) => {
        // Compute the outlines the list deferred, label by label, for the
        // chosen samples only.
        const filled: SampleFrames[][] = [];
        const notes = new Map<string, string | null>();
        for (let c = 0; c < labelIds.length; c++) {
          const some = (perLabel[c] ?? []).filter(
            (s) => chosenIds.has(s.sampleId) && s.exampleCount > 0,
          );
          if (some.some((s) => s.pending)) ctx.progress(0, 'Combining the annotators’ shapes…');
          const got = await withOutlines(some, {
            workspaceId,
            labelId: labelIds[c]!, // loop-bounded
            source,
            personId,
            boxes: true,
          });
          if (!ctx.alive()) return { frames: [], samples: [] };
          filled.push(got.samples);
          for (const d of got.dropped) if (d.note) notes.set(d.sampleName, d.note);
        }
        const merged = mergeLabelSamples(filled).filter((s) => s.framesByNumber.size > 0);
        // A sample listed with shapes can end up with none once its
        // shapes are combined. A warning names such samples, so they
        // are not dropped silently.
        const gone = selected.filter((s) => !merged.some((m) => m.sampleId === s.sampleId));
        if (gone.length) {
          toast(
            'warning',
            droppedMessage(
              gone.map((s) => ({
                sampleName: s.sampleName,
                note: notes.get(s.sampleName) ?? null,
              })),
            ),
          );
        }
        const sent = capYoloFrames(pickVideoFrames(foldYoloVideos(merged), frames));
        return {
          frames: await captureVideoFrames(sent, ctx),
          // Only the samples with frames sent, after the choice of frames.
          samples: [
            ...new Set(
              samplesWithFramesIn(merged, sent).map((s) => `${s.sampleName} (${s.provenance})`),
            ),
          ],
        };
      },
    });
  };

  return {
    chosen,
    toggle,
    clear,
    labels,
    source,
    setSource,
    person,
    setPerson,
    people,
    peopleFetching,
    needsPerson,
    size,
    setSize,
    sizes,
    name,
    setName,
    placeholder,
    neverShown,
    samples,
    samplesLoading: (listed.fetching && !perLabel) || (needsPerson && peopleFetching),
    samplesFetching: listed.fetching,
    samplesError: listed.error,
    refetchSamples: listed.refetch,
    selectedIds,
    setSelectedIds,
    selected,
    frames,
    setFrames,
    frameCount,
    pickedCount,
    sentCount,
    canStart,
    start,
  };
}

export type WorkspaceYoloForm = ReturnType<typeof useWorkspaceYoloForm>;
