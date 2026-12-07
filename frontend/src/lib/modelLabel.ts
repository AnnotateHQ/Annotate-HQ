import type { FinetuneModel } from '../api/ai';
import type { Label } from '../api/labels';

/** Whether a SAM2 model has no label: one uploaded for any label, called a generalist. */
export function isGeneralist(m: Pick<FinetuneModel, 'label_id' | 'label_name'>): boolean {
  return !m.label_id && !m.label_name;
}

/**
 * Returns the function that finds the label a SAM2 model was trained on, among `labels`.
 *
 * A model with a label id is matched by id only, so a renamed label still shows its current
 * name: matching by name too would attach a model whose label was deleted to a new label with
 * the same name. The name is used only for models trained before label ids were recorded, which
 * have nothing else.
 */
export function modelLabelOf(labels: Label[]) {
  const byId = new Map(labels.map((l) => [l.id, l]));
  const byName = new Map(labels.map((l) => [l.name, l]));
  return (m: Pick<FinetuneModel, 'label_id' | 'label_name'>): Label | undefined =>
    m.label_id ? byId.get(m.label_id) : m.label_name ? byName.get(m.label_name) : undefined;
}

/** The models of one label, the generalists ("no-label"), or those whose label was deleted
 *  ("orphans"). */
export interface ModelGroup {
  key: string;
  label: Label | null;
  items: FinetuneModel[];
}

/**
 * The SAM2 models under their label (in the labels' order), then the generalists, then those
 * whose label was deleted, so a long list stays scannable per label. Used by the Models window
 * and the editor's Fine-tune view.
 */
export function groupModelsByLabel(models: FinetuneModel[], labels: Label[]): ModelGroup[] {
  const labelOf = modelLabelOf(labels);
  const byLabelId = new Map<string, FinetuneModel[]>();
  const generalists: FinetuneModel[] = [];
  const orphans: FinetuneModel[] = [];
  for (const m of models) {
    const label = labelOf(m);
    if (label) byLabelId.set(label.id, [...(byLabelId.get(label.id) ?? []), m]);
    else if (isGeneralist(m)) generalists.push(m);
    else orphans.push(m);
  }
  return [
    ...labels
      .filter((l) => byLabelId.has(l.id))
      .map((l) => ({ key: l.id, label: l, items: byLabelId.get(l.id)! })),
    ...(generalists.length > 0 ? [{ key: 'no-label', label: null, items: generalists }] : []),
    ...(orphans.length > 0 ? [{ key: 'orphans', label: null, items: orphans }] : []),
  ];
}

/** The heading of a group of SAM2 models. */
export function modelGroupTitle(g: Pick<ModelGroup, 'key' | 'label'>): string {
  if (g.label) return g.label.name;
  return g.key === 'no-label' ? 'Generalist' : 'Trained on labels that no longer exist';
}
