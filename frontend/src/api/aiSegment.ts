import type { BaseSize, PointPrompt, SegmentResponse } from '../types/ai';
import { AI_BASE, aiError, aiFetch, JSON_HEADERS, sendWaitingOutBusy } from './aiClient';
import {
  aiBaseModelNow,
  baseModelBody,
  finetuneBody,
  forgetReady,
  isCurrentSegmentSession,
  markReady,
  releaseSessionId,
  segmentSessionId,
} from './aiSession';
import { readReply } from '@/lib/json';

/** Runs AI Segment once: returns the outline of the object at the clicked points. `baseModel`
 *  is the label's own size of plain SAM2, if it has one. */
export async function segmentWithPoints(
  imageBase64: string,
  points: PointPrompt[],
  returnPolygon = true,
  finetuneModelId?: string | null,
  baseModel?: BaseSize | null,
): Promise<SegmentResponse> {
  const sessionId = segmentSessionId();
  let r: Response;
  try {
    // Two retries, not the three a propagation gets: the user is watching a
    // spinner after clicking a point, so a short wait is better than an error,
    // but a long one is not.
    r = await sendWaitingOutBusy(
      () =>
        aiFetch(
          `${AI_BASE}/segment/point`,
          {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({
              image_base64: imageBase64,
              points,
              return_polygon: returnPolygon,
              session_id: sessionId,
              ...finetuneBody(finetuneModelId),
              ...baseModelBody(baseModel),
            }),
          },
          120_000, // CPU-mode segmentation takes seconds per frame
        ),
      2,
    );
  } finally {
    // If the user left the tool (or the session was released some other way)
    // while this request was in flight, the service reopened the session to
    // answer it, and nothing else would release it now.
    if (!isCurrentSegmentSession(sessionId)) void releaseSessionId(sessionId);
  }
  if (!r.ok) {
    const err = await aiError(r, 'Segmentation failed');
    if (err.warming) forgetReady();
    throw err;
  }
  // What is known of readiness is about the workspace's size: a label's own other size
  // being ready says nothing of it.
  if (!baseModel || baseModel === aiBaseModelNow()) markReady();
  return await readReply<SegmentResponse>(r);
}
