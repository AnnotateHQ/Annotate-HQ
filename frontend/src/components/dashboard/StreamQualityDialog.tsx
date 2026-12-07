import { useState } from 'react';
import { reprocessVideo, type StreamQuality } from '@/api/media';
import { useToastStore } from '@/stores/toastStore';
import {
  qualitiesFor,
  qualityChoiceLabel,
  formatFps,
  singleStreamNote,
  QUALITY_LABELS,
} from '@/lib/streamQuality';
import Modal from '@/components/ui/Modal';
import { extractErrorMessage } from '@/lib/apiErrors';

interface Props {
  open: boolean;
  onClose: () => void;
  datasetId: string;
  currentQuality: StreamQuality;
  /** Source size in pixels (after rotation to upright), known once the video is processed. */
  sourceHeight?: number | null;
  sourceWidth?: number | null;
  /** The rate the stream runs at, and the rate the file itself has. */
  streamFps?: number | null;
  sourceFps?: number | null;
  onChanged: () => void;
}

/**
 * Changes a processed video's streaming resolution.
 *
 * Only the resolution can be changed here. The frame rate is fixed at upload: annotations
 * and sampled frame sets are both stored as frame numbers, so changing the frame rate would
 * silently move every one of them onto a different frame. Changing the resolution is safe,
 * because the 720p stream that annotation coordinates refer to is always produced, so the
 * setting only adds or removes a view-only quality level.
 *
 * This is a dataset setting rather than part of annotating: occasionally useful (to reclaim
 * storage, or to undo a reduction), but not something to show someone doing the annotation
 * work. Only resolutions the source can fill are offered, since nothing here can make a
 * video sharper than the uploaded file.
 */
export default function StreamQualityDialog({
  open,
  onClose,
  datasetId,
  currentQuality,
  sourceHeight,
  sourceWidth,
  streamFps,
  sourceFps,
  onChanged,
}: Props) {
  const toast = useToastStore((s) => s.add);
  const [pendingQuality, setPendingQuality] = useState<StreamQuality>(currentQuality);
  const [applying, setApplying] = useState(false);

  // Always include the current setting, so a dataset with no recorded source height still
  // shows the quality it streams at.
  const qualityOptions = Array.from(
    new Set([...qualitiesFor(sourceHeight, sourceWidth), currentQuality]),
  );
  const changed = pendingQuality !== currentQuality;

  async function apply() {
    setApplying(true);
    try {
      // No third argument: this dialog never changes the frame rate, so the request must not
      // include target_fps at all.
      await reprocessVideo(datasetId, pendingQuality);
      onChanged();
      onClose();
      toast('success', 'Re-processing with the new settings started');
    } catch (err) {
      toast('error', extractErrorMessage(err, 'Change failed'), { cause: err });
      // Even when the server refuses, it may have recorded a message on the dataset, so
      // reload it.
      onChanged();
    } finally {
      setApplying(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Video quality"
      width="max-w-md"
      footer={
        <div className="flex justify-end gap-2">
          <button className="btn-secondary text-xs" onClick={onClose} disabled={applying}>
            Cancel
          </button>
          <button
            className="btn-primary text-xs"
            disabled={applying || !changed}
            onClick={() => void apply()}
          >
            {applying ? 'Starting…' : 'Apply'}
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        <p className="text-sm text-slate-600">
          Streaming at{' '}
          <span className="font-medium text-slate-900">{QUALITY_LABELS[currentQuality]}</span>
          {streamFps != null && (
            <>
              {' '}
              at <span className="font-medium text-slate-900">{formatFps(streamFps)} fps</span>
            </>
          )}
          {sourceFps != null && sourceHeight != null && (
            <span className="text-slate-400">
              {' '}
              (source: {sourceWidth ? `${sourceWidth}×${sourceHeight}` : `${sourceHeight}p`},{' '}
              {formatFps(sourceFps)} fps)
            </span>
          )}
          .
        </p>

        {qualityOptions.length > 1 && (
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">Resolution</p>
            {qualityOptions
              .slice()
              .reverse()
              .map((q) => (
                <label
                  key={q}
                  className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer"
                >
                  <input
                    type="radio"
                    name="dataset-quality"
                    value={q}
                    checked={pendingQuality === q}
                    onChange={() => setPendingQuality(q)}
                    disabled={applying}
                  />
                  {qualityChoiceLabel(q, sourceHeight, sourceWidth)}
                </label>
              ))}
          </div>
        )}

        {qualityOptions.length <= 1 && (
          <p className="text-[0.6875rem] text-slate-400">
            {singleStreamNote(sourceHeight, sourceWidth)}
          </p>
        )}

        <p className="text-[0.6875rem] text-slate-400">
          Applying re-encodes the stored video. It keeps playing, and annotations can still be
          saved, until the new version replaces it.
        </p>
      </div>
    </Modal>
  );
}
