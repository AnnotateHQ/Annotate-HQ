import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { TrainingPerson, TrainingSource } from '../api/ai';
import type { Label } from '../api/labels';
import { useAuthStore } from '../stores/authStore';
import { useFinetuneSize } from './useFinetuneSize';
import { useWorkspaceKind } from './useWorkspaceKind';
import { useOpenedAt, useSelectedSamples, useTrainingPerson } from './useTrainingForm';
import type { useWorkspaceFinetune } from './useWorkspaceFinetune';
import {
  fetchLabelSamples,
  planTraining,
  unlockPlayback,
  type SampleFrames,
} from '../lib/finetuneCapture';
import { suggestedModelName, wherePart } from '../lib/modelName';
import { isBlankName } from '../lib/names';
import { ALL_FRAMES, framePickValid, type FramePick } from '../lib/framePick';

// Stable empty lists for the queries' defaults. A new `[]` on each render while
// a query is disabled would re-run the effects that depend on it at every render.
const NO_SAMPLES: SampleFrames[] = [];
const NO_PEOPLE: TrainingPerson[] = [];

const hasExamples = (s: SampleFrames) => s.exampleCount > 0;

/**
 * The Models page's SAM2 training choices: the label, the layer to train
 * from (and the person, for one person's layer), the model size, the samples
 * and the name.
 *
 * The state lives in this hook so that the dialog's footer can start the run,
 * as useWorkspaceYoloForm does for a detector.
 */
export function useWorkspaceSam2Form({
  workspaceId,
  shapeLabels,
  open,
  active,
  training,
}: {
  workspaceId: string;
  shapeLabels: Label[];
  /** Whether the dialog is open. The suggested name uses the time it opened. */
  open: boolean;
  /** True when the dialog shows SAM2 and nothing is running. The lists are
   *  fetched only then. */
  active: boolean;
  training: ReturnType<typeof useWorkspaceFinetune>;
}) {
  const [labelId, setLabelId] = useState('');
  const label = shapeLabels.find((l) => l.id === (labelId || shapeLabels[0]?.id));
  const [name, setName] = useState('');
  const [source, setSource] = useState<TrainingSource>('auto');
  const [frames, setFrames] = useState<FramePick>(ALL_FRAMES);
  const [size, setSize, sizes] = useFinetuneSize(useWorkspaceKind(workspaceId));
  const queriesOn = active && !!label;

  /** Resets the dialog to the first label and the suggested name. */
  const clear = () => {
    setLabelId('');
    setName('');
  };

  // The people who have drawn the label, for choosing one person's layer. It is
  // a separate query, so choosing someone does not change the list. The list is
  // the same whatever the layer, and is cheapest to fetch with the 'mine' layer.
  const peopleQuery = useQuery({
    queryKey: ['finetune-label-samples', workspaceId, label?.id, 'people'],
    queryFn: async () => (await fetchLabelSamples(workspaceId, label!.id, 'mine')).people,
    enabled: queriesOn && source === 'person',
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const people = peopleQuery.data ?? NO_PEOPLE;
  // A person chosen earlier (for another label, or the last time the dialog was
  // open) who has not drawn this label is replaced. The people list does not
  // depend on the chosen person, so a choice cannot trigger another one.
  const [person, setPerson] = useTrainingPerson(source, peopleQuery.data);

  /** Chooses another label, and clears the typed name and the chosen person. */
  const chooseLabel = (id: string) => {
    setLabelId(id);
    setName('');
    setPerson('');
  };
  const needsPerson = source === 'person' && !person;

  // The samples across the workspace that have examples of this label in that
  // layer, so the manager can pick a subset to train on instead of every video.
  const samplesQuery = useQuery({
    queryKey: [
      'finetune-label-samples',
      workspaceId,
      label?.id,
      source,
      // The person is part of the key only for one person's layer, so the
      // cached result for the other layers is not fetched again after someone
      // has been picked.
      source === 'person' ? person : '',
    ],
    // Fetches the objects, with their outlines only where they are cheap to
    // get. Outlines combined by a rule are computed when training starts
    // (withOutlines).
    queryFn: () =>
      fetchLabelSamples(workspaceId, label!.id, source, source === 'person' ? person : undefined, {
        outlines: false,
      }),
    enabled: queriesOn && !needsPerson,
    staleTime: 30_000,
    // Computing a workspace's layers takes a while. A failure is shown and
    // retried only on request: not three times in the background, and not again
    // each time the browser tab regains focus.
    retry: false,
    refetchOnWindowFocus: false,
  });
  const samples = samplesQuery.data?.samples ?? NO_SAMPLES;
  const [selectedIds, setSelectedIds] = useSelectedSamples(samples, hasExamples);

  // Only samples with examples count. A row listed only to show a note has
  // nothing to train on, and is not recorded among the model's samples.
  const selected = useMemo(
    () => samples.filter((s) => s.exampleCount > 0 && selectedIds.has(s.sampleId)),
    [samples, selectedIds],
  );
  // The plan the run will follow (the run also calls planTraining). With two
  // or more videos, one is kept aside to test the finished model. For
  // combined samples listed as pending, the run plans again once their outlines
  // are computed, and may then have fewer examples.
  const plan = useMemo(() => planTraining(selected, undefined, frames), [selected, frames]);

  // The name a model gets unless one is typed: the label, where the samples
  // come from, who trains it, and when (the time the dialog opened).
  const trainer = useAuthStore((st) => st.user?.full_name);
  const openedAt = useOpenedAt(open);
  const suggestion = suggestedModelName({
    labels: label?.name ?? '',
    where: wherePart(selected),
    person: trainer,
    at: openedAt,
  });

  // Starting is disabled while the list is refetched, since it may change
  // under the selection.
  // A run needs 2 examples to train on or more (useWorkspaceFinetune).
  const canStart =
    !!label &&
    !samplesQuery.isFetching &&
    selected.length > 0 &&
    framePickValid(frames) &&
    plan.trainExamples >= 2;
  const start = () => {
    if (!label) return;
    // On the click, while the page is on screen (see unlockPlayback).
    unlockPlayback();
    void training.run({
      samples: selected,
      labelId: label.id,
      labelName: label.name,
      // A name with no visible characters counts as empty.
      name: isBlankName(name) ? suggestion : name.trim(),
      size,
      source,
      personId: source === 'person' ? person : undefined,
      frames,
      // No epoch count is sent: the trainer picks it, and stops when the
      // validation score stops improving.
    });
  };

  return {
    label,
    chooseLabel,
    clear,
    source,
    setSource,
    size,
    setSize,
    sizes,
    person,
    setPerson,
    people,
    peopleListed: !!peopleQuery.data,
    needsPerson,
    samples,
    // Show the spinner only while there is nothing to show yet.
    samplesLoading:
      (samplesQuery.isFetching && !samplesQuery.data) || (needsPerson && peopleQuery.isFetching),
    samplesError: samplesQuery.error,
    refetchSamples: () => void samplesQuery.refetch(),
    selectedIds,
    setSelectedIds,
    selected,
    frames,
    setFrames,
    plan,
    name,
    setName,
    suggestion,
    canStart,
    start,
  };
}

export type WorkspaceSam2Form = ReturnType<typeof useWorkspaceSam2Form>;
