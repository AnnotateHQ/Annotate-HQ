import { useAcceptTracked } from '@/hooks/editor/useAcceptTracked';

/**
 * Runs useAcceptTracked, which turns tracked shapes into the user's own
 * annotations as their frames are shown. It is a separate component that
 * renders nothing because the hook subscribes to the current frame: if the
 * page called the hook directly, the whole editor would re-render on every frame.
 */
export default function AcceptTrackedShapes({
  paused,
  sampleId,
}: {
  paused: boolean;
  sampleId: string | undefined;
}) {
  useAcceptTracked(paused, sampleId);
  return null;
}
