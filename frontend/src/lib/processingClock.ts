import { localStore } from './safeStorage';

/** The local storage key for a dataset's processing start. */
const startName = (datasetId: string) => `processingStart.${datasetId}`;

/** When this browser first saw the dataset's video processing (`now` on the
 *  first call). It is stored so that the elapsed time shown survives leaving
 *  the page and coming back. */
export function processingStartedAt(datasetId: string, now = Date.now()): number {
  const kept = Number(localStore.get(startName(datasetId)));
  if (kept > 0) return kept;
  localStore.set(startName(datasetId), String(now));
  return now;
}

/** Forgets the processing start once the processing is over or the dataset is deleted. */
export function forgetProcessingStart(datasetId: string): void {
  localStore.remove(startName(datasetId));
}
