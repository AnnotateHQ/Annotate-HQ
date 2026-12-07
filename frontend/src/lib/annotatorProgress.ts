import type { Sample } from '@/types';

/** How far a sample's annotators have got. Each annotator marks their own work
 *  complete, and the sample is completed once all of them have (the server
 *  decides). */
export interface AnnotatorProgress {
  done: number;
  total: number;
  /** Whether `userId` is one of them and has marked their part complete. */
  mineDone: boolean;
}

export function annotatorProgress(
  sample: Pick<Sample, 'assignments'>,
  userId?: string | null,
): AnnotatorProgress {
  const annotators = (sample.assignments ?? []).filter((a) => a.role === 'annotator');
  return {
    done: annotators.filter((a) => a.completed_at).length,
    total: annotators.length,
    mineDone: annotators.some((a) => a.user_id === userId && !!a.completed_at),
  };
}
