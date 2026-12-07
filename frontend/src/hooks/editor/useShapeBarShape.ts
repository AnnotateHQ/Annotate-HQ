import { annotationById } from '@/lib/annotationIndex';
import { isOwnAnnotation } from '@/lib/annotationOwnership';
import { useAuthStore } from '@/stores/authStore';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  type EditorAnnotation,
} from '@/stores/editor';

/** The outline the shape bar (ShapeBar) is for: the selected shape, while the
 *  Select tool is active, when it is an outline on the frame shown that the
 *  user may change. Null otherwise. */
export function useShapeBarShape(): EditorAnnotation | null {
  const uid = useAuthStore((s) => s.user?.id);
  const select = useEditorUIStore(
    (s) => s.activeTool === 'select' && s.workspaceMode === 'standard',
  );
  const frame = usePlaybackStore((s) => s.currentFrame);
  const readOnly = useAnnotationStore((s) => s.readOnly && !s.readOnlyTransient);
  const shape = useAnnotationStore((s) => annotationById(s.annotations, s.selectedAnnotationId));
  if (!select || readOnly || !shape || shape.type !== 'polygon' || !shape.visible) return null;
  if (shape.frameNumber !== frame || !isOwnAnnotation(shape, uid)) return null;
  return shape;
}
