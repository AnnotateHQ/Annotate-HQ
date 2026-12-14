import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { noSoundText } from '@/lib/soundNote';
import { Wand2 } from 'lucide-react';
import type { Dataset, Sample } from '@/types';
import type { Label } from '@/api/labels';
import { hlsMasterUrl } from '@/api/media';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  useViewportStore,
} from '@/stores/editor';
import { useScanStore } from '@/stores/editor/scanStore';
import { storedSize } from '@/lib/hls';
import { followPanDrag, panForZoomAt, viewTransform, type Size } from '@/lib/canvasGeometry';
import { annotationById } from '@/lib/annotationIndex';
import { isOwnAnnotation } from '@/lib/annotationOwnership';
import { eventWords } from '@/lib/eventWords';
import { useFrameNaming } from '@/lib/frameNaming';
import { wheelStep } from '@/lib/wheelStep';
import { NO_LABEL_NOTICE_TOOLS } from '@/lib/tools';
import { isPropagatable } from '@/hooks/propagationResults';
import VideoPlayer from '@/components/editor/VideoPlayer';
import ScanViewer, { ScanLoadFailed, ScanOverlay } from '@/components/editor/ScanViewer';
import ScanViewsGrid from '@/components/editor/ScanViewsGrid';
import AnnotationCanvas from '@/components/editor/AnnotationCanvas';
import IssueDialog from '@/components/editor/IssueDialog';
import TextBar from '@/components/editor/TextBar';
import { FrameLoadingOverlay } from '@/components/editor/EditorNotices';
import { PROMPT_TOOL_NAME } from '../editorWords';
import type { VideoState } from '../hooks/useVideoState';
import ToolHintStrip, { type RunsNow } from './ToolHintStrip';
import { useShapeBarShape } from '@/hooks/editor/useShapeBarShape';
import FrameTagsOverlay from './FrameTagsOverlay';

/** How much one wheel step zooms. */
const ZOOM_STEP = 1.08;

/**
 * Positions the video (or a CT's axial slice) with the same transform as the
 * shapes drawn over it (viewTransform in lib/canvasGeometry), not with CSS
 * object-fit: contain. object-fit uses the element's own aspect ratio, which
 * follows the HLS rendition playing and can differ slightly from the annotation
 * space because of rounding, so the picture and the shapes would drift apart
 * after a rendition switch. Instead the video is stretched to the annotation
 * space's rectangle, where any such difference becomes a sub-pixel stretch of
 * the picture.
 *
 * The component subscribes to the zoom and pan itself, so zooming or panning
 * re-renders only this layer.
 */
function VideoLayer({ canvas, children }: { canvas: Size; children: ReactNode }) {
  const zoom = useViewportStore((s) => s.zoom);
  const pan = useViewportStore((s) => s.stagePosition);
  const videoSize = useViewportStore((s) => s.videoSize);
  const view = viewTransform(canvas, videoSize, zoom, pan);
  return (
    <div
      style={{
        position: 'absolute',
        left: view.left,
        top: view.top,
        width: view.width,
        height: view.height,
        pointerEvents: 'none',
      }}
    >
      {children}
    </div>
  );
}

/** A "Propagate this object" button under the picture, shown while the user
 *  has selected one of their own objects that can be propagated, so they do
 *  not have to find the action in the right-click menu. */
function PropagateButton({ currentUserId }: { currentUserId: string | undefined }) {
  const selectTool = useEditorUIStore((s) => s.activeTool === 'select');
  const selected = useAnnotationStore((s) => annotationById(s.annotations, s.selectedAnnotationId));
  const n = useFrameNaming();
  if (!selectTool || !selected || !isPropagatable(selected)) return null;
  if (!isOwnAnnotation(selected, currentUserId)) return null;
  return (
    <button
      onClick={() => {
        const ui = useEditorUIStore.getState();
        ui.setSidebarCollapsed(false);
        ui.setPropagateAnnotationId(selected.id);
      }}
      title={`Track this object across ${n.words} with SAM2`}
      className="absolute bottom-3 left-1/2 -translate-x-1/2 z-40 flex items-center gap-1.5 bg-blue-600 text-white text-xs font-semibold px-3.5 py-2 rounded-full shadow-lg hover:bg-blue-700 transition-colors"
    >
      <Wand2 size={14} />
      Propagate this object →
    </button>
  );
}

/** Shows where an event range (a slice range on a CT) starts, while its end
 *  has not been marked yet. */
function EventRangeHint({ isScan }: { isScan: boolean }) {
  const start = useEditorUIStore((s) => s.eventRangeStart);
  const eventsMode = useEditorUIStore((s) => s.workspaceMode === 'events');
  const n = useFrameNaming();
  if (start === null || !eventsMode) return null;
  const range = eventWords(isScan).range;
  return (
    <div className="absolute bottom-2 left-2 bg-slate-800/80 text-white text-xs px-2 py-1 rounded z-30 pointer-events-none">
      {range.charAt(0).toUpperCase() + range.slice(1)} start: {n.word} {n.show(start)}
      <span className="text-slate-300 ml-2">Navigate to end → press ]</span>
    </div>
  );
}

/** The notice shown over the picture while it does not show the frame in the
 *  counter yet. It subscribes to the current frame only when no pending frame
 *  is passed in. */
function PictureLoadingOverlay({
  pendingFrame,
  ...rest
}: {
  pendingFrame: number | null;
  stuck: boolean;
  late: boolean;
  cannotPlay: boolean;
  failed: boolean;
}) {
  const frame = usePlaybackStore((s) => pendingFrame ?? s.currentFrame);
  return <FrameLoadingOverlay frame={frame} {...rest} />;
}

/**
 * The working area: the picture with the shapes over it, the strips and badges
 * placed on it, the other views beside a CT's axial view, the Fine-tune view
 * covering all of it, and the Text mode bar below it.
 */
export default function EditorCanvasArea({
  sample,
  dataset,
  video,
  showLabelPopover,
  isSuperuser,
  runs,
  pendingFrame,
  labels,
  save,
  currentUserId,
}: {
  sample: Sample;
  dataset: Dataset;
  video: VideoState;
  /** The tool the label prompt is open for, or null when it is closed. */
  showLabelPopover: string | null;
  isSuperuser: boolean;
  runs: RunsNow;
  /** The frame that drawing is waiting for (from useReadOnlyState). */
  pendingFrame: number | null;
  labels: Label[];
  save: () => Promise<boolean>;
  currentUserId: string | undefined;
}) {
  const { scanMeta, hasStream, videoRun, awaitingPicture, pictureLate, cannotPlay } = video;
  const activeTool = useEditorUIStore((s) => s.activeTool);
  const workspaceMode = useEditorUIStore((s) => s.workspaceMode);
  const activeLabelId = useEditorUIStore((s) => s.activeLabelId);
  const activeLabelName = useEditorUIStore((s) => s.activeLabelName);
  const activeLabelColor = useEditorUIStore((s) => s.activeLabelColor);
  const brightness = useViewportStore((s) => s.brightness);
  const contrast = useViewportStore((s) => s.contrast);
  const frameStuck = usePlaybackStore((s) => s.frameStuck);
  const streamFailed = usePlaybackStore((s) => s.streamFailed);
  // How a CT's three views are laid out (ScanControls).
  const scanLayout = useScanStore((s) => s.layout);
  const scanArrangement = useScanStore((s) => s.rowArrangement);
  // A CT whose volume could not be loaded shows its own notice with Retry
  // (ScanLoadFailed), so the loading notice is not shown over it.
  const scanLoadFailed = useScanStore((s) => s.error !== null);
  // The view last clicked or scrolled (see ScanView in scanStore).
  const axialActive = useScanStore((s) => s.activeView === 'axial');

  // Paint and Erase are the CT brush, which has its own bar over the views.
  const brushing = activeTool === 'paint' || activeTool === 'erase';
  const scanBrushing = !!scanMeta && brushing;
  const shapeBar = useShapeBarShape() !== null;
  const redrawing = useEditorUIStore((s) => s.redrawing);
  // When a strip runs across the top of the picture, the badges are placed below it.
  const belowStrip =
    activeTool === 'ai_tools' ||
    activeTool === 'polygon' ||
    activeTool === 'slice' ||
    scanBrushing ||
    shapeBar ||
    redrawing ||
    runs.serverRunNow;
  const badgeTop = belowStrip ? 'top-9' : 'top-2';
  // Where the picture (the axial view on a CT) sits: the whole area, or its
  // place in the three-view or 2 x 2 layout.
  const axialPlace =
    scanMeta && scanLayout === 'row'
      ? {
          row: 'left-0 inset-y-0 w-1/3',
          stacked: 'left-0 inset-y-0 w-2/3',
          column: 'inset-x-0 top-0 h-1/3',
        }[scanArrangement]
      : scanMeta && scanLayout === 'grid'
        ? 'left-0 top-0 w-1/2 h-1/2'
        : 'inset-0';

  // The annotation coordinate space has the size of the 720p base rendition,
  // computed from the dataset's size the same way the server's transcode does
  // (height 720, even width). The player's videoSize is fixed to it rather
  // than to the rendition playing, since a dataset may also stream a taller
  // rendition that is used only for viewing.
  const coordSize = useMemo(
    () => storedSize(dataset.width, dataset.height),
    [dataset.width, dataset.height],
  );

  // The picture's container is measured when it mounts and whenever it
  // resizes. A callback ref is used so the measurement also runs each time the
  // element is mounted again.
  const containerRef = useRef<HTMLDivElement | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const [canvasSize, setCanvasSize] = useState<Size>({ width: 800, height: 600 });
  const containerCallbackRef = useCallback((node: HTMLDivElement | null) => {
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;
    containerRef.current = node;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    setCanvasSize({ width: rect.width, height: rect.height });
    const observer = new ResizeObserver(() => {
      const r = node.getBoundingClientRect();
      setCanvasSize({ width: r.width, height: r.height });
    });
    observer.observe(node);
    resizeObserverRef.current = observer;
  }, []);

  // The trackpad scroll added up towards the next slice (CT scans, see below).
  const wheelRest = useRef(0);
  // The wheel zooms around the cursor. This uses a native listener rather than
  // React's, because only a non-passive listener can stop the page scrolling.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // On a CT scan, the wheel steps through the slices as in a PACS viewer
      // (scrolling down moves towards the feet); with Ctrl it zooms, as on a
      // video.
      if (useScanStore.getState().datasetId !== null && !e.ctrlKey && !e.metaKey) {
        // One slice per mouse-wheel notch. A trackpad's small movements are
        // added up until they make one step; otherwise it would race through
        // the slices.
        const pb = usePlaybackStore.getState();
        if (pb.capturing) return;
        const step = wheelStep(wheelRest, e.deltaY);
        if (step) pb.setCurrentFrame(pb.currentFrame + step);
        return;
      }
      const vp = useViewportStore.getState();
      const nextZoom =
        e.deltaY < 0 ? Math.min(10, vp.zoom * ZOOM_STEP) : Math.max(0.1, vp.zoom / ZOOM_STEP);
      const rect = el.getBoundingClientRect();
      const at = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      vp.setStagePosition(
        panForZoomAt(canvasSize, vp.videoSize, vp.zoom, vp.stagePosition, nextZoom, at),
      );
      vp.setZoom(nextZoom);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [canvasSize]);

  return (
    // data-axial-area lets the CT scan panel (ScanSidePanel) measure the space
    // it shares with this area.
    <div data-axial-area className="flex-1 min-w-0 flex flex-col overflow-hidden">
      <main className="flex-1 min-h-0 relative overflow-hidden">
        <div
          ref={containerCallbackRef}
          className={`absolute bg-[#1a1a2e] dark:bg-black overflow-hidden ${axialPlace}`}
          style={{ filter: `brightness(${brightness}%) contrast(${contrast}%)` }}
          onPointerDownCapture={() => {
            if (scanMeta) useScanStore.getState().setActiveView('axial');
          }}
          onWheelCapture={() => {
            if (scanMeta) useScanStore.getState().setActiveView('axial');
          }}
          onMouseDown={(e) => {
            // Middle-click, or Alt and the left button, pans from anywhere.
            if (e.button === 1 || (e.button === 0 && e.altKey)) {
              e.preventDefault();
              const vp = useViewportStore.getState();
              followPanDrag(e, vp.stagePosition, vp.setStagePosition);
            }
          }}
        >
          <VideoLayer canvas={canvasSize}>
            {scanMeta ? (
              <ScanViewer
                key={`${dataset.id}-${dataset.video_version ?? ''}`}
                datasetId={dataset.id}
                meta={scanMeta}
                coordSize={coordSize}
              />
            ) : (
              // The player is recreated when a stream becomes available, because
              // a player created without a stream would never show a picture.
              // It then resumes at the sample's frame. A job that keeps the
              // existing stream does not restart it.
              <VideoPlayer
                key={hasStream ? 'stream' : 'no-stream'}
                hlsUrl={hlsMasterUrl(dataset.id)}
                coordSize={coordSize}
                streamExpected={hasStream || videoRun}
                soundDatasetId={hasStream && dataset.has_sound ? dataset.id : null}
                noSound={hasStream ? noSoundText(dataset) : null}
              />
            )}
          </VideoLayer>
          {/* The shapes: a Konva stage over the whole container that applies
              the view's transform itself, with no CSS transform on it, so
              getPointerPosition() stays accurate. */}
          <div className="absolute inset-0">
            <AnnotationCanvas
              width={canvasSize.width}
              height={canvasSize.height}
              labelPromptOpen={showLabelPopover !== null}
            />
          </div>
          {/* For a CT scan: the details a PACS viewer shows in the view's corners. */}
          {scanMeta && <ScanOverlay meta={scanMeta} />}
        </div>
        {/* The outline of the view in use, outside the container so that the
            picture's brightness and contrast do not change its colour. */}
        {scanMeta && axialActive && (
          <div
            aria-hidden
            data-testid="scan-axial-active"
            className={`absolute ${axialPlace} border-2 border-emerald-400 pointer-events-none z-20`}
          />
        )}
        {/* For a CT scan in the three-view or 2 x 2 layout: the other views
            beside the axial one, and the notice with Retry when the volume could
            not be loaded. */}
        {scanMeta && <ScanViewsGrid meta={scanMeta} />}
        {scanMeta && <ScanLoadFailed />}

        <ToolHintStrip
          activeTool={activeTool}
          scanBrushing={scanBrushing}
          runs={runs}
          detailed={isSuperuser}
          unitsPerPixel={coordSize && dataset.height ? coordSize.height / dataset.height : 1}
        />

        {/* The label that new shapes get, shown only while a tool that draws
            with it is active. */}
        {activeLabelId &&
          (activeTool === 'polygon' ||
            activeTool === 'rectangle' ||
            activeTool === 'point' ||
            brushing) &&
          !showLabelPopover &&
          workspaceMode === 'standard' && (
            <div
              className={`absolute ${badgeTop} left-2 bg-black/70 text-white text-xs px-2 py-1 rounded flex items-center gap-2 z-30 pointer-events-none`}
            >
              <div className="w-3 h-3 rounded" style={{ backgroundColor: activeLabelColor }} />
              <span>Drawing: {activeLabelName}</span>
            </div>
          )}

        {/* The label prompt of a two-key shortcut. */}
        {showLabelPopover && (
          <div
            className={`absolute ${badgeTop} left-2 bg-[#1e293b] border border-[#334155] text-white text-xs px-3 py-2 rounded-lg z-40 shadow-lg`}
          >
            <span className="font-medium">Select label (1-9)</span>
            <span className="text-gray-400 ml-2">
              for{' '}
              {showLabelPopover === 'mark_end'
                ? `the ${eventWords(!!scanMeta).range}`
                : (PROMPT_TOOL_NAME[showLabelPopover] ?? showLabelPopover)}{' '}
              · Esc to cancel
            </span>
          </div>
        )}

        {!activeLabelId && !NO_LABEL_NOTICE_TOOLS.has(activeTool) && (
          <div
            className={`absolute ${badgeTop} left-2 bg-amber-600/90 text-white text-xs px-2 py-1 rounded z-30 pointer-events-none`}
          >
            Select a label first to draw
          </div>
        )}

        {/* Opens once a region is drawn with the issue tool. */}
        <IssueDialog sampleId={sample.id} />

        <PropagateButton currentUserId={currentUserId} />

        {(pendingFrame !== null || awaitingPicture || streamFailed) &&
          !(scanMeta && scanLoadFailed) && (
            <PictureLoadingOverlay
              pendingFrame={pendingFrame}
              stuck={frameStuck}
              late={awaitingPicture && pictureLate}
              cannotPlay={awaitingPicture && cannotPlay}
              failed={streamFailed}
            />
          )}

        <EventRangeHint isScan={video.isScan} />

        <FrameTagsOverlay
          currentUserId={currentUserId}
          belowStrip={belowStrip}
          belowReadout={!!scanMeta}
        />
      </main>
      {workspaceMode === 'text' && (
        <TextBar labels={labels} workspaceId={dataset.workspace_id} save={save} />
      )}
    </div>
  );
}
