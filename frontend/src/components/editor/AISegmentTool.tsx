import { useState, useEffect, useCallback, useLayoutEffect, useRef } from 'react';
import type { Point } from '@/lib/geometry';
import { Line, Circle } from 'react-konva';
import {
  usePlaybackStore,
  useAnnotationStore,
  useViewportStore,
  useEditorUIStore,
  type EditorAnnotation,
} from '../../stores/editor';
import {
  segmentWithPoints,
  releaseSession,
  ensureAIReady,
  AIServiceError,
  AIModelUnavailable,
  isMissingFinetuneModel,
  preloadBaseModel,
} from '../../api/ai';
import type { PointPrompt, SegmentResponse } from '../../types/ai';
import { useToastStore } from '../../stores/toastStore';
import { editorTakesKey } from '../../hooks/editor/keyGuard';
import { forgetMissingPairing } from '../../hooks/useFinetuneSync';
import { framePictureShown } from '../../lib/videoSeek';
import { withAlpha } from '../../lib/labelColor';
import { frameName, frameNaming } from '../../lib/frameNaming';
import { registerAIPromptHandler, type PromptIntent } from '../../lib/aiPromptBridge';
import { newId } from '@/lib/newId';

/** When the "still loading" notice was last shown. It is shown at most once
 *  every three seconds, so a burst of clicks does not stack one toast per click. */
let loadingNoticeAt = 0;

/** A press that moves further than this (in screen pixels) before the release
 *  is a drag, not a click. */
const CLICK_SLOP_PX = 5;

interface AISegmentToolProps {
  invScale: number;
  getNextGroupAndInstance: (labelId: string) => { groupId: number; instanceId: number };
}

interface ComputeInfo {
  device: string;
  computeTimeMs: number;
  score: number;
  cached: boolean;
  points: number;
}

/**
 * AI Segment Tool.
 * Uses debounced explicit calls + per-frame image caching.
 * All coordinates stay in video pixel space (no scaling).
 */
export default function AISegmentTool({ invScale, getNextGroupAndInstance }: AISegmentToolProps) {
  const [points, setPoints] = useState<PointPrompt[]>([]);
  // All disconnected components from the latest SAM2 response
  const [previewPolygons, setPreviewPolygons] = useState<number[][][]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isWarming, setIsWarming] = useState(false);
  const [computeInfo, setComputeInfo] = useState<ComputeInfo | null>(null);

  // Refs for debounce + frame caching
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastImageRef = useRef<string | null>(null);
  const lastFrameRef = useRef<number | null>(null);

  const videoElement = usePlaybackStore((s) => s.videoElement);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const activeTool = useEditorUIStore((s) => s.activeTool);
  const activeLabelId = useEditorUIStore((s) => s.activeLabelId);
  const activeLabelName = useEditorUIStore((s) => s.activeLabelName);
  const activeLabelColor = useEditorUIStore((s) => s.activeLabelColor);
  // Use the fine-tuned model paired with the active label, if there is one;
  // otherwise use the base SAM2 model.
  const activeFinetuneModelId = useEditorUIStore((s) =>
    s.activeLabelId ? (s.finetuneModelByLabel[s.activeLabelId]?.id ?? null) : null,
  );
  // A label on plain SAM2 may have a size of its own; others use the workspace's.
  const activeBaseSize = useEditorUIStore((s) =>
    s.activeLabelId ? (s.baseSizeByLabel[s.activeLabelId] ?? null) : null,
  );
  const toast = useToastStore((s) => s.add);
  const datasetId = usePlaybackStore((s) => s.datasetId);
  const fps = usePlaybackStore((s) => s.fps);

  const videoSize = useViewportStore((s) => s.videoSize);

  // Only the reply to the latest request may be shown, and only while the
  // context it was made in is still on screen. Every request and every change
  // of context below increments this counter, so a reply that arrives after
  // the frame changed, or an older reply that arrives after a newer one, is
  // ignored. Otherwise W could confirm a mask computed for another frame, or
  // show the outline of points that have since been removed.
  const latestRequestRef = useRef(0);
  // Whether a mask is on its way (sent, or about to be sent after the
  // debounce), and whether W was pressed while waiting. If W is pressed during
  // "Segmenting…", the mask is added when it arrives, as if W had been pressed
  // after it.
  const maskPendingRef = useRef(false);
  const confirmOnReplyRef = useRef(false);
  // The reply calls the confirm function of the latest render (set below),
  // not the one of the render that sent the request.
  const confirmRef = useRef<(polygons: number[][][]) => void>(() => {});
  // Where the mouse button went down (while it is down), and the point that
  // press asked for. The point is added at the release only if the mouse
  // stayed in place: AI Segment takes clicks, and a drag adds no point.
  const pressRef = useRef<{ x: number; y: number } | null>(null);
  const pressedPointRef = useRef<{ x: number; y: number; intent: PromptIntent } | null>(null);
  const addPointRef = useRef<(x: number, y: number, intent: PromptIntent) => void>(() => {});

  // Clear state when the tool, frame, label (which decides the model), the label's
  // model or size (chosen elsewhere while this editor is open) or video changes.
  // Opening another sample always changes the tool too, because the editor
  // switches back to Select when it opens a sample. Outside AI Segment there is
  // nothing to clear, so the frame is not followed there: this tool is then not
  // drawn twice on every frame of playback.
  const context = {
    activeTool,
    frame: activeTool === 'ai_tools' ? currentFrame : null,
    activeLabelId,
    model: activeFinetuneModelId ?? null,
    size: activeBaseSize ?? null,
    datasetId,
  };
  const [contextSeen, setContextSeen] = useState(context);
  if (
    contextSeen.activeTool !== context.activeTool ||
    contextSeen.frame !== context.frame ||
    contextSeen.activeLabelId !== context.activeLabelId ||
    contextSeen.model !== context.model ||
    contextSeen.size !== context.size ||
    contextSeen.datasetId !== context.datasetId
  ) {
    setContextSeen(context);
    setPoints([]);
    setPreviewPolygons([]);
    setComputeInfo(null);
    setIsLoading(false);
  }
  // A layout effect, so a reply or a debounced request of the old context cannot
  // run between this render and the reset.
  useLayoutEffect(() => {
    latestRequestRef.current += 1;
    maskPendingRef.current = false;
    confirmOnReplyRef.current = false;
    pressedPointRef.current = null;
    lastImageRef.current = null;
    lastFrameRef.current = null;
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
  }, [activeTool, currentFrame, activeLabelId, activeFinetuneModelId, activeBaseSize, datasetId]);

  // Clean up debounce timer on unmount
  useEffect(
    () => () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    },
    [],
  );

  // The media time of the last picture the video painted on screen. On a seek
  // the frame counter changes at once, but the picture changes only once the
  // video has loaded and painted the new frame, and the editor's "Loading
  // frame" indicator appears only 300 ms after the seek. A click in that gap
  // is aimed at the old picture, and the frame captured 50 ms later could be
  // either one. This is tracked for as long as there is a video, so the
  // picture on screen when the tool opens is known as well.
  const presentedTimeRef = useRef<number | null>(null);
  // When that picture was reported, and when the last seek ended
  // (performance.now()), to tell an old report from a current one.
  const presentedAtRef = useRef(0);
  const seekedAtRef = useRef(0);
  useEffect(() => {
    const video = videoElement;
    presentedTimeRef.current = null;
    // requestVideoFrameCallback is not available in every browser; without it,
    // only the element's own state is known.
    if (!video || typeof video.requestVideoFrameCallback !== 'function') return;
    let live = true;
    let handle = 0;
    const onPicture: VideoFrameRequestCallback = (_now, metadata) => {
      presentedTimeRef.current = metadata.mediaTime;
      presentedAtRef.current = performance.now();
      if (live) handle = video.requestVideoFrameCallback(onPicture);
    };
    const onSeeked = () => {
      seekedAtRef.current = performance.now();
    };
    handle = video.requestVideoFrameCallback(onPicture);
    video.addEventListener('seeked', onSeeked);
    return () => {
      live = false;
      video.cancelVideoFrameCallback(handle);
      video.removeEventListener('seeked', onSeeked);
      presentedTimeRef.current = null;
    };
  }, [videoElement]);

  /** Whether the picture on screen shows the current frame. If it does not,
   *  shows a "Loading frame" toast (at most once every three seconds). */
  const pictureReady = useCallback(
    (video: HTMLVideoElement): boolean => {
      // A browser normally reports the new picture within a frame of the seek.
      // If the last report is still older than a seek that ended more than a
      // second ago, the browser does not report pictures after a seek while
      // paused. The report is then ignored, rather than refusing every click
      // from then on.
      const stale =
        presentedAtRef.current < seekedAtRef.current &&
        performance.now() - seekedAtRef.current > 1000;
      const presented = stale ? null : presentedTimeRef.current;
      if (framePictureShown(video, currentFrame, fps, presented)) return true;
      const now = Date.now();
      if (now - loadingNoticeAt > 3000) {
        loadingNoticeAt = now;
        toast('warning', `Loading ${frameName(currentFrame)}… AI Segment works once it shows.`);
      }
      return false;
    },
    [currentFrame, fps, toast],
  );

  // The AI service keeps a predictor for each AI Segment session, out of a
  // few dozen shared by all users, until the session is released or its
  // ten-minute lease runs out. The session is released on every way out of
  // the tool (W, Escape, another tool, another video, leaving the editor), so
  // idle sessions do not use up the shared pool and block AI Segment for
  // everyone. Closing the tab is handled in api/ai.
  useEffect(() => {
    if (activeTool !== 'ai_tools') return;
    return () => {
      void releaseSession();
    };
  }, [activeTool, datasetId]);

  // Warm the AI service when the tool is activated, so a cold / scale-to-zero GPU
  // starts coming up before the first click instead of failing it.
  // Leaving the tool aborts the warm-up. A warm-up started by a click (below)
  // uses the same abort signal.
  const warmAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    if (activeTool !== 'ai_tools') return;
    const controller = new AbortController();
    warmAbortRef.current = controller;
    ensureAIReady((s) => {
      if (!controller.signal.aborted) setIsWarming(s === 'warming');
    }, controller.signal).catch((err) => {
      // Clear the warming state so the status bar stops showing "Starting
      // AI…"; otherwise it would hide the results of later segmentations. A
      // service that is still starting is reported on the first click, and a
      // model that cannot load is reported now.
      if (controller.signal.aborted) return;
      setIsWarming(false);
      if (err instanceof AIModelUnavailable) toast('error', err.message);
    });
    return () => {
      controller.abort();
      setIsWarming(false);
    };
  }, [activeTool, toast]);

  // A label with a size of plain SAM2 other than the workspace's: load that size too.
  useEffect(() => {
    if (activeTool === 'ai_tools' && activeBaseSize && !activeFinetuneModelId) {
      preloadBaseModel(activeBaseSize);
    }
  }, [activeTool, activeBaseSize, activeFinetuneModelId]);

  // Invalidate cached frame when videoSize changes (HLS quality switch)
  useEffect(() => {
    lastImageRef.current = null;
    lastFrameRef.current = null;
  }, [videoSize.width, videoSize.height]);

  // ── Core segmentation function ──
  const runSegmentation = useCallback(
    (currentPoints: PointPrompt[], previousPoints: PointPrompt[]) => {
      const video = videoElement;
      if (!video || currentPoints.length === 0) return;

      // Clear any pending debounced call
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
      }
      const request = ++latestRequestRef.current;
      const stale = () => request !== latestRequestRef.current;
      maskPendingRef.current = true;

      // Sent after 50 ms, so that quick clicks make one request.
      const segmentNow = async () => {
        setIsLoading(true);

        try {
          let imageBase64: string;

          // Reuse cached image if same frame
          if (lastFrameRef.current === currentFrame && lastImageRef.current) {
            imageBase64 = lastImageRef.current;
          } else {
            // Check again when the picture is captured: if the video moved
            // since the click, this frame's points would be sent with another
            // picture. The click is then undone rather than kept for later,
            // because the picture it was aimed at may be gone.
            if (!pictureReady(video)) {
              confirmOnReplyRef.current = false;
              setPoints(previousPoints);
              if (previousPoints.length === 0) {
                setPreviewPolygons([]);
                setComputeInfo(null);
              }
              return;
            }
            // Capture at videoSize dimensions so the image matches the coordinate
            // space used by getPointerPosition(). HLS adaptive streaming may change
            // video.videoWidth/Height after loadedmetadata, causing a mismatch.
            const vs = useViewportStore.getState().videoSize;
            const canvas = document.createElement('canvas');
            canvas.width = vs.width;
            canvas.height = vs.height;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('Could not get canvas context');
            ctx.drawImage(video, 0, 0, vs.width, vs.height);
            // toDataURL always yields "data:image/jpeg;base64,<payload>".
            imageBase64 = canvas.toDataURL('image/jpeg', 0.9).split(',')[1] ?? '';

            // Cache
            lastImageRef.current = imageBase64;
            lastFrameRef.current = currentFrame;
          }

          const resp: SegmentResponse = await segmentWithPoints(
            imageBase64,
            currentPoints,
            true,
            activeFinetuneModelId,
            activeFinetuneModelId ? null : activeBaseSize,
          );
          // The frame, label, tool or points changed since the request was
          // sent: this reply no longer applies.
          if (stale()) return;

          // Use all polygons (disconnected components); fall back to single polygon
          const allPolys: number[][][] =
            resp.polygons && resp.polygons.length > 0
              ? resp.polygons.filter((p) => p.length >= 3)
              : resp.polygon && resp.polygon.length >= 3
                ? [resp.polygon]
                : [];
          setPreviewPolygons(allPolys);

          if (confirmOnReplyRef.current) {
            confirmOnReplyRef.current = false;
            confirmRef.current(allPolys);
            return;
          }

          setComputeInfo({
            device: resp.device || 'unknown',
            computeTimeMs: resp.compute_time_ms || 0,
            score: resp.score ?? 0,
            cached: resp.cached ?? false,
            points: currentPoints.length,
          });
        } catch (err) {
          // Ignore the failure of a request that is no longer current: it says
          // nothing about what is on screen now.
          if (stale()) return;
          // A W pressed while waiting adds nothing: the tool stays open, the
          // toast below explains the failure, and the next click tries again.
          confirmOnReplyRef.current = false;
          if (err instanceof AIServiceError && err.busy) {
            // The service is running and the model is loaded, but every
            // session slot is in use: the user has to wait for another
            // session to end, not for a start-up.
            toast(
              'warning',
              'The AI is busy right now (all its slots are in use). Try again in a minute.',
            );
          } else if (err instanceof AIServiceError && err.warming) {
            // SAM2 is cold or scaling up. This is not a hard error: tell the
            // user it is starting, and warm it up so the next click works.
            toast('warning', 'AI service is starting up. Give it a moment and click again.');
            const signal = warmAbortRef.current?.signal;
            ensureAIReady((s) => {
              if (!signal?.aborted) setIsWarming(s === 'warming');
            }, signal).catch((e) => {
              if (signal?.aborted) return;
              setIsWarming(false);
              if (e instanceof AIModelUnavailable) toast('error', e.message);
            });
          } else if (activeFinetuneModelId && isMissingFinetuneModel(err)) {
            // The model paired with this label was deleted (for example on the
            // Models page) while this editor is open. Drop the pairing here
            // and re-read the pairings from the server, so the next click uses
            // what the label has now (the model for all labels, or base SAM2)
            // instead of failing again.
            const labelId = useEditorUIStore.getState().activeLabelId;
            if (labelId) forgetMissingPairing(labelId);
            toast(
              'warning',
              'The fine-tuned model paired with this label no longer exists. Nothing was segmented.',
            );
          } else {
            // The service's message starts with "Segmentation failed:". Strip
            // it so the toast does not read "AI segmentation failed:
            // Segmentation failed: ...".
            const said = (err instanceof Error ? err.message : String(err)).replace(
              /^Segmentation failed:\s*/,
              '',
            );
            toast('error', `AI segmentation failed: ${said}`);
          }
          setPreviewPolygons([]);
        } finally {
          // A newer request still on its way keeps the preview marked busy.
          if (!stale()) {
            setIsLoading(false);
            maskPendingRef.current = false;
          }
        }
      };
      debounceRef.current = setTimeout(() => void segmentNow(), 50);
    },
    [videoElement, currentFrame, toast, activeFinetuneModelId, activeBaseSize, pictureReady],
  );

  /** Cancels any pending request. Used when every point has been removed. */
  const dropPending = useCallback(() => {
    latestRequestRef.current += 1;
    maskPendingRef.current = false;
    confirmOnReplyRef.current = false;
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    setIsLoading(false);
  }, []);

  /** Adds the mask's parts as one object and goes back to Select. */
  const confirm = useCallback(
    (polygons: number[][][]) => {
      if (polygons.length > 0) {
        // Disconnected components (e.g. an object split by an occluder) belong
        // to the same instance, so all parts get one group and instance ID.
        const { groupId, instanceId } = getNextGroupAndInstance(activeLabelId || '');
        // All parts are added in one undo step, so one Ctrl+Z removes the
        // whole object.
        const store = useAnnotationStore.getState();
        store.pushUndo();
        for (const poly of polygons) {
          const pts = poly.filter((pt): pt is Point => pt.length === 2);
          if (pts.length < 3) continue;
          const ann: EditorAnnotation = {
            id: newId(),
            labelId: activeLabelId || '',
            labelName: activeLabelName,
            labelColor: activeLabelColor,
            frameNumber: currentFrame,
            type: 'polygon',
            geometry: pts,
            groupId,
            instanceId,
            source: 'sam2',
            visible: true,
          };
          store.addAnnotationSilent(ann);
        }
        setPoints([]);
        setPreviewPolygons([]);
        setComputeInfo(null);
      }
      // W always goes to select (toggle behavior), which releases the
      // session (the effect above).
      useEditorUIStore.getState().setActiveTool('select');
    },
    [activeLabelId, activeLabelName, activeLabelColor, currentFrame, getNextGroupAndInstance],
  );
  useLayoutEffect(() => {
    confirmRef.current = confirm;
  });

  // ── Keyboard: W=confirm+select, Escape=cancel, Backspace=undo last point ──
  useEffect(() => {
    if (activeTool !== 'ai_tools') return;

    const handler = (e: KeyboardEvent) => {
      if (!editorTakesKey(e)) return;
      if (e.key === 'w' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        if (maskPendingRef.current) {
          // Still segmenting: the mask is added as soon as it comes.
          if (!confirmOnReplyRef.current) {
            confirmOnReplyRef.current = true;
            toast('info', 'Adding the mask as soon as it is ready.');
          }
          return;
        }
        confirm(previewPolygons);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPoints([]);
        setPreviewPolygons([]);
        setComputeInfo(null);
        useEditorUIStore.getState().setActiveTool('select');
      } else if (e.key === 'Backspace' && points.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        const newPoints = points.slice(0, -1);
        setPoints(newPoints);
        if (newPoints.length > 0) {
          runSegmentation(newPoints, points);
        } else {
          dropPending();
          setPreviewPolygons([]);
          setComputeInfo(null);
        }
      }
    };

    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [activeTool, previewPolygons, points, confirm, toast, runSegmentation, dropPending]);

  // ── addPoint: called from AnnotationCanvas on click ──
  // `intent` is the click polarity: 1 = left-click, 0 = right-click.
  // Right-clicking on an existing positive point removes it; left-clicking on an
  // existing negative point removes it. Otherwise a new point of that polarity
  // is added.
  const addPoint = useCallback(
    (x: number, y: number, intent: PromptIntent) => {
      if (!videoElement) {
        toast('error', `${frameNaming().Thing} not loaded`);
        return;
      }
      // The click was aimed at a picture that does not show the current frame
      // yet. Refuse it rather than keep it for later, because by the time the
      // frame shows, the object may be elsewhere.
      if (!pictureReady(videoElement)) return;

      // Hit-test existing markers (video-pixel radius matching the rendered dot)
      const hitR = 7 * invScale;
      let removeIdx = -1;
      for (let i = points.length - 1; i >= 0; i--) {
        const p = points[i]!; // loop-bounded
        const dx = p.x - x;
        const dy = p.y - y;
        if (dx * dx + dy * dy <= hitR * hitR) {
          if ((intent === 0 && p.label === 1) || (intent === 1 && p.label === 0)) {
            removeIdx = i;
            break;
          }
        }
      }

      const newPoints =
        removeIdx >= 0
          ? points.filter((_, i) => i !== removeIdx)
          : [...points, { x, y, label: intent }];
      setPoints(newPoints);

      // Called explicitly, not from a useEffect.
      if (newPoints.length > 0) {
        runSegmentation(newPoints, points);
      } else {
        dropPending();
        setPreviewPolygons([]);
        setComputeInfo(null);
      }
    },
    [videoElement, points, runSegmentation, dropPending, toast, invScale, pictureReady],
  );

  // Register addPoint so AnnotationCanvas can call it. The canvas calls it on
  // mouse down; the point is then kept until the mouse button is released, to
  // tell a click from a drag.
  useEffect(() => {
    addPointRef.current = addPoint;
    const addPrompt = (x: number, y: number, intent: PromptIntent) => {
      if (pressRef.current) pressedPointRef.current = { x, y, intent };
      else addPoint(x, y, intent);
    };
    return registerAIPromptHandler(addPrompt);
  }, [addPoint]);

  // Capture-phase listeners on the window, so they see a press before the
  // canvas does.
  useEffect(() => {
    if (activeTool !== 'ai_tools') return;
    const down = (e: MouseEvent) => {
      pressRef.current = { x: e.clientX, y: e.clientY };
      pressedPointRef.current = null;
    };
    const up = (e: MouseEvent) => {
      const press = pressRef.current;
      const asked = pressedPointRef.current;
      pressRef.current = null;
      pressedPointRef.current = null;
      if (!press || !asked) return;
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > CLICK_SLOP_PX) {
        toast('info', 'AI Segment takes clicks, not drags.');
        return;
      }
      addPointRef.current(asked.x, asked.y, asked.intent);
    };
    // The release never reached the page (the button was released over
    // another window).
    const lost = () => {
      pressRef.current = null;
      pressedPointRef.current = null;
    };
    window.addEventListener('mousedown', down, true);
    window.addEventListener('mouseup', up, true);
    window.addEventListener('blur', lost);
    return () => {
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('mouseup', up, true);
      window.removeEventListener('blur', lost);
      lost();
    };
  }, [activeTool, toast]);

  // Copy this tool's status into the shared store field that the top bar
  // reads, so segmentation status shows in the same place as propagation
  // status. One effect derives it from the state above, rather than a call
  // next to each state setter.
  const setMyAiSegment = useEditorUIStore((s) => s.setMyAiSegment);
  useEffect(() => {
    if (activeTool !== 'ai_tools') {
      setMyAiSegment(null);
      return;
    }
    if (isWarming) setMyAiSegment({ state: 'warming' });
    else if (isLoading) setMyAiSegment({ state: 'computing' });
    else if (computeInfo)
      setMyAiSegment({
        state: 'done',
        device: computeInfo.device,
        ms: computeInfo.computeTimeMs,
        cached: computeInfo.cached,
        score: computeInfo.score,
        points: computeInfo.points,
      });
    else setMyAiSegment(null);
  }, [activeTool, isWarming, isLoading, computeInfo, setMyAiSegment]);

  // Leaving the editor entirely must not leave a stale reading behind.
  useEffect(() => () => setMyAiSegment(null), [setMyAiSegment]);

  const labelColor = activeLabelColor || '#059669';

  if (activeTool !== 'ai_tools') return null;

  return (
    <>
      {/* Preview polygons: every disconnected component */}
      {previewPolygons.map((poly, i) => (
        <Line
          key={`ai-preview-${i}`}
          points={poly.flat()}
          stroke={labelColor}
          strokeWidth={2 * invScale}
          closed
          fill={withAlpha(labelColor, '40')}
          dash={isLoading ? [8 * invScale, 4 * invScale] : undefined}
          opacity={isLoading ? 0.5 : 1}
          listening={false}
        />
      ))}

      {/* Point markers */}
      {points.map((p, i) => (
        <Circle
          key={`prompt-${i}`}
          x={p.x}
          y={p.y}
          radius={5 * invScale}
          fill={p.label === 1 ? '#22c55e' : '#ef4444'}
          stroke="#ffffff"
          strokeWidth={1.5 * invScale}
          listening={false}
        />
      ))}
    </>
  );
}
