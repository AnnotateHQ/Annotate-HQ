import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getModelChoice, listFinetuneModels } from '../api/ai';
import type { BaseSize, FinetuneModel, ModelChoice } from '../api/ai';
import { fetchLabels, type Label } from '../api/labels';
import { useEditorUIStore } from '../stores/editor';
import { queryClient } from '@/queryClient';

/**
 * Keeps the editor's per-label fine-tuned model map in sync with the workspace's model choice,
 * set on the Models page or with the Pair buttons, so AI Segment and propagation use
 * the model the team chose for each label, across sessions.
 */
export function useFinetuneSync(workspaceId: string | undefined) {
  // Always fetched again on editor entry: the choice changes on another page.
  const { data: models } = useQuery({
    queryKey: ['finetune-models', workspaceId],
    queryFn: () => listFinetuneModels(workspaceId!),
    enabled: !!workspaceId,
    refetchOnMount: 'always',
  });
  const { data: choice } = useQuery({
    queryKey: ['finetune-choice', workspaceId],
    queryFn: () => getModelChoice(workspaceId!),
    enabled: !!workspaceId,
    refetchOnMount: 'always',
  });
  const { data: labels } = useQuery({
    queryKey: ['labels', workspaceId],
    queryFn: () => fetchLabels(workspaceId!),
    enabled: !!workspaceId,
  });

  useEffect(() => {
    if (!models || !labels || !choice) return;
    // Replace the whole map from the source of truth (the saved choice).
    useEditorUIStore.setState({
      finetuneModelByLabel: modelsByLabel(models, labels, choice),
      baseSizeByLabel: sizesByLabel(labels, choice),
    });
  }, [models, labels, choice]);
}

/** The size of plain SAM2 for each shape label on it with a size of its own. */
function sizesByLabel(labels: Label[], choice: ModelChoice): Record<string, BaseSize> {
  const next: Record<string, BaseSize> = {};
  for (const l of labels) {
    const size = choice.sizes[l.id];
    if (l.label_type === 'shape' && size && choice.labels[l.id] === null) next[l.id] = size;
  }
  return next;
}

/**
 * The model each shape label uses: its own choice, else the model for every label. A label on
 * plain SAM2 is left out, as is a model that is no longer listed.
 */
function modelsByLabel(
  models: FinetuneModel[],
  labels: Label[],
  choice: ModelChoice,
): Record<string, { id: string; name: string }> {
  const byId = new Map(models.map((m) => [m.model_id, m]));
  const next: Record<string, { id: string; name: string }> = {};
  for (const l of labels) {
    if (l.label_type !== 'shape') continue;
    const id = l.id in choice.labels ? choice.labels[l.id] : choice.all;
    const m = id ? byId.get(id) : undefined;
    if (m) next[l.id] = { id: m.model_id, name: m.name };
  }
  return next;
}

/** Fetches the models and the choice again. */
function refetchChoice(): void {
  void queryClient.invalidateQueries({ queryKey: ['finetune-models'] });
  void queryClient.invalidateQueries({ queryKey: ['finetune-choice'] });
}

/** Removes the matching pairings at once, then refetches all pairings from the server. */
function forgetPairings(drop: (labelId: string, modelId: string) => boolean): void {
  const kept = Object.fromEntries(
    Object.entries(useEditorUIStore.getState().finetuneModelByLabel).filter(
      ([labelId, model]) => !drop(labelId, model.id),
    ),
  );
  useEditorUIStore.setState({ finetuneModelByLabel: kept });
  refetchChoice();
}

/**
 * Called when the model paired with this label no longer exists (it was deleted on the Labels
 * page or in another tab while the editor was open). The pairing is removed at once, so the
 * label no longer shows as tuned and the next request uses base SAM2. The pairings are then
 * refetched from the server.
 */
export function forgetMissingPairing(labelId: string): void {
  forgetPairings((l) => l === labelId);
}

/** Called after a model is deleted on this page: removes every pairing with that model. */
export function forgetDeletedModel(modelId: string): void {
  forgetPairings((_, m) => m === modelId);
}

/**
 * Called when the AI service answered a request with base SAM2 instead of the model the request
 * named. The model may have been deleted, so the pairings are refetched.
 */
export function refreshPairings(): void {
  refetchChoice();
}
