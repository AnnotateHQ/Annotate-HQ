import type { Sample } from '@/types';
import { annotatorProgress } from './annotatorProgress';
import { formatDayTime } from './time';

export interface SentBack {
  /** When the reviewer asked for changes. */
  at: string;
  /** The reviewer's name, or null when their account is deleted. */
  byName: string | null;
}

/**
 * Whether to tell this annotator that the sample came back to them: it is In
 * Progress after a reviewer's Request Changes (the server reports this in
 * `sent_back`), and they have not marked their part complete since. Null for
 * anyone else, and for a server too old to send the field.
 *
 * The notice explains why a sample the annotator had finished is back in their
 * list as In Progress.
 */
export function sentBackNotice(
  sample: Pick<Sample, 'status' | 'assignments' | 'sent_back'>,
  userId: string | null | undefined,
  isAnnotator: boolean,
): SentBack | null {
  const sent = sample.sent_back;
  if (!sent || !isAnnotator || !userId || sample.status !== 'in_progress') return null;
  if (annotatorProgress(sample, userId).mineDone) return null;
  return { at: sent.at, byName: sent.by_name ?? null };
}

/** "Sent back for changes by Rita on 10 Oct, 14:05", for a banner or a tooltip. */
export function sentBackText(notice: SentBack): string {
  const by = notice.byName ? ` by ${notice.byName}` : '';
  return `Sent back for changes${by} on ${formatDayTime(notice.at)}`;
}
