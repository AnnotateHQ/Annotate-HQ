import { useEffect, useRef } from 'react';
import type { Dataset, Sample } from '@/types';
import { joinedParts } from '@/lib/sampleClips';
import { useEditorUIStore, usePlaybackStore } from '@/stores/editor';

interface PlaybackOptions {
  sample: Sample | undefined;
  dataset: Dataset | undefined;
  /** The sample was fetched on this visit (not a copy cached on an earlier one). */
  sampleFresh: boolean;
  sampleFetching: boolean;
}

/**
 * Sets up the player for the sample: the dataset's frame count and frame rate,
 * the frames the sample lets the user reach, and the frame it opens on. It is
 * called after useAnnotationLoad, because these effects must run after its
 * reset for a new sample.
 */
export function usePlaybackSetup({
  sample,
  dataset,
  sampleFresh,
  sampleFetching,
}: PlaybackOptions) {
  useEffect(() => {
    if (!dataset) return;
    const playback = usePlaybackStore.getState();
    playback.setTotalFrames(dataset.frame_count || 0);
    playback.setFps(dataset.fps || 30);
    playback.setDatasetId(dataset.id);
  }, [dataset]);

  // The frames the user can reach in this sample. A frame range or clips keep
  // navigation inside their range, sampled frames (keyframes, or a reduced
  // frame rate) allow stepping only between those frames, and a full video
  // allows every frame. This runs before the position is restored below, so
  // the restored frame is clamped into the allowed frames.
  const madeFrom = dataset?.made_from;
  useEffect(() => {
    if (!sample) return;
    const playback = usePlaybackStore.getState();
    const reduced = sample.sample_type === 'reduced_fps';
    const frames =
      (sample.sample_type === 'keyframes' || reduced) && sample.keyframes
        ? (sample.keyframes.frames ?? null)
        : null;
    playback.setKeyframes(frames && frames.length ? frames : null);
    playback.setKeptOnly(reduced && !!frames?.length);
    // The whole video of clips joined from other videos shows its clips too:
    // where each starts, and which video it comes from; so does its sample of
    // sampled frames (such as 1 fps), and a sample of clips at a reduced rate.
    const ownClips = sample.keyframes?.clips ?? null;
    const parts =
      sample.sample_type === 'full_video' || frames?.length ? joinedParts(madeFrom) : null;
    playback.setClips(
      sample.sample_type === 'clips' || ownClips ? ownClips : (parts?.clips ?? null),
    );
    playback.setClipSources(parts?.sources ?? null);
    if (sample.sample_type === 'frame_range' || sample.sample_type === 'clips' || ownClips) {
      playback.setFrameRange(sample.start_frame ?? 0, sample.end_frame ?? null);
    } else {
      playback.setFrameRange(0, null);
    }
  }, [sample, madeFrom]);

  // While a propagation is being reviewed, its "to review" range on the
  // timeline shrinks as the user steps forward through it. This subscribes to
  // the store directly, so playback does not re-render the page on every frame.
  useEffect(
    () =>
      usePlaybackStore.subscribe((now, before) => {
        if (now.currentFrame === before.currentFrame) return;
        const ui = useEditorUIStore.getState();
        const review = ui.propagationReview;
        if (review && now.currentFrame > review.frontier) {
          ui.setPropagationReview({ ...review, frontier: Math.min(now.currentFrame, review.end) });
        }
      }),
    [],
  );

  // The sample opens on the frame where the user last was, or else at the start
  // of its range. The position comes from a freshly fetched sample, because a
  // copy cached on an earlier visit in the same tab would open on the frame of
  // that visit. The cached copy is used only when a fresh one cannot be fetched.
  const restoredRef = useRef<string | null>(null);
  useEffect(() => {
    if (!sample || restoredRef.current === sample.id) return;
    if (!sampleFresh && sampleFetching) return;
    restoredRef.current = sample.id;
    // A link to a frame (?frame=, from the Insights page) opens there, within
    // the sample's frames.
    const asked = Number(new URLSearchParams(window.location.search).get('frame'));
    const first = sample.start_frame ?? 0;
    const last = sample.end_frame ?? Number.POSITIVE_INFINITY;
    if (Number.isInteger(asked) && asked >= first && asked <= last && window.location.search) {
      usePlaybackStore.getState().setCurrentFrame(asked);
      return;
    }
    usePlaybackStore
      .getState()
      .setCurrentFrame(sample.last_frame > 0 ? sample.last_frame : (sample.start_frame ?? 0));
  }, [sample, sampleFresh, sampleFetching]);
}
