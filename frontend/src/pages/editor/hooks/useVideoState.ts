import { useEffect, useState } from 'react';
import type { Dataset } from '@/types';
import { usePlaybackStore } from '@/stores/editor';
import { useScanStore } from '@/stores/editor/scanStore';
import { readScanMeta } from '@/lib/scanSeries';
import { failedWords } from '../editorWords';

/** How long a video can take to show its first picture before the page reports it as late. */
const FIRST_PICTURE_MS = 30_000;

/** Whether a job is running on the dataset's video: being uploaded, waiting in
 *  the queue (a queued reprocess also has the status "uploading"), or being
 *  processed. */
function isProcessing(dataset: { video_status?: string } | undefined): boolean {
  return dataset?.video_status === 'uploading' || dataset?.video_status === 'processing';
}

/** Whether the dataset's video may soon change or arrive: a job is running on
 *  it, or there is no stream yet. */
export function videoUnsettled(
  dataset: { video_status?: string; has_stream?: boolean } | undefined,
): boolean {
  return !!dataset && (isProcessing(dataset) || !dataset.has_stream);
}

/** Whether a job produces a stream at a different frame rate from the one
 *  being played, by the same rule as the server's
 *  dataset_service.changes_frame_rate: the output rate is the target rate when
 *  it is below the source rate, otherwise the source rate, and an unknown rate
 *  counts as a change. */
function changesFrameRate(
  fps: number | null,
  sourceFps: number | null,
  targetFps: number | null,
): boolean {
  const source = sourceFps || fps;
  if (fps == null || source == null) return true;
  const produced = targetFps && targetFps > 0 && targetFps < source ? targetFps : source;
  return Math.abs(produced - fps) > 0.01;
}

/**
 * The state of the dataset's video (or CT scan) that matters for drawing:
 * whether there is a picture to draw on, whether one is loading, and whether a
 * server job is changing it.
 *
 * A job with no stream to play yet (a first upload, a new video) leaves
 * nothing to draw on. A job that keeps the current stream, such as a quality
 * change, locks nothing: the frames and the picture stay, and the server
 * accepts saves meanwhile. A change of frame rate moves every frame, so the
 * server refuses saves until it ends.
 */
export function useVideoState(dataset: Dataset | undefined) {
  const pictureShown = usePlaybackStore((s) => s.pictureShown);
  // The browser cannot play the video at all, so no picture will appear.
  const cannotPlay = usePlaybackStore((s) => s.cannotPlay);
  const videoRun = isProcessing(dataset);
  const hasStream = !!dataset?.has_stream;
  // A CT scan that is ready to view; its slices serve as the frames (ScanViewer).
  const scanMeta = dataset?.video_status === 'ready' ? readScanMeta(dataset) : null;
  // Whether the dataset is a CT scan, from its media kind, ready or not. The
  // editor's wording (slices instead of frames) and its tools depend on this,
  // not on whether the volume has loaded.
  const isScan = dataset?.media_kind === 'ct';
  useEffect(() => {
    useScanStore.getState().setIsScan(isScan);
    return () => useScanStore.getState().setIsScan(false);
  }, [isScan]);

  const processing = videoRun && !hasStream;
  // Drawing waits until the player has shown a picture of the sample's frame,
  // not only until the dataset reports a stream: the sample opens long before
  // its video loads, and a shape drawn before then has no picture under it.
  const awaitingPicture = hasStream && !pictureShown;
  const retiming =
    videoRun &&
    hasStream &&
    !!dataset &&
    changesFrameRate(dataset.fps, dataset.source_fps, dataset.target_fps);
  // Processing failed. With no stream there is no picture to draw on, so
  // drawing is locked; if the previous stream is still there, the failure is
  // only reported.
  const failed = dataset?.video_status === 'error';
  const failedLock = failed && !hasStream;

  // The first picture counts as late after FIRST_PICTURE_MS, so a video that
  // never loads does not block saving and the rest of the page forever. If the
  // browser cannot play the video, the picture counts as late at once.
  const [lateTimer, setLateTimer] = useState(false);
  // Each wait for a picture is timed from its start.
  if (!awaitingPicture && lateTimer) setLateTimer(false);
  useEffect(() => {
    if (!awaitingPicture) return;
    const timer = setTimeout(() => setLateTimer(true), FIRST_PICTURE_MS);
    return () => clearTimeout(timer);
  }, [awaitingPicture]);
  const pictureLate = lateTimer || cannotPlay;

  return {
    videoRun,
    hasStream,
    scanMeta,
    isScan,
    processing,
    awaitingPicture,
    pictureLate,
    cannotPlay,
    retiming,
    failed,
    failedLock,
    failedText: failedWords(isScan, dataset?.video_error),
  };
}

export type VideoState = ReturnType<typeof useVideoState>;
