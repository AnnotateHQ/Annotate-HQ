import { useEffect } from 'react';
import type { VideoChange } from '@/lib/videoIdentity';
import type { Sample, WorkspaceKind } from '@/types';
import { useAnnotationStore, usePlaybackStore } from '@/stores/editor';
import { useFrameLoading } from '@/hooks/editor/useFrameLoading';
import { namingFor } from '@/lib/frameNaming';
import {
  APPROVED_REOPEN_WORDS,
  changeWords,
  processingWords,
  RETIMING_WORDS,
} from '../editorWords';
import type { VideoState } from './useVideoState';

interface ReadOnlyOptions {
  sampleGone: boolean;
  video: VideoState;
  mediaKind: WorkspaceKind | null | undefined;
  videoChange: VideoChange | null;
  /** The sample is read-only for this user, an annotator, because it is in
   *  review or approved. */
  reviewLocked: boolean;
  /** The sample is approved, which makes it read-only for everyone. */
  approvedLocked: boolean;
  /** The user can re-open the review of an approved sample. */
  mayReopenReview: boolean;
  sampleStatus: Sample['status'] | undefined;
  loadingAnnotations: boolean;
  /** A change on the server is in progress, and the page reloads after it.
   *  busyWords is the message shown meanwhile; when it is null, a default
   *  final-set message is shown. */
  serverChanging: boolean;
  busyWords: string | null;
}

/** The reason nothing can be changed on the page right now, or null. When
 *  several apply, the first one in this order (most important to the user
 *  first) is returned. */
function lockReason(o: ReadOnlyOptions): string | null {
  if (o.sampleGone) return 'This sample no longer exists, so nothing more can be saved.';
  if (o.video.processing) return processingWords(o.video.isScan);
  if (o.video.retiming) return RETIMING_WORDS;
  if (o.video.failedLock) return o.video.failedText;
  if (o.videoChange) return changeWords(o.videoChange).lock;
  if (o.reviewLocked) {
    return o.sampleStatus === 'approved'
      ? 'This sample is approved, so it is read-only for its annotators.'
      : 'This sample is read-only while it is under review.';
  }
  if (o.approvedLocked) {
    return o.mayReopenReview
      ? APPROVED_REOPEN_WORDS
      : 'This sample is approved, so it is read-only.';
  }
  if (o.serverChanging) {
    return o.busyWords ?? 'The final set is being changed. Editing resumes in a moment.';
  }
  if (o.loadingAnnotations)
    return 'Saved annotations are still loading. Editing starts once they are in.';
  return null;
}

/**
 * Sets on the annotation store whether the user can change anything on the page
 * now, with the message shown when an action is refused. The locks in
 * lockReason last until something changes on the server or on the page. A
 * frame whose picture is not on screen yet only pauses drawing; saving still
 * works.
 *
 * Returns the frame that drawing is waiting for, if any: the frame of a stalled
 * load, or the current frame while the first picture of a video is loading.
 */
export function useReadOnlyState(options: ReadOnlyOptions): number | null {
  const { awaitingPicture, pictureLate } = options.video;
  const frameLoading = useFrameLoading();
  // Set by VideoPlayer when the video still cannot show the frame after its retries.
  const frameStuck = usePlaybackStore((s) => s.frameStuck);
  // Subscribes to the current frame only while the first picture is loading,
  // so playback does not re-render the page on every frame.
  const awaited = awaitingPicture && !pictureLate;
  const firstFrame = usePlaybackStore((s) => (awaited ? s.currentFrame : null));
  const pendingFrame = frameLoading ?? firstFrame;

  const lock = lockReason(options);
  const naming = namingFor(options.mediaKind);
  const shown = naming.show(pendingFrame ?? 0);
  const message =
    lock ??
    (frameStuck
      ? `The ${naming.thing} could not show ${naming.word} ${shown}. Step to another ${naming.word} and back.`
      : `Loading ${naming.word} ${shown}… Drawing resumes once it shows.`);
  const readOnly = lock !== null || pendingFrame !== null;
  useEffect(() => {
    // With no lock reason, only a frame is loading, so the read-only state is
    // marked as transient: a short pause, not a lock.
    useAnnotationStore.getState().setReadOnly(readOnly, message, lock === null);
    return () => useAnnotationStore.getState().setReadOnly(false);
  }, [readOnly, message, lock]);

  return pendingFrame;
}
