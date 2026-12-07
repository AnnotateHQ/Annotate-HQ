import type { EditorAnnotation } from '@/stores/editor';

export interface TimelineFilter {
  /** The timeline's filter dropdown: which label rows are drawn. */
  mode: 'all' | 'shapes' | 'events' | 'text' | 'custom';
  labels: { id: string; label_type?: string | null }[];
  customLabelIds: Set<string>;
  /** Annotator layers toggled off by a reviewer. */
  hiddenAnnotatorIds: Set<string>;
}

/**
 * The frames that have at least one annotation currently VISIBLE on the
 * timeline, sorted ascending. Mirrors exactly what FrameTimeline draws
 * (label filter mode + hidden annotator layers), so A/D jumps land only on
 * frames the user can see marked.
 */
export function visibleAnnotationFrames(
  annotations: EditorAnnotation[],
  filter: TimelineFilter,
): number[] {
  let allowed: Set<string> | null = null;
  if (filter.mode === 'shapes') {
    allowed = new Set(filter.labels.filter((l) => l.label_type === 'shape').map((l) => l.id));
  } else if (filter.mode === 'events') {
    allowed = new Set(filter.labels.filter((l) => l.label_type === 'event').map((l) => l.id));
  } else if (filter.mode === 'text') {
    allowed = new Set(filter.labels.filter((l) => l.label_type === 'text').map((l) => l.id));
  } else if (filter.mode === 'custom' && filter.customLabelIds.size > 0) {
    allowed = filter.customLabelIds;
  }
  const frames = new Set<number>();
  for (const a of annotations) {
    if (allowed && !allowed.has(a.labelId)) continue;
    // Hiding an annotator's layer hides their own work only; final-set shapes they have stay.
    if (a.createdById && !a.isFinal && filter.hiddenAnnotatorIds.has(a.createdById)) continue;
    frames.add(a.frameNumber);
  }
  return [...frames].sort((x, y) => x - y);
}

/** The nearest visible-annotation frame strictly before/after `from`, or null. */
export function nearestAnnotatedFrame(
  frames: number[],
  from: number,
  direction: -1 | 1,
): number | null {
  if (direction === -1) {
    const prev = frames.filter((f) => f < from);
    return prev[prev.length - 1] ?? null;
  }
  const next = frames.find((f) => f > from);
  return next ?? null;
}
