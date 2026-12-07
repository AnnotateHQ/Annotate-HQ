import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dataset } from '@/types';
import { useAnnotationStore } from '@/stores/editor';
import {
  videoIdentityOf,
  videoReplaced,
  videoRetimed,
  type VideoChange,
  type VideoIdentity,
} from '@/lib/videoIdentity';
import { changeWords } from '../editorWords';

/** Whether a dataset that had no video now has one. */
function hasVideoNow(dataset: { video_status?: string; video_filename?: string | null }) {
  return dataset.video_status !== 'pending' || !!dataset.video_filename;
}

/**
 * Detects whether the dataset's video (or scan) changed since the page loaded
 * the annotations drawn on it: replaced, re-timed, or newly uploaded to a
 * dataset that had none while shapes drawn without a picture are waiting to be
 * saved. Each refresh of the dataset (on focus, every minute, before a save) is
 * compared with the video the annotations were loaded on. Once it has changed,
 * nothing more can be drawn or saved on the old pictures.
 */
export function useVideoChangeWatch(
  sampleId: string | undefined,
  dataset: Dataset | undefined,
  hydratedSample: string | null,
) {
  const [videoChange, setVideoChange] = useState<VideoChange | null>(null);
  // A copy for the save function, which cannot wait for a render.
  const videoChangeRef = useRef<VideoChange | null>(null);
  const noteVideoChange = useCallback((change: VideoChange | null) => {
    videoChangeRef.current = change;
    setVideoChange(change);
  }, []);

  // The video the page's annotations are drawn on, as it was when they loaded.
  const loadedVideoRef = useRef<{ sampleId: string; video: VideoIdentity } | null>(null);
  // True while the page's annotations have never had a picture under them: no
  // video, a video still being processed, or one that failed (and so never
  // had a picture to draw on).
  const noPictureRef = useRef(false);

  /** The change, if any, that a fetched dataset means for the annotations on
   *  the page. With `forSample`, a change is reported only when the loaded
   *  annotations belong to that sample. If the annotations never had a picture
   *  under them, a newly arrived video replaces nothing and is simply used,
   *  unless shapes are waiting to be saved: they were drawn without a picture,
   *  and the next save would put them on the new video. */
  const videoChangeIn = useCallback((now: Dataset, forSample?: string): VideoChange | null => {
    const loadedVideo = loadedVideoRef.current;
    if (!loadedVideo || (forSample !== undefined && loadedVideo.sampleId !== forSample)) {
      return null;
    }
    const loaded = loadedVideo.video;
    if (noPictureRef.current) {
      const came = loaded.video_filename ? videoReplaced(loaded, now) : hasVideoNow(now);
      return came && useAnnotationStore.getState().isDirty ? 'arrived' : null;
    }
    if (!videoReplaced(loaded, now)) return null;
    return videoRetimed(loaded, now) ? 'retimed' : 'replaced';
  }, []);

  // On a sample change, the previous sample's video change is cleared: the
  // state during render, the save's copy in this effect, before the check below.
  const [changeSample, setChangeSample] = useState(sampleId);
  if (changeSample !== sampleId) {
    setChangeSample(sampleId);
    setVideoChange(null);
  }
  useEffect(() => {
    videoChangeRef.current = null;
  }, [sampleId]);

  useEffect(() => {
    if (!dataset || !sampleId || hydratedSample !== sampleId) return;
    const loaded = loadedVideoRef.current;
    if (!loaded || loaded.sampleId !== sampleId || loaded.video.id !== dataset.id) {
      loadedVideoRef.current = { sampleId, video: videoIdentityOf(dataset) };
      noPictureRef.current = !dataset.has_stream;
      return;
    }
    if (videoChangeRef.current) return;
    const change = videoChangeIn(dataset);
    if (change) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- each fetched dataset is compared with the video loaded, which the save also reads from refs
      noteVideoChange(change);
    } else if (noPictureRef.current || Object.values(loaded.video).some((v) => v == null)) {
      // Record values that were unknown so far (the video was still
      // processing), so a later change to them can still be detected. Once the
      // video has its first stream, it counts as the video the page's
      // annotations are drawn on.
      loadedVideoRef.current = { sampleId, video: videoIdentityOf(dataset) };
      if (dataset.has_stream) noPictureRef.current = false;
    }
  }, [dataset, sampleId, hydratedSample, videoChangeIn, noteVideoChange]);

  // Reloads the page for the new video, asking first if there is unsaved work,
  // since that work belongs to the old video and cannot be saved.
  const reloadForNewVideo = useCallback(() => {
    if (
      useAnnotationStore.getState().isDirty &&
      !window.confirm(
        `You have unsaved annotations. They were drawn ${
          changeWords(videoChangeRef.current ?? 'replaced').drawn
        } and are lost when the page reloads. Reload anyway?`,
      )
    ) {
      return;
    }
    // The user has already confirmed, so the dirty flag is cleared; otherwise
    // the leave warning would ask a second time.
    useAnnotationStore.getState().setIsDirty(false);
    window.location.reload();
  }, []);

  return { videoChange, videoChangeRef, videoChangeIn, noteVideoChange, reloadForNewVideo };
}

export type VideoChangeWatch = ReturnType<typeof useVideoChangeWatch>;
