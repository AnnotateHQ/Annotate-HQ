import { Clock, CalendarDays, Hash, FileVideo, Info } from 'lucide-react';
import Modal from '@/components/ui/Modal';
import { formatClock, formatDurationShort } from '@/lib/time';
import type { Sample, Dataset } from '../../types';
import WorkflowActions from './WorkflowActions';
import { annotatorProgress } from '@/lib/annotatorProgress';
import { useAuthStore } from '@/stores/authStore';
import { STATUS } from '@/lib/status';
import { formatDateTime } from '@/lib/time';
import { formatFps } from '@/lib/streamQuality';
import { framesInClips } from '@/lib/sampleClips';
import { namingFor } from '@/lib/frameNaming';
import { sampleTypeName } from '@/lib/sampleTypes';
import { KIND_ICONS } from '@/lib/workspaceKind';
import { coversWhole, wholeName } from '@/lib/sampleRange';

interface SampleModalProps {
  sample: Sample;
  dataset: Dataset;
  isAnnotator: boolean;
  isReviewer: boolean;
  statusPending: boolean;
  onTransition: (status: 'in_progress' | 'completed' | 'review' | 'approved') => void;
  /** Why Approve is unavailable, if it is (see WorkflowActions). */
  approveBlocked?: string | null;
  /** Whether the user may send an approved sample back to review (see WorkflowActions). */
  mayReopenReview?: boolean;
  onClose: () => void;
}

export default function SampleModal({
  sample,
  dataset,
  isAnnotator,
  isReviewer,
  statusPending,
  onTransition,
  approveBlocked = null,
  mayReopenReview = false,
  onClose,
}: SampleModalProps) {
  const userId = useAuthStore((s) => s.user?.id);
  const formatDate = (dateStr?: string) => (dateStr ? formatDateTime(dateStr) : 'N/A');

  const formatDuration = (frameCount?: number | null, fps?: number | null) =>
    frameCount && fps ? formatClock(frameCount / fps) : 'N/A';
  // A CT scan's sample is described in slices, numbered from 1, with no duration
  // or frame rate.
  const naming = namingFor(dataset.media_kind);
  const KindIcon = KIND_ICONS[naming.thing === 'scan' ? 'ct' : 'video'];
  // Count the sample's own frames, not its video's: a sample of clips covers only
  // the frames in its clips, and one at a reduced rate only the frames it kept.
  const clips = sample.keyframes?.clips ?? null;
  const videoFrames = dataset.frame_count ?? null;
  const sampled =
    sample.sample_type === 'keyframes' || sample.sample_type === 'reduced_fps'
      ? (sample.keyframes?.frames ?? null)
      : null;
  const ownFrames = sampled
    ? sampled.length
    : clips
      ? framesInClips(clips)
      : videoFrames == null
        ? null
        : Math.min(sample.end_frame ?? videoFrames - 1, videoFrames - 1) -
          (sample.start_frame ?? 0) +
          1;
  // The time of video the sample covers: that of its clips, or, for a sample of
  // separate frames (at a reduced rate, say), from its first frame to its last,
  // not its frame count at the video's rate.
  const coveredFrames = clips
    ? framesInClips(clips)
    : sampled && sampled.length > 0
      ? sampled[sampled.length - 1]! - sampled[0]! + 1
      : ownFrames;
  // The rate a sample keeps (one frame a second, say), when it has one.
  const keptFps =
    sample.keyframes?.mode === 'stride' || sample.keyframes?.mode === 'fps'
      ? (sample.keyframes.fps ?? null)
      : null;

  return (
    <Modal
      open
      onClose={onClose}
      title="Sample Details"
      icon={<KindIcon className="w-5 h-5 text-slate-600 dark:text-slate-300" />}
      width="max-w-lg"
      captureEscape
      footer={
        <button
          onClick={onClose}
          className="px-4 py-2 bg-slate-600 dark:bg-slate-500 text-white rounded-lg hover:bg-slate-700 transition-colors font-medium"
        >
          Close
        </button>
      }
    >
      <div className="space-y-4">
        <div className="bg-gray-50 dark:bg-gray-900 rounded-lg p-4">
          <h3 className="text-xl font-semibold text-gray-800 dark:text-gray-100 break-all">
            {sample.name}
          </h3>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Status: <span className="font-medium">{STATUS[sample.status].label}</span>
          </p>
          {(isAnnotator || isReviewer || (mayReopenReview && sample.status === 'approved')) && (
            <div className="mt-3">
              <WorkflowActions
                embedded
                status={sample.status}
                isAnnotator={isAnnotator}
                isReviewer={isReviewer}
                pending={statusPending}
                onTransition={onTransition}
                approveBlocked={approveBlocked}
                progress={annotatorProgress(sample, userId)}
                mayReopenReview={mayReopenReview}
              />
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 gap-4">
          <DetailItem
            icon={<FileVideo className="w-4 h-4" />}
            label="Type"
            value={sampleTypeName(sample.sample_type, naming)}
          />
          <DetailItem
            icon={<Hash className="w-4 h-4" />}
            label={naming.Words}
            value={ownFrames?.toLocaleString() || 'N/A'}
          />
          {/* A scan's slices have no time between them, and no rate. */}
          {naming.thing === 'video' && (
            <>
              <DetailItem
                icon={<Clock className="w-4 h-4" />}
                label="Duration"
                value={formatDuration(coveredFrames ?? undefined, dataset.fps)}
              />
              <DetailItem
                icon={<Info className="w-4 h-4" />}
                label="FPS"
                value={
                  keptFps && dataset.fps
                    ? `${formatFps(keptFps)} (video: ${formatFps(dataset.fps)})`
                    : dataset.fps
                      ? formatFps(dataset.fps)
                      : 'N/A'
                }
              />
            </>
          )}
        </div>

        {dataset.width && dataset.height && (
          <div className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300 bg-gray-50 dark:bg-gray-900 px-4 py-3 rounded-lg">
            <span className="font-medium">
              {naming.thing === 'scan' ? 'Slice size:' : 'Resolution:'}
            </span>
            <span>
              {dataset.width} × {dataset.height}
            </span>
          </div>
        )}

        <div className="space-y-2">
          {clips ? (
            <div className="flex items-start gap-2 text-sm">
              <span className="shrink-0 text-gray-500 dark:text-gray-400">
                {naming.thing === 'scan'
                  ? clips.length === 1
                    ? 'Slice range:'
                    : `${clips.length.toLocaleString()} slice ranges:`
                  : clips.length === 1
                    ? 'Clip:'
                    : `${clips.length.toLocaleString()} clips:`}
              </span>
              <span className="text-gray-700 dark:text-gray-200 font-mono">
                {clips
                  .slice(0, 12)
                  .map(([first, last]) => `${naming.show(first)} – ${naming.show(last)}`)
                  .join(', ')}
                {clips.length > 12 ? ', …' : ''}
              </span>
            </div>
          ) : (
            // A full video's type already says so.
            sample.start_frame !== undefined &&
            sample.sample_type !== 'full_video' && (
              <div className="flex items-center gap-2 text-sm">
                <span className="text-gray-500 dark:text-gray-400">{naming.Word} range:</span>
                <span className="text-gray-700 dark:text-gray-200 font-mono">
                  {coversWhole(sample) ? (
                    wholeName(naming.thing === 'scan')
                  ) : (
                    <>
                      {naming.show(sample.start_frame ?? 0)} –{' '}
                      {sample.end_frame != null ? naming.show(sample.end_frame) : 'end'}
                    </>
                  )}
                </span>
              </div>
            )
          )}
          <div className="flex items-center gap-2 text-sm">
            <CalendarDays className="w-4 h-4 text-gray-400 dark:text-gray-500" />
            <span className="text-gray-500 dark:text-gray-400">Created:</span>
            <span className="text-gray-700 dark:text-gray-200">
              {formatDate(sample.created_at)}
            </span>
          </div>
          {sample.time_spent_seconds > 0 && (
            <div className="flex items-center gap-2 text-sm">
              <Clock className="w-4 h-4 text-gray-400 dark:text-gray-500" />
              <span className="text-gray-500 dark:text-gray-400">Time spent:</span>
              <span className="text-gray-700 dark:text-gray-200">
                {formatDurationShort(sample.time_spent_seconds)}
              </span>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

function DetailItem({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-start gap-2 p-3 bg-gray-50 dark:bg-gray-900 rounded-lg">
      <div className="text-gray-400 dark:text-gray-500 mt-0.5">{icon}</div>
      <div>
        <p className="text-xs text-gray-500 dark:text-gray-400">{label}</p>
        <p className="text-sm font-medium text-gray-800 dark:text-gray-100">{value}</p>
      </div>
    </div>
  );
}
