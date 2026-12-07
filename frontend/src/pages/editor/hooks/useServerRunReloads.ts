import { useEffect, useRef, useState } from 'react';
import { useAnnotationStore, useEditorUIStore, type EditorAnnotation } from '@/stores/editor';
import { useTrackingStore } from '@/stores/editor/trackingStore';
import { useDetection } from '@/hooks/useDetection';
import { useSegment } from '@/hooks/useSegment';
import { useTrackRunEnds } from '@/hooks/editor/useTrackRunEnds';
import { refusedAsShapesLocked, shapesLockedWords } from '@/hooks/editor/readOnlyNotice';
import { isScanOpen } from '@/stores/editor/scanStore';
import { isRunActive, type TrackingRun } from '@/api/tracking';
import { isDetectionActive } from '@/api/detection';
import { isSegmentActive } from '@/api/segment';
import { isOwnAnnotation } from '@/lib/annotationOwnership';
import { SHAPE_CHANGING_TOOLS } from '@/lib/tools';

/**
 * Locks the shapes of the labels the user's Track runs track, while they are in
 * progress on this sample (`lockedLabels`: null for a run of every label). The
 * run reads those shapes and writes its own results, so they cannot be edited
 * until it ends. Other labels, events (slice marks on a scan) and text can
 * still be edited: the editor's save sends only what changed, so it never
 * touches the rows the run writes. A run reads and writes only the layer of
 * the user who started it, so other users can keep working.
 */
function useShapesLockWhileTracking(lockedLabels: string[] | null | undefined) {
  const key =
    lockedLabels === undefined ? '' : lockedLabels === null ? '*' : lockedLabels.join(',');
  const words =
    lockedLabels === undefined ? null : shapesLockedWords(isScanOpen(), lockedLabels === null);
  useEffect(() => {
    const store = useAnnotationStore.getState();
    if (lockedLabels === undefined || words === null) {
      store.setShapesLocked(null);
      return;
    }
    store.setShapesLocked(words, lockedLabels);
    return () => useAnnotationStore.getState().setShapesLocked(null);
    // The key stands for lockedLabels, a new array on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, words]);
  // A shape tool with a locked label (in use when the run started, or picked
  // during it) goes back to Select, with the reason, before it is used: an AI
  // Segment click would otherwise run SAM2 for a shape that cannot be kept. A
  // half-drawn shape is discarded.
  const activeTool = useEditorUIStore((s) => s.activeTool);
  const activeLabelId = useEditorUIStore((s) => s.activeLabelId);
  useEffect(() => {
    if (lockedLabels === undefined || !SHAPE_CHANGING_TOOLS.has(activeTool)) return;
    if (lockedLabels !== null && !(activeLabelId && lockedLabels.includes(activeLabelId))) return;
    useEditorUIStore.getState().setActiveTool('select');
    refusedAsShapesLocked([activeLabelId]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, activeTool, activeLabelId]);
}

interface ServerRunOptions {
  sampleId: string | undefined;
  currentUserId: string | undefined;
  unsavedWork: boolean;
  isSaving: boolean;
  reloadFromServer: () => Promise<void>;
}

/**
 * Follows the user's Track, Detect and TotalSegmentator runs on this sample.
 * Each run writes its results on the server, so when one ends while the page is
 * open, its results are not shown here yet. The page reloads the annotations at
 * once if there is no unsaved work and no shape is being drawn (a reload would
 * lose either), and otherwise after the next save.
 */
export function useServerRunReloads({
  sampleId,
  currentUserId,
  unsavedWork,
  isSaving,
  reloadFromServer,
}: ServerRunOptions) {
  // A shape being drawn also delays the reload, since the reload would discard it.
  const drawingShape = useAnnotationStore((s) => s.drawingPoints.length > 0);
  const quiet = !unsavedWork && !isSaving && !drawingShape;

  // Reloads asked for below, during render, each one done once by this effect.
  const [reloadsAsked, setReloadsAsked] = useState(0);
  const reloadsDone = useRef(0);
  useEffect(() => {
    if (reloadsDone.current === reloadsAsked) return;
    reloadsDone.current = reloadsAsked;
    void reloadFromServer();
  }, [reloadsAsked, reloadFromServer]);

  // The number of Detect boxes and of TotalSegmentator outlines that a finished
  // run created and the page has not loaded yet, one count per kind of run;
  // each panel shows its own until the reload. A run also replaces on the
  // server what an earlier run found for those labels (Detect frame by frame as
  // it goes, TotalSegmentator when it writes its outlines), so editing one of
  // those old shapes still shown here would be refused as changed elsewhere.
  type Unseen = { sampleId: string; count: number } | null;
  const [unseenDetect, setUnseenDetect] = useState<Unseen>(null);
  const [unseenSegment, setUnseenSegment] = useState<Unseen>(null);
  const detection = useDetection(sampleId, (run) =>
    setUnseenDetect({ sampleId: run.sample_id, count: run.boxes }),
  );
  const segment = useSegment(sampleId, (run) =>
    setUnseenSegment({ sampleId: run.sample_id, count: run.shapes }),
  );
  const unseenBoxes =
    unseenDetect && unseenDetect.sampleId === sampleId ? unseenDetect.count : null;
  const unseenShapes =
    unseenSegment && unseenSegment.sampleId === sampleId ? unseenSegment.count : null;
  const unseenAny = unseenBoxes != null || unseenShapes != null;
  if (unseenAny && quiet) {
    setUnseenDetect(null);
    setUnseenSegment(null);
    setReloadsAsked((n) => n + 1);
  }

  const trackRuns = useTrackingStore((s) => s.runs);
  // The user's runs in progress on this sample show their progress in the
  // strip at the top of the picture.
  const myRuns = trackRuns.filter((r) => r.created_by_id === currentUserId && isRunActive(r));
  const trackingNow = myRuns.length > 0;
  // The labels those runs track: undefined with no run, null when one tracks
  // every label.
  const lockedLabels = !trackingNow
    ? undefined
    : myRuns.some((r) => !r.label_ids)
      ? null
      : [...new Set(myRuns.flatMap((r) => r.label_ids ?? []))];
  const detectingNow = isDetectionActive(detection);
  const segmentingNow = isSegmentActive(segment);
  useShapesLockWhileTracking(lockedLabels);

  // On the server, a Track run replaces the shapes of its objects that the user
  // accepted on the frames it tracks again, and adds the outlines drawn on those
  // frames to the object it tracks from. When a run ends with the page open, the
  // page still shows the old shapes, which hide the new results, and saving them
  // would be refused as out of date. So the page reloads, and tracked shapes are
  // not accepted until the reload. A run in the final set does the same to the
  // final set's shapes, whatever their source.
  const [trackEnded, setTrackEnded] = useState<string | null>(null);
  useTrackRunEnds(sampleId, (ended) => {
    const spans = ended.map((r) => [r.start_frame, r.end_frame] as [number, number]);
    // Show the run's results again on frames where the user had deleted a
    // tracked shape.
    useTrackingStore.getState().undecline(spans);
    const changedBy = (a: EditorAnnotation, run: TrackingRun) =>
      run.is_final
        ? !!a.isFinal && (a.type === 'polygon' || a.type === 'bounding_box')
        : ((a.source === 'propagated' && !!a.trackId) ||
            (a.type === 'polygon' && a.source !== 'propagated' && !a.isFinal)) &&
          isOwnAnnotation(a, currentUserId);
    const remade = (a: EditorAnnotation) =>
      ended.some(
        (r) => changedBy(a, r) && a.frameNumber >= r.start_frame && a.frameNumber <= r.end_frame,
      );
    if (sampleId && useAnnotationStore.getState().annotations.some(remade)) {
      setTrackEnded(sampleId);
    }
  });
  const reloadAfterTrack = trackEnded != null && trackEnded === sampleId;
  if (reloadAfterTrack && quiet) {
    setTrackEnded(null);
    setReloadsAsked((n) => n + 1);
  }

  return {
    detection,
    segment,
    unseenBoxes,
    unseenShapes,
    trackingNow,
    detectingNow,
    segmentingNow,
    serverRunNow: trackingNow || detectingNow || segmentingNow,
    reloadAfterTrack,
  };
}
