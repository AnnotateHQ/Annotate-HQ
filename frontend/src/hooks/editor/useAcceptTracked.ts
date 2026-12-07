import { useEffect, useRef, useState } from 'react';
import type { Point } from '@/lib/geometry';
import { deleteTrackedShapes, isRunActive } from '../../api/tracking';
import { refreshTracking } from '../useTracking';
import { annotationInLayer } from '../../lib/trackLayer';
import { MAX_ANNOTATIONS_PER_PERSON } from '../../lib/saveLimits';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  type EditorAnnotation,
} from '../../stores/editor';
import {
  SHAPE_BLOCK_FRAMES,
  shapesToAccept,
  useTrackingStore,
} from '../../stores/editor/trackingStore';
import { newId } from '@/lib/newId';

/** A forward move of at most this many frames counts the frames in between
 *  as passed through. This covers arrow keys, a short click ahead on the
 *  timeline, and playback, which may show a frame too briefly for it to be
 *  seen here, or stop one frame further than the last frame seen. */
const STEPPED_FRAMES = 30;
/** While playing (or less than a second after stopping), a forward move of at
 *  most this many frames counts the frames in between as passed through. A
 *  longer move is a jump, and only the frame it lands on counts. */
const PLAYED_FRAMES = 300;
/** The most passed frames kept while waiting for their tracked shapes to
 *  load. */
const MAX_PENDING = 5000;

/**
 * Turns tracked shapes into the user's annotations as the user goes through
 * the frames: each shape is accepted when its frame is shown, in the same way
 * a propagation's shapes become the user's annotations at once. Frames skipped
 * by a jump are not accepted, because nobody has looked at them.
 *
 * This applies only to the objects of the user's layer (their own, or the
 * final set's while they have it, whose shapes go into the final set), and
 * only while the tracked shapes are shown, the user can edit the sample, and
 * none of the user's runs is in progress on it (a running job replaces those
 * shapes). The accepted shapes are saved with the rest of the user's work.
 */
export function useAcceptTracked(paused: boolean, sampleId?: string) {
  const frame = usePlaybackStore((s) => s.currentFrame);
  const clips = usePlaybackStore((s) => s.clips);
  const blocks = useTrackingStore((s) => s.blocks);
  const objects = useTrackingStore((s) => s.objects);
  const runs = useTrackingStore((s) => s.runs);
  const shown = useTrackingStore((s) => s.shown);
  const declined = useTrackingStore((s) => s.declined);
  const toDelete = useTrackingStore((s) => s.toDelete);
  const annotations = useAnnotationStore((s) => s.annotations);
  const readOnly = useAnnotationStore((s) => s.readOnly && !s.readOnlyTransient);
  const final = useAnnotationStore((s) => s.finalLayer);
  const standard = useEditorUIStore((s) => s.workspaceMode === 'standard');
  const hidden = useEditorUIStore((s) => s.hiddenAnnotatorIds);
  const userId = useAuthStore((s) => s.user?.id);
  const warned = useRef(false);

  // Every frame passed through as the playhead moves. The store subscription
  // sees every move, not only the ones a render happens to catch, so no frame
  // is skipped during playback. A frame stays here until its shapes are loaded.
  const pending = useRef(new Set<number>());
  const [moved, setMoved] = useState(0);
  useEffect(() => {
    let playedAt = 0;
    return usePlaybackStore.subscribe((now, before) => {
      if (now.isPlaying || before.isPlaying) playedAt = Date.now();
      const to = now.currentFrame;
      const from = before.currentFrame;
      if (to === from) return;
      const playing = Date.now() - playedAt < 1000;
      const reach = playing ? PLAYED_FRAMES : STEPPED_FRAMES;
      const passed = to > from && to - from <= reach ? to - from : 1;
      for (let f = to - passed + 1; f <= to; f++) pending.current.add(f);
      if (pending.current.size > MAX_PENDING) {
        pending.current = new Set([...pending.current].slice(-MAX_PENDING));
      }
      setMoved((n) => n + 1);
    });
  }, []);

  useEffect(() => {
    if (paused || readOnly || !shown || !standard || !userId || hidden.has(userId)) {
      pending.current.clear();
      return;
    }
    if (runs.some((r) => r.created_by_id === userId && isRunActive(r))) {
      pending.current.clear();
      return;
    }
    // Accept the passed frames whose shapes are loaded, and the frame on
    // screen. The other frames wait until their shapes are loaded.
    const frames = [frame];
    for (const f of pending.current) {
      if (blocks.has(Math.floor(f / SHAPE_BLOCK_FRAMES))) {
        frames.push(f);
        pending.current.delete(f);
      }
    }
    frames.sort((a, b) => a - b);
    const found = shapesToAccept(
      { blocks, objects, declined },
      frames,
      annotations,
      userId,
      clips,
      final,
    );
    if (found.length === 0) return;

    const { labels } = useTrackingStore.getState();
    const store = useAnnotationStore.getState();
    // All shapes of one object share one group, as when the object is
    // accepted all at once.
    const groups = new Map<string, { groupId: number | null; instanceId: number | null }>();
    // The object's text (for example "left hand") as it is now on its shapes
    // in the layer. Text the user has cleared stays cleared.
    const texts = new Map<string, string>();
    for (const a of annotations) {
      if (!a.trackId || !annotationInLayer(a, { final, userId })) continue;
      if (!groups.has(a.trackId)) {
        groups.set(a.trackId, { groupId: a.groupId ?? null, instanceId: a.instanceId ?? null });
      }
      if (!texts.get(a.trackId)) texts.set(a.trackId, a.text ?? '');
    }
    const groupOf = (object: (typeof found)[number]['object'], box?: EditorAnnotation) => {
      let group = groups.get(object.id);
      if (!group) {
        // An object with no shapes yet takes its group from the box it started
        // from, so a box the user drew keeps its group.
        group = {
          groupId: box?.groupId ?? store.getNextGroupAndInstance(object.label_id).groupId,
          instanceId: object.number,
        };
        groups.set(object.id, group);
      }
      return group;
    };
    const pieces: EditorAnnotation[] = [];
    for (const { shape, object, box } of found) {
      // The user's current text wins, even when cleared: the text a run put on
      // its shapes is the text at the time of the run and may have changed.
      const held = texts.get(object.id);
      const text = held !== undefined ? held : shape.text || box?.text;
      const words = text ? { text } : {};
      if (box) {
        // The box the object started from is replaced by SAM2's outline on
        // that frame. The first outline keeps the box's id, so it stays the same
        // annotation and a later run still starts the object from it. Any other
        // parts are added beside it. The outlines take the object's group, like
        // the object's shapes on other frames, so the object counts as one
        // object on every frame.
        const group = groupOf(object, box);
        let first = true;
        for (const ring of shape.rings) {
          if (ring.length < 3) continue;
          pieces.push({
            ...box,
            id: first ? box.id : newId(),
            type: 'polygon',
            geometry: ring as Point[],
            groupId: group.groupId,
            instanceId: group.instanceId,
            source: 'sam2',
            confidence: null,
            trackId: object.id,
            visible: true,
            ...words,
          });
          first = false;
        }
        continue;
      }
      const group = groupOf(object);
      const label = labels[object.label_id];
      for (const ring of shape.rings) {
        if (ring.length < 3) continue;
        pieces.push({
          id: newId(),
          labelId: object.label_id,
          labelName: label?.name ?? '',
          labelColor: label?.color ?? '#888888',
          frameNumber: shape.frame,
          type: 'polygon',
          geometry: ring as Point[],
          groupId: group.groupId,
          instanceId: group.instanceId,
          trackId: object.id,
          source: 'propagated',
          visible: true,
          ...words,
        });
      }
    }
    if (!store.acceptTracked(pieces) && !warned.current) {
      warned.current = true;
      useToastStore
        .getState()
        .add(
          'warning',
          `You have reached the limit of ${MAX_ANNOTATIONS_PER_PERSON.toLocaleString()} annotations on this sample, so tracked shapes are no longer added.`,
        );
    }
  }, [
    frame,
    moved,
    clips,
    blocks,
    objects,
    declined,
    runs,
    shown,
    annotations,
    readOnly,
    standard,
    hidden,
    userId,
    paused,
    final,
  ]);

  // A shape the user deletes after accepting it is also deleted from its
  // object on the server; otherwise it would come back the next time the page
  // is opened. Until a run tracks that frame again, the shape stays hidden here
  // (`declined`), whatever the server returns.
  useEffect(() => {
    if (toDelete.size === 0) return;
    const taken = useTrackingStore.getState().takeDeletes();
    const sent = [...taken].map(([objectId, frames]) =>
      deleteTrackedShapes(objectId, [...frames]).catch(() => {
        useToastStore
          .getState()
          .add(
            'error',
            'A deleted tracked shape could not be removed on the server. It may come back when you open the sample again.',
          );
      }),
    );
    // Reload the objects straight away, so the timeline and the Track panel
    // stop showing the deleted shapes without waiting for the next periodic
    // refresh.
    void Promise.all(sent).then(() => {
      if (sampleId) void refreshTracking(sampleId);
    });
  }, [toDelete, sampleId]);
}
