import { isOwnAnnotation } from '@/lib/annotationOwnership';
import { objectKey } from '@/lib/annotationObjects';
import {
  correct,
  type CorrectionGeometry,
  type CorrectionObject,
  type Stroke,
} from '@/lib/scanCorrect';
import type { Point } from '@/lib/geometry';
import { clipHolding } from '@/lib/sampleClips';
import { useAuthStore } from '../../stores/authStore';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { effectiveEnd } from '../../stores/editor/playbackStore';
import type { EditorAnnotation } from '../../stores/editor/types';
import { newId } from '@/lib/newId';
import { labelLockedWords } from './readOnlyNotice';

/**
 * Returns a test of whether an axial slice belongs to the sample: it must lie
 * inside the sample's range (or one of its clips) and, on a sample with
 * sampled slices, be one of those slices. A stroke or an outline on a side view
 * crosses every slice under it, so without this test it would write shapes on
 * slices outside the sample (which the server then refuses to save) or between
 * the sampled slices.
 */
export function onSampleSlice(): (z: number) => boolean {
  const pb = usePlaybackStore.getState();
  const last = effectiveEnd(pb);
  const sampled = pb.keyframes?.length ? new Set(pb.keyframes) : null;
  return (z) =>
    z >= pb.rangeStart &&
    z <= last &&
    (!pb.clips || clipHolding(pb.clips, z) !== null) &&
    (!sampled || sampled.has(z));
}

/** Returns the stroke with only the slices that belong to the sample. */
function keptToSample(stroke: Stroke): Stroke {
  const inside = onSampleSlice();
  return new Map([...stroke].filter(([z]) => inside(z)));
}

const OUTSIDE_SAMPLE = 'That is outside the slices of this sample.';

const NO_HOLES = 'A shape cannot have a hole: erase from its edge.';

function outlineOf(template: EditorAnnotation) {
  return (frame: number, points: Point[]): EditorAnnotation => ({
    id: newId(),
    labelId: template.labelId,
    labelName: template.labelName,
    labelColor: template.labelColor,
    frameNumber: frame,
    type: 'polygon',
    geometry: points,
    groupId: template.groupId ?? null,
    instanceId: template.instanceId ?? null,
    trackId: template.trackId ?? null,
    // Marked as drawn by hand, so a later detection or TotalSegmentator run
    // keeps it.
    source: 'manual',
    isFinal: template.isFinal,
    visible: true,
  });
}

/**
 * Creates a new object of the chosen label from the area a stroke covers. This
 * is the Polygon tool on a side view, which makes a new object each time, as
 * it does on the axial view. Returns the reason when nothing could be done,
 * else null.
 */
export function applyNewObject(stroke: Stroke, geometry: CorrectionGeometry): string | null {
  const ann = useAnnotationStore.getState();
  if (ann.readOnly) return ann.readOnlyMessage;
  const ui = useEditorUIStore.getState();
  if (!ui.activeLabelId) return labelLockedWords(null) ?? 'Choose a label first.';
  const locked = labelLockedWords(ui.activeLabelId);
  if (locked) return locked;
  const kept = keptToSample(stroke);
  if (kept.size === 0) return stroke.size > 0 ? OUTSIDE_SAMPLE : null;
  const { groupId, instanceId } = ann.getNextGroupAndInstance(ui.activeLabelId);
  const object: CorrectionObject = {
    shapes: [],
    make: outlineOf({
      id: '',
      labelId: ui.activeLabelId,
      labelName: ui.activeLabelName,
      labelColor: ui.activeLabelColor,
      frameNumber: 0,
      type: 'polygon',
      geometry: [],
      groupId,
      instanceId,
      source: 'manual',
      isFinal: ann.finalLayer ? true : undefined,
      visible: true,
    }),
  };
  const { removed, added } = correct([object], kept, 'paint', geometry);
  if (added.length === 0) return null;
  if (!ann.replaceShapes(removed, added)) {
    return 'That would pass the most shapes you can have on this sample.';
  }
  return null;
}

/** Called when a label is picked for Paint or Erase. The selected object stays
 *  selected only when it has that label (painting then adds to it). An object
 *  of another label is deselected, so the next strokes make a new object of
 *  the picked label. */
export function brushLabelPicked(labelId: string): void {
  const ann = useAnnotationStore.getState();
  const selected = ann.annotations.find((a) => a.id === ann.selectedAnnotationId);
  if (selected && selected.labelId !== labelId) ann.setSelectedAnnotationId(null);
}

/**
 * Applies a stroke painted (or erased) on any view, with the label chosen for
 * the tool. As with the other tools, the user chooses only a label, not an
 * object. Painting adds to the selected object when it has that label (the
 * object the last stroke made, or one selected to correct); otherwise it makes
 * a new object of the label, which becomes the selection so the next strokes
 * add to it. Erasing removes the area under the brush from the user's objects
 * of that label. The whole stroke is one undo step. Returns the reason when
 * nothing could be done, else null.
 */
export function applyStroke(
  stroke: Stroke,
  mode: 'paint' | 'erase',
  geometry: CorrectionGeometry,
): string | null {
  const ann = useAnnotationStore.getState();
  if (ann.readOnly) return ann.readOnlyMessage;
  const uid = useAuthStore.getState().user?.id;
  const editable = (a: EditorAnnotation) =>
    a.type === 'polygon' &&
    a.visible !== false &&
    (ann.finalLayer ? a.isFinal === true : !a.isFinal && isOwnAnnotation(a, uid));
  const objectsWhere = (keep: (a: EditorAnnotation) => boolean): CorrectionObject[] => {
    const by = new Map<string, EditorAnnotation[]>();
    for (const a of ann.annotations) {
      if (!editable(a) || !keep(a)) continue;
      const k = objectKey(a);
      by.set(k, [...(by.get(k) ?? []), a]);
    }
    return [...by.values()].map((shapes) => ({ shapes, make: outlineOf(shapes[0]!) }));
  };
  const ui = useEditorUIStore.getState();
  // The labels a Track run of the user tracks are locked while it runs.
  const locked = labelLockedWords(ui.activeLabelId);
  if (locked) return locked;
  if (!ui.activeLabelId) {
    return mode === 'paint'
      ? 'Choose a label to paint: press 2, then the label.'
      : 'Choose a label to erase: press 4, then the label.';
  }
  const kept = keptToSample(stroke);
  if (kept.size === 0) return stroke.size > 0 ? OUTSIDE_SAMPLE : null;
  const selected =
    mode === 'paint'
      ? ann.annotations.find(
          (a) => a.id === ann.selectedAnnotationId && editable(a) && a.labelId === ui.activeLabelId,
        )
      : undefined;
  let objects: CorrectionObject[];
  if (selected) {
    const key = objectKey(selected);
    objects = objectsWhere((a) => objectKey(a) === key);
  } else if (mode === 'paint') {
    const { groupId, instanceId } = ann.getNextGroupAndInstance(ui.activeLabelId);
    objects = [
      {
        shapes: [],
        make: outlineOf({
          id: '',
          labelId: ui.activeLabelId,
          labelName: ui.activeLabelName,
          labelColor: ui.activeLabelColor,
          frameNumber: 0,
          type: 'polygon',
          geometry: [],
          groupId,
          instanceId,
          source: 'manual',
          isFinal: ann.finalLayer ? true : undefined,
          visible: true,
        }),
      },
    ];
  } else {
    objects = objectsWhere((a) => a.labelId === ui.activeLabelId);
  }
  const { removed, added, holes } = correct(objects, kept, mode, geometry);
  // An erase inside a shape, away from its edge, erases nothing because a
  // shape cannot have holes. The user is told why.
  const why = holes > 0 ? NO_HOLES : null;
  if (removed.length === 0 && added.length === 0) return why;
  if (!ann.replaceShapes(removed, added)) {
    return 'That would pass the most shapes you can have on this sample.';
  }
  // A new object becomes the selection, so the next strokes add to it.
  if (!selected && mode === 'paint' && added.length > 0) {
    ann.setSelectedAnnotationId(added[0]!.id);
    return null;
  }
  // When the selected shape was redrawn, select the new shape of the same
  // object (on the same slice if possible).
  if (selected && removed.includes(selected.id)) {
    const key = objectKey(selected);
    const next =
      added.find((a) => objectKey(a) === key && a.frameNumber === selected.frameNumber) ??
      added.find((a) => objectKey(a) === key);
    ann.setSelectedAnnotationId(next?.id ?? null);
  }
  return why;
}
