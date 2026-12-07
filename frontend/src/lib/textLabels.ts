import type { Label } from '../api/labels';

/** Text labels in the order of their keys: Free text, always 1, then the
 *  others in the workspace's order. Free text is found by its flag, or by the
 *  label the server returned (`free`), since it may have been renamed. */
export function textLabelsInKeyOrder(labels: Label[], free?: Label | null): Label[] {
  const freeId = free?.id ?? labels.find((l) => l.free_text)?.id;
  const own = labels.find((l) => l.id === freeId) ?? free ?? undefined;
  const others = labels.filter((l) => l.label_type === 'text' && l.id !== freeId);
  return own ? [own, ...others] : others;
}
