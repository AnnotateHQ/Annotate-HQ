import { useRef, useCallback, useMemo, useEffect, useState } from 'react';
import { usePlaybackStore, useAnnotationStore, useEditorUIStore } from '../../stores/editor';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { useAuthStore } from '../../stores/authStore';
import { isOthersAnnotation, raterLanes } from '@/lib/annotationOwnership';
import { frameToX as frameToXOf, xToFrame as xToFrameOf } from '@/lib/timelineMath';
import { joinClips } from '@/lib/sampleClips';
import { withAlpha } from '../../lib/labelColor';
import { mergeOverlaps, type TimelineRange } from '@/lib/timelineRanges';
import { heldFrames, stretchesLeft } from '@/lib/trackingRun';
import { objectInLayer } from '@/lib/trackLayer';
import { useIsScan } from '../../stores/editor/scanStore';

/** Maximum height of the label rows before they scroll: about seven rows, fewer
 *  on a short screen. It is in rem so that it grows with the rows on a wide screen. */
const TIMELINE_MAX_HEIGHT = 'min(8.75rem, 18vh)';

/** Row height and label column width at the usual 16px root font size. */
const BASE_ROW_HEIGHT = 20;
/** Label names longer than this many characters are cut short, and the full
 *  name is shown in a tooltip over the row's name. */
const NAME_CHARS = 12;
const BASE_LABEL_WIDTH = 100;
/** How close to the From line of a range being set up (the playhead) a press
 *  grabs that line rather than setting the range's end, in px at the usual
 *  root font size. */
const FROM_GRAB = 6;

/** The colours the canvas draws in, light and for a CT scan dark. Label
 *  names are near-black on the white rows (near-white on the dark ones),
 *  because a softer grey looks faint at this small size. */
const PALETTE = {
  light: {
    row: '#ffffff',
    rowAlt: '#fafafa',
    track: '#fafafa',
    name: '#0f172a',
    hint: '#334155',
    separator: '#e5e7eb',
    clipEdge: 'rgba(15, 23, 42, 0.55)',
    hatch: 'rgba(15, 23, 42, 0.28)',
    reviewEdge: 'rgba(15, 23, 42, 0.5)',
  },
  dark: {
    row: '#111827',
    rowAlt: '#151d2b',
    track: '#1f2937',
    name: '#f3f4f6',
    hint: '#9ca3af',
    separator: '#374151',
    clipEdge: 'rgba(255, 255, 255, 0.5)',
    hatch: 'rgba(255, 255, 255, 0.3)',
    reviewEdge: 'rgba(255, 255, 255, 0.6)',
  },
} as const;

/**
 * Returns the root font size divided by the usual 16px. The rest of the editor
 * is sized in rem and grows on a wide screen (see index.css), but a canvas draws
 * in plain pixels, so the timeline scales its rows, label column and text by
 * this factor to match. Returns 1 where the font size cannot be read (as in jsdom).
 */
function readRootScale(): number {
  if (typeof document === 'undefined') return 1;
  const px = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(px) && px > 0 ? px / 16 : 1;
}

type AnnotatedRange = TimelineRange;

interface LabelFrameData {
  labelId: string;
  labelName: string;
  color: string;
  ranges: [number, number][]; // [start, end] pairs (inclusive)
  annotatedRanges: AnnotatedRange[]; // ranges with ownership info
}

interface FrameTimelineProps {
  /** The labels to show a row for; null shows every label. */
  visibleLabelIds?: Set<string> | null;
  allLabels?: { id: string; name: string; color: string }[];
  /** Written on the track when no label is shown (none of the kind chosen exists). */
  emptyText?: string;
}

export default function FrameTimeline({
  visibleLabelIds,
  allLabels = [],
  emptyText,
}: FrameTimelineProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // What the pointer held down is doing: setting the end of a range being set
  // up, dragging its From line (the playhead), or moving through the frames.
  const [dragging, setDragging] = useState<'end' | 'from' | 'scrub' | null>(null);
  // Whether the pointer is over that From line, so that it shows it can be
  // dragged.
  const [overFrom, setOverFrom] = useState(false);
  const [containerWidth, setContainerWidth] = useState(300);
  const [uiScale, setUiScale] = useState(readRootScale);
  const colors = PALETTE[useIsScan() ? 'dark' : 'light'];

  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const totalFrames = usePlaybackStore((s) => s.totalFrames);
  const rangeStart = usePlaybackStore((s) => s.rangeStart);
  const rangeEnd = usePlaybackStore((s) => s.rangeEnd);
  const keyframes = usePlaybackStore((s) => s.keyframes);
  const clips = usePlaybackStore((s) => s.clips);

  // The timeline shows only the navigable window [winStart, winEnd], so for a
  // sample that covers part of a video the scrubber maps to the sample's frames,
  // not the whole video. A sample made of clips shows its clips side by side,
  // with no space for the frames between them.
  const winStart = rangeStart;
  const winEnd = rangeEnd != null ? rangeEnd : Math.max(0, totalFrames - 1);
  // A sample with a reduced frame rate is shown the same way: its frames side by
  // side, with no space for the frames between them.
  const keptOnly = usePlaybackStore((s) => s.keptOnly);
  const joined = useMemo(() => {
    if (keptOnly && keyframes?.length) {
      return joinClips(keyframes.map((f) => [f, f] as [number, number]));
    }
    return clips ? joinClips(clips) : null;
  }, [clips, keptOnly, keyframes]);
  const winFrames = Math.max(1, joined ? joined.frames : winEnd - winStart + 1);
  const allAnnotations = useAnnotationStore((s) => s.annotations);
  const currentUserId = useAuthStore((s) => s.user?.id);
  const hiddenAnnotatorIds = useEditorUIStore((s) => s.hiddenAnnotatorIds);
  const openIssueFrames = useEditorUIStore((s) => s.openIssueFrames);
  const trackedObjects = useTrackingStore((s) => s.objects);
  const trackedFrames = useTrackingStore((s) => s.frames);
  const declinedShapes = useTrackingStore((s) => s.declined);
  const finalLayer = useAnnotationStore((s) => s.finalLayer);
  // Propagation overlays: the range about to be propagated, and the propagated-
  // but-not-yet-reviewed range (drawn hatched, shrinking as the user steps forward).
  const propagationPreviewRange = useEditorUIStore((s) => s.propagationPreviewRange);
  const propagationReview = useEditorUIStore((s) => s.propagationReview);
  const setPropagationDragEnd = useEditorUIStore((s) => s.setPropagationDragEnd);
  // "Delete across frames" range band (drawn in red, distinct from propagation blue).
  const deleteRangePreview = useEditorUIStore((s) => s.deleteRangePreview);
  const setDeleteRangeDragEnd = useEditorUIStore((s) => s.setDeleteRangeDragEnd);
  // The range of a Track run being set up.
  const trackRangePreview = useEditorUIStore((s) => s.trackRangePreview);
  const setTrackRangeDragEnd = useEditorUIStore((s) => s.setTrackRangeDragEnd);
  // The range being set up whose end a press on the timeline sets: a
  // propagation's, else the delete tool's, else Track's. Track's band is drawn
  // only when neither of the others is. Its From is the frame on screen.
  const endRange = useMemo(() => {
    if (propagationPreviewRange) {
      return { range: propagationPreviewRange, setEnd: setPropagationDragEnd };
    }
    if (deleteRangePreview) return { range: deleteRangePreview, setEnd: setDeleteRangeDragEnd };
    if (trackRangePreview) return { range: trackRangePreview, setEnd: setTrackRangeDragEnd };
    return null;
  }, [
    propagationPreviewRange,
    setPropagationDragEnd,
    deleteRangePreview,
    setDeleteRangeDragEnd,
    trackRangePreview,
    setTrackRangeDragEnd,
  ]);

  // Respect the reviewer's per-annotator layer toggles
  const annotations = useMemo(
    () =>
      hiddenAnnotatorIds.size === 0
        ? allAnnotations
        : allAnnotations.filter(
            (a) => !(a.createdById && !a.isFinal && hiddenAnnotatorIds.has(a.createdById)),
          ),
    [allAnnotations, hiddenAnnotatorIds],
  );

  // Tracked frames the user has not reviewed yet, per label, drawn as a pale
  // band under the shapes. For the user's own objects, once their frames are
  // loaded, the band covers only the frames still to review: a frame drops out
  // as soon as its tracked shape is accepted (it becomes the user's own shape)
  // or declined. For other people's objects, and before the frames are loaded,
  // the band runs from the object's first frame to its last. While the user
  // has the final set, its objects count as theirs and their own other
  // objects are left out; otherwise the final set's objects are left out.
  const trackedBands = useMemo(() => {
    const out = new Map<string, [number, number][]>();
    const layer = { final: finalLayer, userId: currentUserId };
    const held = trackedFrames
      ? heldFrames(allAnnotations, currentUserId, finalLayer, trackedObjects)
      : null;
    for (const o of trackedObjects) {
      const mine = objectInLayer(o, layer);
      if (!mine && (o.is_final || o.owner_id === currentUserId)) continue;
      let stretches: [number, number][];
      if (held && trackedFrames && mine) {
        stretches = stretchesLeft(o, trackedFrames[o.id] ?? [], held, declinedShapes);
      } else {
        if (o.last_frame == null) continue;
        stretches = [[o.first_frame ?? o.start_frame, o.end_frame ?? o.last_frame]];
      }
      const list = out.get(o.label_id);
      if (list) list.push(...stretches);
      else out.set(o.label_id, stretches);
    }
    return out;
  }, [trackedObjects, trackedFrames, declinedShapes, allAnnotations, currentUserId, finalLayer]);
  // Rounded to whole pixels so that row edges stay sharp. Painting and xToFrame
  // both use LABEL_WIDTH, so a click selects the frame drawn under it.
  const LABEL_WIDTH = Math.round(BASE_LABEL_WIDTH * uiScale);
  const ROW_HEIGHT = Math.round(BASE_ROW_HEIGHT * uiScale);

  // The left edge of frame f's cell, or its right edge, kept inside the track.
  // The same mapping as the painting below.
  const cellX = useCallback(
    (f: number, right = false) => {
      const trackWidth = containerWidth - LABEL_WIDTH;
      const x = frameToXOf(joined ? joined.cellOf(f) : f, {
        labelWidth: LABEL_WIDTH,
        trackWidth,
        winStart: joined ? 0 : winStart,
        winFrames,
      });
      return Math.max(
        LABEL_WIDTH,
        Math.min(containerWidth, right ? x + trackWidth / winFrames : x),
      );
    },
    [LABEL_WIDTH, containerWidth, joined, winStart, winFrames],
  );

  // One lane per contributor, so two people's work on the same label never
  // overlaps on screen. The user's own layer is lane 0 (see raterLanes).
  const { laneOf, laneCount } = useMemo(
    () => raterLanes(annotations, currentUserId),
    [annotations, currentUserId],
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const obs = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setContainerWidth(entry.contentRect.width);
      // The scale is read on every resize rather than once, because the editor
      // page sets its root font size only after this component mounts, and
      // crossing a width breakpoint changes it again. Both change the width of
      // the observed box, so this callback runs each time.
      setUiScale(readRootScale());
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // Build the range data per label. Every label gets a row, not only the annotated ones.
  const labelFrameData = useMemo<LabelFrameData[]>(() => {
    // Build annotation ranges per label (with ownership)
    const annMap = new Map<string, [number, number][]>();
    const rangeMap = new Map<string, AnnotatedRange[]>();
    for (const ann of annotations) {
      if (!annMap.has(ann.labelId)) {
        annMap.set(ann.labelId, []);
        rangeMap.set(ann.labelId, []);
      }
      const start = ann.frameStart ?? ann.frameNumber;
      const end = ann.frameEnd ?? start;
      const isOtherUser = isOthersAnnotation(ann, currentUserId);
      annMap.get(ann.labelId)!.push([start, end]);
      rangeMap.get(ann.labelId)!.push({ start, end, isOtherUser, lane: laneOf(ann) });
    }

    // Merge the ranges that overlap within a lane into one mark, so fifty boxes on
    // one frame are drawn once. The timeline repaints on every frame step, and a
    // detector can produce 100,000 boxes. Ranges that only touch stay separate,
    // so two events end to end still show as two.
    for (const [labelId, list] of rangeMap) rangeMap.set(labelId, mergeOverlaps(list));

    // Start from allLabels so every label gets a row
    if (allLabels.length > 0) {
      return allLabels.map((label) => ({
        labelId: label.id,
        labelName: label.name,
        color: label.color,
        ranges: annMap.get(label.id) || [],
        annotatedRanges: rangeMap.get(label.id) || [],
      }));
    }

    // Fallback if allLabels not provided: only annotated labels
    return Array.from(annMap.entries()).map(([labelId, ranges]) => {
      const ann = annotations.find((a) => a.labelId === labelId);
      return {
        labelId,
        labelName: ann?.labelName || labelId,
        color: ann?.labelColor || '#888',
        ranges,
        annotatedRanges: rangeMap.get(labelId) || [],
      };
    });
  }, [annotations, allLabels, currentUserId, laneOf]);

  // Filter visible labels
  const visibleLabels = useMemo(() => {
    if (!visibleLabelIds) return labelFrameData;
    return labelFrameData.filter((l) => visibleLabelIds.has(l.labelId));
  }, [labelFrameData, visibleLabelIds]);

  const canvasHeight = Math.max(ROW_HEIGHT, ROW_HEIGHT * Math.max(1, visibleLabels.length));

  // Draw timeline canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const w = containerWidth;
    const h = canvasHeight;

    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    ctx.scale(dpr, dpr);

    const timelineWidth = w - LABEL_WIDTH;
    // Insets inside a row and the text size follow the row height, so the
    // timeline keeps its proportions when it grows on a wide screen.
    const inset = (n: number) => n * uiScale;
    const font = (size: number, weight = 400) =>
      `${weight} ${(size * uiScale).toFixed(2)}px system-ui, sans-serif`;

    // Map an absolute frame number to an x within the windowed track. Shared
    // with xToFrame below so a painted mark and a click on it cannot disagree.
    const frameToX = (f: number) =>
      frameToXOf(joined ? joined.cellOf(f) : f, {
        labelWidth: LABEL_WIDTH,
        trackWidth: timelineWidth,
        winStart: joined ? 0 : winStart,
        winFrames,
      });

    // Keyframes of a sampled sample: thin full-height indigo ticks drawn on top, so
    // the annotator sees exactly which frames are in the set (A and D jump between
    // them). Ticks closer than 2 px are skipped, so a dense set looks like a clean
    // band rather than a smear.
    const drawKeyframeMarks = () => {
      // On a sample with a reduced frame rate every frame shown is a keyframe, so
      // there is nothing to mark.
      if (!keyframes || keyframes.length === 0 || keptOnly) return;
      ctx.fillStyle = 'rgba(99, 102, 241, 0.55)';
      let lastX = -Infinity;
      for (const f of keyframes) {
        if (f < winStart || f > winEnd) continue;
        const x = frameToX(f);
        if (x - lastX < 2) continue;
        lastX = x;
        ctx.fillRect(x, 0, 1, h);
      }
    };

    // Open issues: a full-height amber tick wherever a reviewer pinned one. The
    // issue itself lives in a sidebar tab; without a mark here an annotator has
    // no way to know a comment on frame 900 exists while sitting on frame 3.
    const drawIssueMarks = () => {
      if (openIssueFrames.length === 0) return;
      ctx.fillStyle = 'rgba(245, 158, 11, 0.85)';
      for (const f of openIssueFrames) {
        if (f < winStart || f > winEnd) continue;
        ctx.fillRect(frameToX(f) - 1, 0, 2, h);
      }
    };
    // A dark line where one clip ends and the next begins. At most one line is
    // drawn every 3 px, otherwise a sample of thousands of clips would show as a
    // solid black bar.
    const drawClipEdges = () => {
      if (!clips) return;
      ctx.fillStyle = colors.clipEdge;
      let lastX = -Infinity;
      for (const [first] of clips.slice(1)) {
        const x = frameToX(first);
        if (x - lastX < 3) continue;
        lastX = x;
        ctx.fillRect(x, 0, 1, h);
      }
    };
    // The ranges being set up (full height, on top of the rows): a
    // propagation's in blue, the delete tool's in red, and Track's in blue when
    // neither of the others is shown. The From line of the one whose end a
    // press sets (endRange), at the playhead, is thicker and has a grip at the
    // top: it can be dragged.
    const drawRanges = () => {
      const band = (range: [number, number], fill: string, stroke: string) => {
        const lo = Math.min(range[0], range[1]);
        const hi = Math.max(range[0], range[1]);
        const x0 = cellX(lo);
        const x1 = cellX(hi, true);
        if (x1 <= x0) return;
        ctx.fillStyle = fill;
        ctx.fillRect(x0, 0, x1 - x0, h);
        ctx.strokeStyle = stroke;
        const line = (x: number, width: number) => {
          ctx.lineWidth = width;
          // A line at the right end is drawn just inside, so that it shows in
          // full.
          const lx = Math.min(x, w - width / 2);
          ctx.beginPath();
          ctx.moveTo(lx, 0);
          ctx.lineTo(lx, h);
          ctx.stroke();
        };
        line(x0, 1.5);
        line(x1, 1.5);
        if (endRange?.range === range) {
          const from = cellX(currentFrame);
          line(from, 2.5);
          const gw = Math.round(7 * uiScale);
          const gh = Math.min(h - 2, Math.round(14 * uiScale));
          ctx.fillStyle = stroke;
          ctx.fillRect(Math.max(LABEL_WIDTH, Math.min(w - gw, from - gw / 2)), 1, gw, gh);
        }
      };
      if (propagationPreviewRange) {
        band(propagationPreviewRange, 'rgba(37, 99, 235, 0.14)', 'rgba(37, 99, 235, 0.85)');
      }
      if (deleteRangePreview) {
        band(deleteRangePreview, 'rgba(220, 38, 38, 0.16)', 'rgba(220, 38, 38, 0.85)');
      }
      if (trackRangePreview && endRange?.range === trackRangePreview) {
        band(trackRangePreview, 'rgba(37, 99, 235, 0.14)', 'rgba(37, 99, 235, 0.85)');
      }
    };

    ctx.clearRect(0, 0, w, h);

    // No labels: show a plain clickable track.
    if (visibleLabels.length === 0) {
      ctx.fillStyle = colors.row;
      ctx.fillRect(0, 0, w, ROW_HEIGHT);

      // This is a hint rather than a label name, so it is a little lighter.
      ctx.fillStyle = colors.hint;
      ctx.font = font(10);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText('Click to go →', LABEL_WIDTH - inset(5), ROW_HEIGHT / 2);

      ctx.fillStyle = colors.track;
      ctx.fillRect(LABEL_WIDTH, inset(2), timelineWidth, ROW_HEIGHT - inset(4));
      if (emptyText) {
        ctx.fillStyle = colors.hint;
        ctx.textAlign = 'center';
        ctx.fillText(emptyText, LABEL_WIDTH + timelineWidth / 2, ROW_HEIGHT / 2);
      }

      drawClipEdges();
      drawKeyframeMarks();
      drawIssueMarks();

      // Current frame indicator (red line)
      const cx = frameToX(currentFrame);
      ctx.strokeStyle = '#d4380d';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx, 1);
      ctx.lineTo(cx, ROW_HEIGHT - 1);
      ctx.stroke();
      drawRanges();
      return;
    }

    // Draw each label row
    visibleLabels.forEach((label, index) => {
      const y = index * ROW_HEIGHT;

      // Alternating row background
      ctx.fillStyle = index % 2 === 0 ? colors.row : colors.rowAlt;
      ctx.fillRect(0, y, w, ROW_HEIGHT);

      // Label name on left
      ctx.fillStyle = colors.name;
      ctx.font = font(11, 500);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const displayName =
        label.labelName.length > NAME_CHARS
          ? label.labelName.substring(0, NAME_CHARS) + '…'
          : label.labelName;
      ctx.fillText(displayName, LABEL_WIDTH - inset(5), y + ROW_HEIGHT / 2);

      // Track background
      ctx.fillStyle = colors.track;
      ctx.fillRect(LABEL_WIDTH, y + inset(2), timelineWidth, ROW_HEIGHT - inset(4));

      // Frame markers (colored bars for annotated ranges), clipped to the window.
      // Each contributor keeps to its own lane within the row, so overlapping
      // work stacks instead of hiding underneath.
      const bandTop = y + inset(3);
      const bandHeight = ROW_HEIGHT - inset(6);
      const laneHeight = bandHeight / laneCount;
      // Tracked frames still to review: a pale band under the shapes.
      for (const [first, last] of trackedBands.get(label.labelId) ?? []) {
        const s = Math.max(first, winStart);
        const e = Math.min(last, winEnd);
        if (e < s) continue;
        ctx.fillStyle = withAlpha(label.color, '30');
        ctx.fillRect(
          frameToX(s),
          bandTop,
          Math.max(1.5, frameToX(e + 1) - frameToX(s)),
          bandHeight,
        );
      }
      for (const ar of label.annotatedRanges) {
        const s = Math.max(ar.start, winStart);
        const e = Math.min(ar.end, winEnd);
        if (e < s) continue; // outside the window
        const x = frameToX(s);
        const w2 = Math.max(1.5, frameToX(e + 1) - x);
        const ly = bandTop + ar.lane * laneHeight;
        if (ar.isOtherUser) {
          // Other user's annotations: lighter fill + dashed border
          ctx.fillStyle = withAlpha(label.color, '44'); // 27% opacity
          ctx.fillRect(x, ly, w2, laneHeight);
          ctx.strokeStyle = label.color;
          ctx.lineWidth = 1.5;
          // A dashed outline needs room to look dashed. In thin lanes it is left
          // out, and the lighter fill alone sets other users' work apart from the
          // user's own solid fill.
          if (laneHeight >= 6) {
            ctx.setLineDash([4, 3]);
            ctx.strokeRect(x, ly, w2, laneHeight);
            ctx.setLineDash([]);
          }
        } else {
          // Own annotations: solid fill
          ctx.fillStyle = label.color;
          ctx.fillRect(x, ly, w2, laneHeight);
        }
      }

      // Current frame indicator (red line)
      const cx = frameToX(currentFrame);
      ctx.strokeStyle = '#d4380d';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx, y + 1);
      ctx.lineTo(cx, y + ROW_HEIGHT - 1);
      ctx.stroke();

      // Separator line
      ctx.strokeStyle = colors.separator;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(LABEL_WIDTH, y + ROW_HEIGHT - 0.5);
      ctx.lineTo(w, y + ROW_HEIGHT - 0.5);
      ctx.stroke();
    });

    drawClipEdges();
    drawKeyframeMarks();
    drawIssueMarks();

    drawRanges();

    // "To review" band: propagated frames after the review frontier. It is hatched
    // so that it stands apart from the label colours, and it shrinks as the user
    // steps forward.
    if (propagationReview && propagationReview.end > propagationReview.frontier) {
      const x0 = cellX(propagationReview.frontier, true);
      const x1 = cellX(propagationReview.end, true);
      if (x1 > x0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0, 0, x1 - x0, h);
        ctx.clip();
        ctx.strokeStyle = colors.hatch;
        ctx.lineWidth = 1;
        for (let xx = x0 - h; xx < x1 + h; xx += 6) {
          ctx.beginPath();
          ctx.moveTo(xx, h);
          ctx.lineTo(xx + h, 0);
          ctx.stroke();
        }
        ctx.restore();
        ctx.strokeStyle = colors.reviewEdge;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x1, 0);
        ctx.lineTo(x1, h);
        ctx.stroke();
      }
    }
  }, [
    emptyText,
    containerWidth,
    uiScale,
    LABEL_WIDTH,
    ROW_HEIGHT,
    currentFrame,
    visibleLabels,
    canvasHeight,
    laneCount,
    winStart,
    winEnd,
    winFrames,
    joined,
    clips,
    keyframes,
    keptOnly,
    openIssueFrames,
    propagationPreviewRange,
    propagationReview,
    deleteRangePreview,
    trackRangePreview,
    endRange,
    cellX,
    trackedBands,
    colors,
  ]);

  const xToFrame = useCallback(
    (clientX: number, rect: DOMRect) => {
      // The exact inverse of the paint mapping, so a click anywhere inside a
      // frame's painted cell selects that frame. Any other rounding would select
      // the neighbouring frame for some clicks, for example on the issue ticks.
      const cell = xToFrameOf(clientX - rect.left, {
        labelWidth: LABEL_WIDTH,
        trackWidth: containerWidth - LABEL_WIDTH,
        winStart: joined ? 0 : winStart,
        winFrames,
      });
      return cell !== null && joined ? joined.frameOf(cell) : cell;
    },
    [winStart, winFrames, joined, containerWidth, LABEL_WIDTH],
  );

  // Without a range being set up, a press goes to the frame under it, and
  // moving while pressed goes through the frames. While a range is being set
  // up (a propagation, a delete range or a Track run), its From is the frame
  // on screen: a press sets the range's end (To), and moving while pressed
  // moves it, except a press on or next to the From line (the playhead),
  // which drags that line and so goes through the frames.
  const go = useCallback((frame: number) => {
    // A click while the video plays pauses it on the clicked frame.
    usePlaybackStore.getState().pauseForJump();
    usePlaybackStore.getState().goToFrame(frame);
  }, []);
  const nearFrom = useCallback(
    (clientX: number, rect: DOMRect) =>
      endRange != null &&
      Math.abs(clientX - rect.left - cellX(currentFrame)) <= FROM_GRAB * uiScale,
    [endRange, cellX, currentFrame, uiScale],
  );
  // How far the pointer was from the From line when it grabbed it, so that the
  // line moves with the pointer without first jumping to it.
  const grabOffset = useRef(0);
  // The frame under x, or the first frame when x is in the label column.
  const frameAt = useCallback(
    (x: number, rect: DOMRect) => xToFrame(rect.left + Math.max(LABEL_WIDTH, x), rect),
    [xToFrame, LABEL_WIDTH],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - rect.left;
      if (endRange && nearFrom(e.clientX, rect)) {
        grabOffset.current = cellX(currentFrame) - x;
        setDragging('from');
      } else if (endRange) {
        // A press in the label column does nothing.
        const frame = xToFrame(e.clientX, rect);
        if (frame === null) return;
        endRange.setEnd(frame);
        setDragging('end');
      } else {
        const frame = xToFrame(e.clientX, rect);
        if (frame === null) return;
        go(frame);
        setDragging('scrub');
      }
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [endRange, nearFrom, cellX, currentFrame, xToFrame, go],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - rect.left;
      if (dragging === 'from') {
        // The line is the left edge of the frame on screen: the frame whose
        // left edge is nearest to where the line is dragged.
        const half = (containerWidth - LABEL_WIDTH) / winFrames / 2;
        const frame = frameAt(x + grabOffset.current + half, rect);
        if (frame !== null && frame !== currentFrame) go(frame);
      } else if (dragging === 'end') {
        const frame = frameAt(x, rect);
        if (frame !== null && endRange && frame !== endRange.range[1]) endRange.setEnd(frame);
      } else if (dragging === 'scrub') {
        const frame = xToFrame(e.clientX, rect);
        if (frame !== null) go(frame);
      } else {
        setOverFrom(nearFrom(e.clientX, rect));
      }
    },
    [
      dragging,
      containerWidth,
      LABEL_WIDTH,
      winFrames,
      frameAt,
      currentFrame,
      go,
      endRange,
      xToFrame,
      nearFrom,
    ],
  );

  const handlePointerUp = useCallback(() => setDragging(null), []);
  const grabbing = dragging === 'from' || (dragging === null && overFrom && endRange != null);
  // Hover text while a range is being set up.
  const hint = !endRange ? undefined : grabbing ? 'Drag to move From' : 'Click to set To';

  // One row per label, in a box that stops growing after a few rows and scrolls
  // instead. Otherwise a project with many labels (30, say) would push the video
  // above it down to a thin strip on a laptop screen.
  return (
    <div
      className="bg-white rounded border border-[#e5e7eb] overflow-y-auto overscroll-contain dark:bg-gray-900 dark:border-slate-700"
      style={{ maxHeight: TIMELINE_MAX_HEIGHT }}
    >
      <div
        ref={containerRef}
        data-testid="frame-timeline"
        className={`relative overflow-hidden ${grabbing ? 'cursor-ew-resize' : 'cursor-pointer'}`}
        style={{ height: canvasHeight }}
        title={hint}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={() => {
          setDragging(null);
          setOverFrom(false);
        }}
      >
        <canvas ref={canvasRef} className="w-full h-full" />
        {/* Tooltips with the full name of each label cut short on the canvas
            (for example "Instrument c…"). */}
        {visibleLabels.map((label, index) =>
          label.labelName.length > NAME_CHARS ? (
            <div
              key={label.labelId}
              title={label.labelName}
              className="absolute left-0"
              style={{ top: index * ROW_HEIGHT, width: LABEL_WIDTH, height: ROW_HEIGHT }}
            />
          ) : null,
        )}
      </div>
    </div>
  );
}
