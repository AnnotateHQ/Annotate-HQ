import { formatRemaining } from '@/lib/time';
import { AlertTriangle, Monitor, Loader2 } from 'lucide-react';
import { isDetectionActive, type DetectionRun } from '../../api/detection';
import { isRunActive } from '../../api/tracking';
import {
  aiAheadLine,
  otherRuns,
  pausedHover,
  runPercent,
  turnComes,
  yourRunWaits,
} from '@/lib/trackingRun';
import { useSystemStats } from '@/hooks/useSystemStats';
import { useAuthStore } from '../../stores/authStore';
import { useEditorUIStore } from '../../stores/editor';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { frameNaming } from '../../lib/frameNaming';
import { isSegmentActive, segmentPercent, type SegmentRun } from '../../api/segment';

/** ", about 12 minutes left" after a percent, or nothing when not known. */
function leftText(seconds: number | null | undefined): string {
  return seconds != null ? `, ${formatRemaining(seconds)} left` : '';
}

interface Props {
  /** True for superusers, who also see the machine's memory. No one sees
   *  others' work, because a line about others reads as a statement about
   *  one's own: a colleague's propagation finishing would look like one's own
   *  restarting from zero. Every user sees the progress of their own jobs,
   *  and when one waits, why and for how many. */
  detailed?: boolean;
  /** The user's latest Detect run on the open sample (from useDetection). */
  detection?: DetectionRun | null;
  /** The user's latest TotalSegmentator run on the open sample (from
   *  useSegment). Only CT scans have one. */
  segment?: SegmentRun | null;
}

/**
 * Compact AI status bar.
 *
 * For everyone: the device, whether the AI service can accept work right
 * now, and the status of their own AI jobs: running, or paused or waiting,
 * with why and for how many people. When it is busy, the next segmentation
 * waits instead of failing.
 *
 * For a superuser, also the memory (RAM, and VRAM on a GPU).
 *
 * It reads the AI service's stats every few seconds while the tab is visible,
 * with at most one request every 30 seconds for the page (useSystemStats).
 */
export default function SystemStatsBar({
  detailed = false,
  detection: latest,
  segment: latestSegment,
}: Props) {
  const stats = useSystemStats();
  // This user's own propagation, published by useVideoPropagation.
  const mine = useEditorUIStore((s) => s.myPropagation);
  // The user's Propagate has started, but the AI service has not reported on
  // it yet (frames are being captured or the session is starting). The bar
  // shows "starting" for it rather than "AI ready".
  const starting = useEditorUIStore((s) => s.propagationRunning) && !mine;
  const seg = useEditorUIStore((s) => s.myAiSegment);
  // This user's Track run on the open sample, which runs on the server.
  const userId = useAuthStore((s) => s.user?.id);
  const tracking = useTrackingStore((s) =>
    s.runs.find((r) => r.created_by_id === userId && isRunActive(r)),
  );
  // The user's active Detect run, which also runs on the server.
  const detection = latest && isDetectionActive(latest) ? latest : null;
  // The user's active TotalSegmentator run, shown with its percent like the
  // other AI jobs.
  const segment = latestSegment && isSegmentActive(latestSegment) ? latestSegment : null;

  // Render as soon as the user has a job of their own, without waiting for the
  // first stats reading, so that a queued job shows immediately.
  if (!stats && !mine && !starting && !seg && !tracking && !detection && !segment) return null;

  const isGPU = stats?.device === 'cuda';

  // The memory that limits the AI here: VRAM on a GPU machine, system RAM on a
  // CPU one. It is reported as one value because the annotator's question is
  // the same either way: will the next click be accepted?
  const headroom = isGPU ? stats?.vram?.headroom_ok : stats?.ram?.headroom_ok;
  // A Track run or a Propagate is running on the AI service or waiting for it.
  // A Propagate started now would wait behind them, so the bar shows "AI busy"
  // rather than "AI ready".
  const queueBusy = !!stats?.propagation?.active || (stats?.propagation?.queued ?? 0) > 0;
  const ready = headroom && !queueBusy;

  // The bar wraps, so that the user's job lines (long once they include the
  // time left) move to a second line instead of being cut off on a narrow
  // screen.
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono">
      {/* The device is shown only once a stats reading has arrived. Without
          stats, isGPU is false, and showing "CPU" would claim something not
          yet known. The user's own job line can show without it. */}
      {/* Without a GPU, a warning sign comes before "CPU", and a sentence
          after it says what that means. What the GPU does for others is not
          counted here: the user's own lines say when their work waits, why,
          and for how many people. */}
      {stats && (
        <span
          className={`flex min-w-0 items-center gap-1 font-semibold ${isGPU ? 'text-green-400' : 'text-yellow-400'}`}
        >
          {isGPU ? (
            <Monitor size={11} className="shrink-0" />
          ) : (
            <AlertTriangle size={11} className="shrink-0" aria-hidden />
          )}
          <span className="whitespace-nowrap">{isGPU ? 'GPU' : 'CPU'}</span>
        </span>
      )}
      {stats && !isGPU && (
        <span className="whitespace-nowrap font-semibold text-yellow-400">
          No graphics card: the AI tools are slower.
        </span>
      )}

      {/* When the user has a job of their own, this slot shows their Propagate
          if there is one (Track, Detect and TotalSegmentator runs have their
          own lines below) instead of the machine-wide status, because the user
          reads this slot to see where their own work stands. Green while it
          runs, amber while it waits. */}
      {mine || starting || tracking || detection || segment ? (
        starting ? (
          <span
            className="flex min-w-0 items-center gap-1 text-amber-400 font-semibold"
            title="Your propagation is starting."
          >
            <Loader2 size={11} className="shrink-0 animate-spin" />
            Your propagation: starting
          </span>
        ) : !mine ? null : mine.status === 'running' ? (
          <span
            className="flex min-w-0 items-center gap-1 text-green-400 font-semibold"
            title="Your propagation is running now."
          >
            <Loader2 size={11} className="shrink-0 animate-spin" />
            Your propagation {mine.progress}%{leftText(mine.left)}
          </span>
        ) : (
          <span
            className="flex min-w-0 items-center gap-1 text-amber-400 font-semibold"
            title="Your propagation is waiting for its turn. It starts automatically."
          >
            <Loader2 size={11} className="shrink-0 animate-spin" />
            {yourRunWaits(
              'propagation',
              mine.ahead > 0 ? `Waiting: ${mine.ahead} ahead of you` : 'Waiting: starting shortly',
            )}
          </span>
        )
      ) : (
        /* With no job of their own, the user sees whether the AI service would
           take new work, the only machine-wide fact that changes what to
           expect from a click. It is hidden while the user's own AI Segment
           click is starting the AI or being segmented, because "AI ready" next
           to "Starting AI…" or "Segmenting…" would contradict it. */
        headroom !== undefined &&
        !(seg && seg.state !== 'done') && (
          <span
            className={`whitespace-nowrap ${ready ? 'text-green-400' : 'text-amber-400'}`}
            title={
              ready
                ? 'The AI is ready for new work.'
                : headroom
                  ? 'The AI is working on a Track run or a Propagate. A new Propagate waits for it, then starts automatically.'
                  : 'The AI is busy. New work waits, then starts automatically.'
            }
          >
            {ready ? 'AI ready' : 'AI busy'}
          </span>
        )
      )}

      {/* The user's Track run, shown like their Propagate: green while it
          runs, amber while it waits (with its place in the AI service's
          queue). */}
      {tracking &&
        (tracking.status === 'running' && !tracking.waiting_for && !aiAheadLine(tracking) ? (
          <span
            className="flex min-w-0 items-center gap-1 text-green-400 font-semibold"
            title={
              tracking.turns_with
                ? `Taking turns with ${otherRuns(tracking.turns_with)}: runs take turns, a few hundred ${frameNaming().words} each, one person after another. You can close this page.`
                : 'Your tracking is running. You can close this page.'
            }
          >
            <Loader2 size={11} className="shrink-0 animate-spin" />
            Your tracking {runPercent(tracking)}%
            {/* The time left already accounts for the turns. Without an
                estimate, the runs it takes turns with are named instead. */}
            {tracking.seconds_left != null
              ? leftText(tracking.seconds_left)
              : tracking.turns_with
                ? `, taking turns with ${otherRuns(tracking.turns_with)}`
                : ''}
          </span>
        ) : (
          <span
            className="flex min-w-0 items-center gap-1 text-amber-400 font-semibold"
            title={
              pausedHover(tracking.waiting_for) ??
              tracking.waiting_for ??
              'Your tracking is waiting for its turn. It starts automatically.'
            }
          >
            <Loader2 size={11} className="shrink-0 animate-spin" />
            {yourRunWaits(
              'tracking',
              tracking.waiting_for ??
                aiAheadLine(tracking) ??
                (tracking.turns_with
                  ? `Waiting for its turn: ${otherRuns(tracking.turns_with)}${turnComes(tracking)}`
                  : 'Waiting: starting shortly'),
            )}
          </span>
        ))}

      {/* The user's Detect run, shown like their Track run. */}
      {detection &&
        (detection.status === 'running' && !detection.waiting_for ? (
          <span
            className="flex min-w-0 items-center gap-1 text-green-400 font-semibold"
            title="Your detection is running. You can close this page."
          >
            <Loader2 size={11} className="shrink-0 animate-spin" />
            Your detection{' '}
            {Math.round((100 * detection.frames_done) / Math.max(1, detection.frames_total))}%
            {leftText(detection.seconds_left)}
          </span>
        ) : (
          <span
            className="flex min-w-0 items-center gap-1 text-amber-400 font-semibold"
            title={
              pausedHover(detection.waiting_for) ??
              detection.waiting_for ??
              'Your detection is waiting for its turn. It starts automatically.'
            }
          >
            <Loader2 size={11} className="shrink-0 animate-spin" />
            {yourRunWaits('detection', detection.waiting_for ?? 'Waiting: starting shortly')}
          </span>
        ))}

      {/* The user's TotalSegmentator run, shown like their Detect run. */}
      {segment &&
        (segment.status === 'running' && !segment.waiting_for ? (
          <span
            className="flex min-w-0 items-center gap-1 text-green-400 font-semibold"
            title={`${segment.stage ?? 'Your TotalSegmentator run is going'}. You can close this page.`}
          >
            <Loader2 size={11} className="shrink-0 animate-spin" />
            Your TotalSegmentator {segmentPercent(segment)}%{leftText(segment.seconds_left)}
          </span>
        ) : (
          <span
            className="flex min-w-0 items-center gap-1 text-amber-400 font-semibold"
            title={
              segment.waiting_for ??
              'Your TotalSegmentator run is waiting for its turn. It starts automatically.'
            }
          >
            <Loader2 size={11} className="shrink-0 animate-spin" />
            {segment.waiting_for ?? 'Waiting: starting shortly'}
          </span>
        ))}

      {/* The user's AI Segment (click-to-segment) status. It is shown here, not
          over the video, so that all of the user's AI work is reported in one
          place. Once a result is in, the shape on the canvas shows it, and only
          superusers also see its figures (time, score, clicks); the device is
          already named at the start of the bar. */}
      {seg && (seg.state !== 'done' || detailed) && (
        <span
          className={`flex items-center gap-1 whitespace-nowrap ${
            seg.state === 'done' ? 'text-gray-300' : 'text-violet-300 font-semibold'
          }`}
          title={
            seg.state === 'warming'
              ? 'The AI is starting up. Your click runs when it is ready.'
              : seg.state === 'computing'
                ? `Segmenting the ${frameNaming().word} from your clicks.`
                : `How the last segmentation went. "cached" means the ${frameNaming().word} was already loaded, which is why it was quick.`
          }
        >
          {seg.state !== 'done' && <Loader2 size={11} className="shrink-0 animate-spin" />}
          {seg.state === 'warming'
            ? 'Starting AI…'
            : seg.state === 'computing'
              ? 'Segmenting…'
              : `${Math.round(seg.ms ?? 0)} ms${seg.cached ? ' cached' : ''} · ${((seg.score ?? 0) * 100).toFixed(0)}% · ${seg.points} ${seg.points === 1 ? 'point' : 'points'}`}
        </span>
      )}

      {detailed && stats?.ram && (
        <span className="text-blue-300 whitespace-nowrap">
          RAM {stats.ram.used_gb}/{stats.ram.total_gb}GB
          <span className="text-gray-500 ml-0.5">({stats.ram.percent}%)</span>
        </span>
      )}

      {detailed && isGPU && stats?.vram && !stats.vram.error && (
        <span className="text-purple-300 whitespace-nowrap">
          VRAM {stats.vram.used_gb}/{stats.vram.total_gb}GB
          {typeof stats.vram.free_gb === 'number' && (
            <span className="text-gray-400 ml-0.5">· {stats.vram.free_gb}GB free</span>
          )}
        </span>
      )}
    </div>
  );
}
