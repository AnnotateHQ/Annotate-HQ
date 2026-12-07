import { fetchSampleSegment, isSegmentActive, type SegmentRun } from '../api/segment';
import { refreshServerRun, useServerRun, type ServerRunKind } from './useServerRun';

const SEGMENT: ServerRunKind<SegmentRun> = {
  name: 'segment',
  fetch: fetchSampleSegment,
  isActive: isSegmentActive,
  wroteSomething: (run) => run.shapes > 0,
};

/** Refetches the sample's TotalSegmentator run now. A run that was just started is cached first. */
export function refreshSegment(sampleId: string, run?: SegmentRun) {
  return refreshServerRun(SEGMENT, sampleId, run);
}

/**
 * Returns the current user's latest TotalSegmentator run on the sample, or null when there is
 * none. `onEnded` is called once when a run that wrote outlines ends while the page is open (see
 * useServerRun).
 */
export function useSegment(
  sampleId: string | undefined,
  onEnded: (run: SegmentRun) => void,
): SegmentRun | null | undefined {
  return useServerRun(SEGMENT, sampleId, onEnded);
}
