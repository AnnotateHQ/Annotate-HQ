/**
 * Colours for new labels, in the order they are handed out. Each is far from
 * the ones before it, and all are among the Labels page's preset colours, so
 * new labels look different even when nobody picks a colour.
 */
const NEW_LABEL_COLORS = [
  '#ef4444',
  '#3b82f6',
  '#22c55e',
  '#f59e0b',
  '#a855f7',
  '#06b6d4',
  '#ec4899',
  '#84cc16',
  '#f97316',
  '#6366f1',
  '#14b8a6',
  '#eab308',
  '#d946ef',
  '#0ea5e9',
  '#78716c',
  '#854d0e',
];

/** The colour for a new label: the first one in the list that the workspace
 *  does not use yet, or else the one it uses least. */
export function nextLabelColor(used: readonly string[]): string {
  const count = new Map<string, number>();
  for (const c of used) count.set(c.toLowerCase(), (count.get(c.toLowerCase()) ?? 0) + 1);
  let best = NEW_LABEL_COLORS[0]!;
  let bestCount = Infinity;
  for (const c of NEW_LABEL_COLORS) {
    const n = count.get(c) ?? 0;
    if (n < bestCount) [best, bestCount] = [c, n];
  }
  return best;
}
