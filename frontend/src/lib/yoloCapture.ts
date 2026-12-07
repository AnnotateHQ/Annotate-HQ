import type { DetectorFrame } from '../api/ai';
import { captureOffscreen } from './finetuneCapture';
import { frameTotal, yoloObjects, type YoloVideo } from './yoloTraining';
import { frameNaming } from './frameNaming';

/** What the run a capture belongs to gives the capture. */
export interface CaptureContext {
  /** False once the run is stopped or left: the capture ends at the next frame. */
  alive: () => boolean;
  /** Reports how much of the capture is done (0 to 1), with a message to show. */
  progress: (share: number, message: string) => void;
}

/** Captures a YOLO training set across videos, each loaded off-screen once, as
 *  SAM2's workspace training does. */
export async function captureVideoFrames(
  videos: YoloVideo[],
  ctx: CaptureContext,
): Promise<DetectorFrame[]> {
  const total = frameTotal(videos);
  const out: DetectorFrame[] = [];
  for (let i = 0; i < videos.length; i++) {
    const v = videos[i]!; // loop-bounded
    const message = `Capturing "${v.datasetName}" (${frameNaming().thing} ${i + 1}/${videos.length})…`;
    ctx.progress(out.length / total, message);
    const frames = [...v.framesByNumber.keys()].sort((a, b) => a - b);
    await captureOffscreen(
      v,
      frames,
      (f, image, scale) => {
        out.push({ image, objects: yoloObjects(v.framesByNumber.get(f)!, scale) });
        ctx.progress(out.length / total, message);
      },
      ctx.alive,
    );
    if (!ctx.alive()) return out;
  }
  return out;
}
