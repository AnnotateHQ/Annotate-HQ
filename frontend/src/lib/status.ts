import type { Sample } from '@/types';

export type SampleStatus = Sample['status'];

/** Canonical pipeline order. Use it everywhere statuses are listed or stacked. */
export const STATUS_ORDER: SampleStatus[] = [
  'pending',
  'in_progress',
  'completed',
  'review',
  'approved',
];

export interface StatusMeta {
  /** The status's name, the same on every page. */
  label: string;
  /** Hex color for charts (recharts). */
  hex: string;
  /** Tailwind text-color class. */
  text: string;
  /** App badge utility class (see index.css `.badge-*`). */
  badge: string;
  /** bg/text/border classes for chips and table pills. */
  chip: string;
  /** Solid fill class for progress bars. */
  bar: string;
}

/** Single source of truth for how each sample status is labelled and colored. */
export const STATUS: Record<SampleStatus, StatusMeta> = {
  pending: {
    label: 'Pending',
    hex: '#94a3b8',
    text: 'text-slate-600',
    badge: 'badge-slate',
    chip: 'bg-slate-50 text-slate-700 border-slate-200',
    bar: 'bg-slate-300',
  },
  in_progress: {
    label: 'In Progress',
    hex: '#f59e0b',
    text: 'text-amber-600',
    badge: 'badge-amber',
    chip: 'bg-amber-50 text-amber-700 border-amber-200',
    bar: 'bg-amber-400',
  },
  completed: {
    label: 'Completed',
    hex: '#3b82f6',
    text: 'text-blue-600',
    badge: 'badge-sky',
    chip: 'bg-blue-50 text-blue-700 border-blue-200',
    bar: 'bg-blue-400',
  },
  review: {
    label: 'In Review',
    hex: '#a855f7',
    text: 'text-purple-600',
    badge: 'badge-purple',
    chip: 'bg-purple-50 text-purple-700 border-purple-200',
    bar: 'bg-purple-400',
  },
  approved: {
    label: 'Approved',
    hex: '#059669',
    text: 'text-emerald-700',
    badge: 'badge-emerald',
    chip: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    bar: 'bg-emerald-500',
  },
};

/** Statuses in canonical order, paired with their metadata, ready for `.map`. */
export const STATUS_ENTRIES = STATUS_ORDER.map((key) => ({ key, ...STATUS[key] }));
