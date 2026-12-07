import { fetchSampleDetection, isDetectionActive, type DetectionRun } from '../api/detection';
import { refreshServerRun, serverRunKey, useServerRun, type ServerRunKind } from './useServerRun';

const DETECTION: ServerRunKind<DetectionRun> = {
  name: 'detection',
  fetch: fetchSampleDetection,
  isActive: isDetectionActive,
  wroteSomething: (run) => run.boxes > 0,
};

export function detectionKey(sampleId: string) {
  return serverRunKey(DETECTION, sampleId);
}

/** Refetches the sample's detection run now. A run that was just started is cached first. */
export function refreshDetection(sampleId: string, run?: DetectionRun) {
  return refreshServerRun(DETECTION, sampleId, run);
}

/**
 * Returns the current user's latest detection run on the sample, or null when there is none.
 * `onEnded` is called once when a run that found boxes ends while the page is open (see
 * useServerRun).
 */
export function useDetection(
  sampleId: string | undefined,
  onEnded: (run: DetectionRun) => void,
): DetectionRun | null | undefined {
  return useServerRun(DETECTION, sampleId, onEnded);
}
