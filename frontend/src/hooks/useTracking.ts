import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Label } from '../api/labels';
import {
  fetchSampleTracking,
  fetchTrackedFrames,
  fetchTrackedShapes,
  isRunActive,
} from '../api/tracking';
import { useAuthStore } from '../stores/authStore';
import { usePlaybackStore } from '../stores/editor';
import { SHAPE_BLOCK_FRAMES, useTrackingStore } from '../stores/editor/trackingStore';
import { queryClient } from '@/queryClient';

/** Polling intervals for a sample's tracking: one while a run is active, and a slower one
 *  otherwise (a run can be started from another tab and can finish at any time). */
const WHILE_RUNNING_MS = 3000;
const OTHERWISE_MS = 30_000;
/** How long after a failed request for tracked shapes the blocks are asked for again. */
const BLOCK_RETRY_MS = 5000;

function trackingKey(sampleId: string) {
  return ['tracking', sampleId];
}

/** Refetches a sample's tracking now, after a change made on this page. */
export function refreshTracking(sampleId: string) {
  return queryClient.invalidateQueries({ queryKey: trackingKey(sampleId) });
}

/**
 * Keeps the editor's tracking state up to date: the sample's runs and tracked objects, and the
 * tracked shapes around the current frame. Shapes are loaded in blocks of frames (the current
 * block and the next one), because the shapes of a whole video are too many to keep in the
 * page. This way the amount loaded does not depend on the length of the video.
 */
export function useTracking(sampleId: string | undefined, labels: Label[] | undefined) {
  const { data } = useQuery({
    queryKey: trackingKey(sampleId ?? ''),
    queryFn: () => fetchSampleTracking(sampleId!),
    enabled: !!sampleId,
    refetchInterval: (query) =>
      query.state.data?.runs.some(isRunActive) ? WHILE_RUNNING_MS : OTHERWISE_MS,
    refetchOnWindowFocus: true,
  });
  // Set the labels again for each sample. Moving to another sample empties the store (see the
  // reset below), and within one workspace the labels do not change, so without sampleId in
  // the dependencies the next sample's objects would have no label names or colours.
  useEffect(() => {
    if (!labels) return;
    useTrackingStore
      .getState()
      .setLabels(Object.fromEntries(labels.map((l) => [l.id, { name: l.name, color: l.color }])));
  }, [labels, sampleId]);

  // A block that a run has written to since it was loaded is out of date. A shape count cannot
  // detect this, because a run replaces the shapes that are there. So blocks are dropped
  // according to how far each run has progressed (its frontier), and all blocks are dropped
  // when an object is ended, added or removed.
  const lastFrontiers = useRef(new Map<string, number>());
  const lastObjects = useRef('');
  useEffect(() => {
    if (!data) return;
    const store = useTrackingStore.getState();
    store.setInfo(data.runs, data.objects);
    // Run ids and finish times are included, so a run that started and finished between two
    // polls also counts as a change.
    const objects = [
      ...data.objects.map((o) => `${o.id}:${o.end_frame}:${o.tracked_frames}:${o.last_frame}`),
      ...data.runs.map((r) => `${r.id}:${r.finished_at}`),
    ].join(',');
    let from: number | null = objects === lastObjects.current ? null : 0;
    lastObjects.current = objects;
    const active = data.runs.filter(isRunActive);
    const going = new Map(active.map((r) => [r.id, r.frontier]));
    for (const run of active) {
      const before = lastFrontiers.current.get(run.id);
      if (before !== run.frontier) {
        // Drop from the first frame written since the last poll: the one after the previous
        // frontier (runs track forward, so the frontier only grows), or the start frame for a
        // run not seen before. The frontier itself is also a bound, for a new run whose
        // frontier is still just before its start frame.
        from = Math.min(from ?? Infinity, (before ?? run.start_frame - 1) + 1, run.frontier);
      }
    }
    // A run that is no longer active has ended, and its last chunk was written after the
    // previous poll.
    for (const [id, frontier] of lastFrontiers.current) {
      if (!going.has(id)) from = Math.min(from ?? Infinity, frontier + 1);
    }
    lastFrontiers.current = going;
    if (from !== null) store.forgetBlocks(from);
  }, [data]);

  const userId = useAuthStore((s) => s.user?.id);
  const mine = data?.runs.filter((r) => r.created_by_id === userId) ?? [];

  // The frames on which each object has a tracked shape, so the Track panel can show how much
  // of each object the user has not viewed yet. They are refetched when the objects change,
  // but not while the user's own run is active, since the objects then change every few
  // seconds.
  const shapesKey =
    data?.objects
      .map((o) => `${o.id}:${o.tracked_frames}:${o.first_frame}:${o.last_frame}:${o.end_frame}`)
      .join(',') ?? '';
  const runningMine = mine.some(isRunActive);
  const { data: frames } = useQuery({
    queryKey: ['tracking-frames', sampleId, shapesKey],
    queryFn: () => fetchTrackedFrames(sampleId!),
    enabled: !!sampleId && shapesKey !== '' && !runningMine,
    staleTime: Infinity,
    placeholderData: (previous) => previous,
  });
  useEffect(() => {
    useTrackingStore.getState().setFrames(shapesKey === '' ? {} : (frames ?? null));
  }, [frames, shapesKey]);

  const block = usePlaybackStore((s) => Math.floor(s.currentFrame / SHAPE_BLOCK_FRAMES));
  const held = useTrackingStore((s) => s.blocks);
  const tracked = (data?.objects.length ?? 0) > 0;
  // Blocks whose request is in flight, so that each block is requested only once. The effect
  // below re-runs often (when the other block arrives, or after a frame step), and requesting
  // the block again each time would quickly use up the per-minute request limit.
  const reading = useRef(new Set<string>());
  const [dropped, setDropped] = useState(0);
  // The retry planned after a failed request, if any.
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!sampleId || !tracked) return;
    const wanted = [block, block + 1].filter(
      (b) => !held.has(b) && !reading.current.has(`${sampleId}:${b}`),
    );
    if (wanted.length === 0) return;
    // When both blocks are needed, fetch them in one request (the server returns up to 600
    // frames at a time), which halves the number of requests.
    const keys = wanted.map((b) => `${sampleId}:${b}`);
    for (const key of keys) reading.current.add(key);
    // If blocks are dropped while the request is in flight (a run wrote to them) or the store is
    // reset for another sample, the generation changes. The response is then out of date, so it
    // is discarded and the blocks are requested again.
    const generation = useTrackingStore.getState().generation;
    const first = wanted[0]!;
    const last = wanted[wanted.length - 1]!;
    fetchTrackedShapes(sampleId, first * SHAPE_BLOCK_FRAMES, (last + 1) * SHAPE_BLOCK_FRAMES - 1)
      .then((shapes) => {
        for (const key of keys) reading.current.delete(key);
        const store = useTrackingStore.getState();
        if (store.generation !== generation) {
          setDropped((n) => n + 1);
          return;
        }
        for (const b of wanted) {
          store.putBlock(
            b,
            shapes.filter((shape) => Math.floor(shape.frame / SHAPE_BLOCK_FRAMES) === b),
          );
        }
      })
      .catch(() => {
        // Asked again after a pause: while the user stays inside the same blocks, and a poll
        // brings nothing new, nothing else runs this effect again.
        for (const key of keys) reading.current.delete(key);
        retryTimer.current ??= setTimeout(() => {
          retryTimer.current = null;
          setDropped((n) => n + 1);
        }, BLOCK_RETRY_MS);
      });
  }, [sampleId, block, held, tracked, dropped]);

  useEffect(
    () => () => {
      if (retryTimer.current) clearTimeout(retryTimer.current);
      retryTimer.current = null;
      useTrackingStore.getState().reset();
    },
    [sampleId],
  );
}
