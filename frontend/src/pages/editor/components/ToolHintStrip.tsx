import type { ReactNode } from 'react';
import { Lock, Wand2, Waypoints, ScanSearch, Sparkles } from 'lucide-react';
import type { ToolId } from '@/stores/editor';
import type { DetectionRun } from '@/api/detection';
import type { SegmentRun } from '@/api/segment';
import BrushBar from '@/components/editor/BrushBar';
import ShapeBar from '@/components/editor/ShapeBar';
import { useShapeBarShape } from '@/hooks/editor/useShapeBarShape';
import SystemStatsBar from '@/components/editor/SystemStatsBar';
import { eventWords } from '@/lib/eventWords';
import { useIsScan } from '@/stores/editor/scanStore';
import { useAnnotationStore, useEditorUIStore } from '@/stores/editor';
import { useTrackingStore } from '@/stores/editor/trackingStore';
import { namesList, TRACKED_LOCKED } from '@/hooks/editor/readOnlyNotice';

/** Which of the user's runs are in progress on the sample, and the runs the GPU status needs. */
export interface RunsNow {
  trackingNow: boolean;
  detectingNow: boolean;
  segmentingNow: boolean;
  serverRunNow: boolean;
  detection: DetectionRun | null | undefined;
  segment: SegmentRun | null | undefined;
}

/** A tool strip, with a solid background, as the shape bar and the brush's bar. */
function Strip({ children }: { children: ReactNode }) {
  return (
    <div className="absolute top-0 left-0 right-0 z-40 pointer-events-none bg-[#1e293b] border-b border-[#334155] px-3 py-1">
      <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-0.5 text-xs">
        {children}
      </div>
    </div>
  );
}

function Key({ children }: { children: ReactNode }) {
  return <kbd className="px-1 bg-slate-700 rounded text-[0.625rem]">{children}</kbd>;
}

/**
 * The thin strip along the top edge of the picture, kept flush to the edge so it
 * covers little of the frame. It shows how to use the active tool (AI Segment,
 * Polygon, the cut tool, a redraw of part of an outline, or the brush on a CT
 * scan), the shape bar while an outline is selected, or otherwise which of the
 * user's runs is in progress, with the GPU status.
 */
export default function ToolHintStrip({
  activeTool,
  scanBrushing,
  runs,
  detailed,
  unitsPerPixel = 1,
}: {
  activeTool: ToolId;
  /** Paint or Erase is active on a CT scan, so the brush's own bar is shown instead. */
  scanBrushing: boolean;
  runs: RunsNow;
  /** Show the GPU details (for superusers). */
  detailed: boolean;
  /** Annotation units in one pixel of the image, for the shape bar. */
  unitsPerPixel?: number;
}) {
  const isScan = useIsScan();
  const redrawing = useEditorUIStore((s) => s.redrawing);
  // The labels the user's Track run locks: null for every label.
  const lockedLabelIds = useAnnotationStore((s) => s.lockedLabelIds);
  const labelNames = useTrackingStore((s) => s.labels);
  const shape = useShapeBarShape();
  const stats = (
    <SystemStatsBar detailed={detailed} detection={runs.detection} segment={runs.segment} />
  );
  const withStats = <div className="border-l border-[#334155] pl-3">{stats}</div>;

  if (scanBrushing) return <BrushBar status={runs.serverRunNow ? stats : null} />;
  if (redrawing) {
    return (
      <Strip>
        <span className="text-white font-medium whitespace-nowrap">Redraw part</span>
        <span className="text-gray-300 whitespace-nowrap">Click to add points</span>
        <span className="text-gray-300 whitespace-nowrap">
          <Key>Shift</Key> pressed: continuous drawing
        </span>
        <span className="text-gray-300 whitespace-nowrap">
          Click another dot of the outline to finish
        </span>
        <span className="text-gray-400 whitespace-nowrap">
          Right-click: remove the last point · <Key>Esc</Key> to cancel
        </span>
        {runs.serverRunNow && withStats}
      </Strip>
    );
  }
  if (shape) {
    return (
      <ShapeBar
        key={shape.id}
        shape={shape}
        unitsPerPixel={unitsPerPixel}
        status={runs.serverRunNow ? stats : null}
      />
    );
  }
  if (activeTool === 'slice') {
    return (
      <Strip>
        <span className="text-white font-medium whitespace-nowrap">
          {isScan ? 'Cut shape' : 'Slice'}
        </span>
        <span className="text-gray-300 whitespace-nowrap">
          Click two points across a shape to cut it in two
        </span>
        <span className="text-gray-400 whitespace-nowrap">
          <Key>Esc</Key> to cancel
        </span>
        {runs.serverRunNow && withStats}
      </Strip>
    );
  }
  if (activeTool === 'ai_tools') {
    return (
      <Strip>
        <span className="text-white font-medium flex items-center gap-1 whitespace-nowrap">
          <Wand2 size={12} className="text-purple-400" />
          AI Segment (SAM2)
        </span>
        <span className="text-gray-300 whitespace-nowrap">
          <span className="text-green-400">●</span> Left-click: Include
        </span>
        <span className="text-gray-300 whitespace-nowrap">
          <span className="text-red-400">●</span> Right-click: Exclude
        </span>
        <span className="text-gray-400 whitespace-nowrap">W: Confirm · Esc: Cancel</span>
        {withStats}
      </Strip>
    );
  }
  if (activeTool === 'polygon') {
    return (
      <Strip>
        <span className="text-white font-medium whitespace-nowrap">Polygon</span>
        <span className="text-gray-300 whitespace-nowrap">Click to add points</span>
        <span className="text-gray-300 whitespace-nowrap">
          <Key>Shift</Key> pressed: continuous drawing
        </span>
        <span className="text-gray-300 whitespace-nowrap">
          <Key>W</Key> to finish
        </span>
        <span className="text-gray-400 whitespace-nowrap">
          <Key>Esc</Key> to cancel
        </span>
        {runs.serverRunNow && withStats}
      </Strip>
    );
  }
  if (!runs.serverRunNow) return null;
  return (
    <Strip>
      {runs.trackingNow && (
        <>
          <span className="text-white font-medium flex items-center gap-1 whitespace-nowrap">
            <Waypoints size={12} className="text-purple-400" />
            Tracking (SAM2)
          </span>
          {/* A run of some labels does not name them here (there may be many):
              the label lists mark them with a lock, and the hover names them. */}
          {lockedLabelIds === null ? (
            <span className="text-amber-300 whitespace-nowrap">
              {`Shapes cannot be used until it ends · ${eventWords(isScan).mode} and Text can be used`}
            </span>
          ) : (
            <span
              className="text-amber-300 whitespace-nowrap flex items-center gap-1"
              title={`Locked: ${namesList(lockedLabelIds.map((id) => labelNames[id]?.name ?? 'Unknown label'))}`}
            >
              <Lock size={11} aria-hidden />
              {TRACKED_LOCKED}
            </span>
          )}
        </>
      )}
      {runs.detectingNow && (
        <span className="text-white font-medium flex items-center gap-1 whitespace-nowrap">
          <ScanSearch size={12} className="text-purple-400" />
          Detection (YOLOX)
        </span>
      )}
      {runs.segmentingNow && (
        <span className="text-white font-medium flex items-center gap-1 whitespace-nowrap">
          <Sparkles size={12} className="text-purple-400" />
          TotalSegmentator
        </span>
      )}
      {withStats}
    </Strip>
  );
}
