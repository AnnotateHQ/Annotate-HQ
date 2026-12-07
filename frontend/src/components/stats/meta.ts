/**
 * Shared statistics data: status-derived lookup tables, annotation-type labels,
 * duration formatters, and the aggregate shapes the stats views pass around.
 *
 * Kept separate from primitives.tsx (the chart components) so that file only
 * exports components, which Vite's fast refresh requires.
 */
import { STATUS, STATUS_ORDER, type SampleStatus } from '@/lib/status';
import type { Sample, Workspace, Dataset } from '@/types';

// Views derived from the canonical status metadata, keyed for terse access
// (STATUS_COLORS.approved, etc.). Colors/labels live in one place: lib/status.
export const STATUS_COLORS = Object.fromEntries(
  STATUS_ORDER.map((k) => [k, STATUS[k].hex]),
) as Record<SampleStatus, string>;
export const STATUS_LABELS = Object.fromEntries(
  STATUS_ORDER.map((k) => [k, STATUS[k].label]),
) as Record<SampleStatus, string>;
export const STATUS_CLS = Object.fromEntries(
  STATUS_ORDER.map((k) => [k, STATUS[k].chip]),
) as Record<SampleStatus, string>;
export type PipelineCounts = Record<SampleStatus, number>;

export const ANNOTATION_TYPES = [
  'polygon',
  'bounding_box',
  'point',
  'polyline',
  'tag',
  'mask',
  'text',
] as const;
export const ANNOTATION_LABELS: Record<string, string> = {
  polygon: 'Polygons',
  bounding_box: 'Bounding Boxes',
  point: 'Points',
  polyline: 'Polylines',
  tag: 'Events',
  mask: 'Masks',
  text: 'Text',
};

/** The type names for an organization's datasets: an event is a slice mark on a CT scan, so
 *  tags are "Slice marks" when every dataset is a scan, and "Events and slice marks" when
 *  videos and scans are mixed. */
export function annotationLabels(kinds: Set<string>): Record<string, string> {
  const ct = kinds.has('ct');
  const video = [...kinds].some((k) => k !== 'ct');
  const tag = ct ? (video ? 'Events and slice marks' : 'Slice marks') : 'Events';
  return { ...ANNOTATION_LABELS, tag };
}

export interface DsStats {
  dataset: Dataset;
  samples: Sample[];
  approved: number;
  pending: number;
  in_progress: number;
  completed: number;
  review: number;
  pct: number;
  time: number;
}

export interface WsStats {
  workspace: Workspace;
  datasets: DsStats[];
  totalSamples: number;
  approvedSamples: number;
  totalTime: number;
}
