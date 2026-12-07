import { X } from 'lucide-react';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '@/stores/editor';
import { annotationsCovering } from '@/lib/annotationIndex';
import { belongsToMode } from '@/lib/editorMode';
import { isOthersAnnotation } from '@/lib/annotationOwnership';
import { isScanNow } from '@/lib/frameNaming';

/**
 * Shows the tags on the current frame as badges at the top right of the
 * picture. A click on a badge selects its tag and opens the Objects tab, which
 * shows it; the X on one of the user's own tags removes it, which Ctrl+Z
 * undoes. A tag can cover thousands of frames, so a plain click never removes
 * it. The badges appear in Events mode only: tags belong to the event layer, and in the other modes they
 * would be the only part of a hidden layer left on screen, where a stray click
 * could delete one.
 *
 * The component subscribes to the current frame itself, so during playback only
 * these badges re-render.
 */
export default function FrameTagsOverlay({
  currentUserId,
  belowStrip,
  belowReadout = false,
}: {
  currentUserId: string | undefined;
  /** A strip runs across the top of the picture, so the badges are placed below it. */
  belowStrip: boolean;
  /** A CT scan shows its window (W and L) at the top right, so the badges go below it. */
  belowReadout?: boolean;
}) {
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const annotations = useAnnotationStore((s) => s.annotations);
  const workspaceMode = useEditorUIStore((s) => s.workspaceMode);
  const hiddenAnnotatorIds = useEditorUIStore((s) => s.hiddenAnnotatorIds);
  const frameTags = annotationsCovering(
    annotations,
    currentFrame,
    (ann) =>
      ann.type === 'tag' &&
      belongsToMode(ann.type, workspaceMode) &&
      !(ann.createdById && !ann.isFinal && hiddenAnnotatorIds.has(ann.createdById)) &&
      (ann.frameNumber === currentFrame ||
        (ann.frameStart != null &&
          ann.frameEnd != null &&
          currentFrame >= ann.frameStart &&
          currentFrame <= ann.frameEnd)),
  );
  if (frameTags.length === 0) return null;
  return (
    <div
      className={`absolute ${belowStrip ? 'top-9' : belowReadout ? 'top-7' : 'top-2'} right-2 flex flex-wrap gap-1 z-30 max-w-xs`}
    >
      {frameTags.map((tag) => {
        const others = isOthersAnnotation(tag, currentUserId);
        const name = tag.labelName || 'Tag';
        return (
          <div
            key={tag.id}
            className={`flex items-center rounded text-xs font-medium text-white shadow-md ${
              others ? 'opacity-70' : ''
            }`}
            style={{ backgroundColor: tag.labelColor || '#666' }}
          >
            <button
              type="button"
              className={`px-2 py-1 hover:opacity-80 ${others ? '' : 'pr-1'}`}
              onClick={() => {
                useAnnotationStore.getState().setSelectedAnnotationId(tag.id);
                // The Objects tab shows the selected event's Start and End.
                useEditorUIStore.getState().setSidebarTab('objects');
              }}
              title={
                others
                  ? `"${name}" (another annotator's ${isScanNow() ? 'slice mark' : 'tag'})`
                  : `Select "${name}"`
              }
            >
              {name}
            </button>
            {!others && (
              <button
                type="button"
                className="pr-2 py-1 hover:opacity-80"
                onClick={() => useAnnotationStore.getState().removeAnnotation(tag.id)}
                title={`Remove "${name}"`}
                aria-label={`Remove "${name}"`}
              >
                <X size={12} className="opacity-70" />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
