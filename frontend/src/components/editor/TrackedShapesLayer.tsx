import { Line } from 'react-konva';
import { useMemo } from 'react';
import type { EditorAnnotation } from '../../stores/editor';
import { useTrackingStore, visibleShapes } from '../../stores/editor/trackingStore';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { withAlpha } from '../../lib/labelColor';

interface Props {
  frame: number;
  /** The frame's annotations. A tracked shape that has been corrected by hand
   *  on this frame is hidden in favour of the corrected one. */
  annotations: EditorAnnotation[];
  invScale: number;
}

/** Draws the tracked shapes of this frame, below the user's own shapes. The
 *  layer does not listen for clicks, so the drawing tools ignore it; a right
 *  click reaches a tracked shape through the canvas (AnnotationCanvas). */
export default function TrackedShapesLayer({ frame, annotations, invScale }: Props) {
  const shown = useTrackingStore((s) => s.shown);
  const blocks = useTrackingStore((s) => s.blocks);
  const objects = useTrackingStore((s) => s.objects);
  const labels = useTrackingStore((s) => s.labels);
  const declined = useTrackingStore((s) => s.declined);
  const hiddenAnnotatorIds = useEditorUIStore((s) => s.hiddenAnnotatorIds);
  const workspaceMode = useEditorUIStore((s) => s.workspaceMode);
  const clips = usePlaybackStore((s) => s.clips);
  const final = useAnnotationStore((s) => s.finalLayer);
  const userId = useAuthStore((s) => s.user?.id);

  const shapes = useMemo(
    () =>
      workspaceMode !== 'standard'
        ? []
        : visibleShapes(
            { blocks, objects, shown, declined },
            frame,
            annotations,
            hiddenAnnotatorIds,
            clips,
            { final, userId },
          ),
    [
      final,
      userId,
      shown,
      workspaceMode,
      annotations,
      objects,
      blocks,
      declined,
      frame,
      hiddenAnnotatorIds,
      clips,
    ],
  );

  const colorOf = (objectId: string) => {
    const object = objects.find((o) => o.id === objectId);
    return (object && labels[object.label_id]?.color) || '#888888';
  };

  return (
    <>
      {shapes.flatMap((shape) =>
        shape.rings.map((ring, i) => {
          const color = colorOf(shape.object_id);
          return (
            <Line
              key={`tracked-${shape.object_id}-${i}`}
              points={ring.flat()}
              fill={withAlpha(color, '26')}
              stroke={color}
              strokeWidth={1.5 * invScale}
              dash={[6 * invScale, 3 * invScale]}
              closed
              listening={false}
            />
          );
        }),
      )}
    </>
  );
}
