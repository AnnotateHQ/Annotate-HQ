import type { Dataset } from '@/types';

/** How often a workspace page asks again while a dataset is being uploaded or processed. */
const WHILE_BUSY_MS = 5_000;
/** And while a dataset waits for its file, which may be on its way from another tab or person. */
const WHILE_PENDING_MS = 15_000;

/**
 * How often the workspace page fetches its datasets again, or false for not at all: often while
 * a file is uploading or being processed, less often while a dataset waits for its file, so a
 * card whose upload started in another tab still turns ready without a reload.
 */
export function datasetsPollMs(
  datasets: readonly Pick<Dataset, 'id' | 'video_status'>[],
  sendingHere: (datasetId: string) => boolean,
): number | false {
  const busy = datasets.some(
    (d) => d.video_status === 'uploading' || d.video_status === 'processing' || sendingHere(d.id),
  );
  if (busy) return WHILE_BUSY_MS;
  return datasets.some((d) => d.video_status === 'pending') ? WHILE_PENDING_MS : false;
}
