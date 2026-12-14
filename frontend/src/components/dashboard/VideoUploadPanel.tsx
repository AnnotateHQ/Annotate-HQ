import { useState, useRef, useEffect } from 'react';
import { fetchAppConfig } from '@/api/config';
import { Upload, AlertCircle, AlertTriangle, Clock, Info, Loader2 } from 'lucide-react';
import { resetVideoStatus, reprocessVideo, type StreamQuality } from '@/api/media';
import { fetchDataset } from '@/api/datasets';
import { useToastStore } from '@/stores/toastStore';
import { shownUpload, useUploadStore, UploadStopped } from '@/stores/uploadStore';
import { formatElapsed, formatRemaining } from '@/lib/time';
import { readVideoSize } from '@/lib/videoMeta';
import { useTimeLeft } from '@/hooks/useTimeLeft';
import { FILE_UNREADABLE, fileReadable } from '@/lib/fileReadable';
import { readVideoFrameRate, ratesBelow } from '@/lib/videoFrameRate';
import {
  SCAN_FORMATS_TEXT,
  VIDEO_FORMATS_TEXT,
  acceptFor,
  isScanName,
  refusalFor,
} from '@/lib/videoFormats';
import type { WorkspaceKind } from '@/types';
import {
  qualitiesFor,
  singleStreamNote,
  KEEP_ORIGINAL,
  nativeQuality,
  qualityChoiceLabel,
  formatFps,
  FRAME_RATE_CHOICES,
} from '@/lib/streamQuality';
import Modal from '@/components/ui/Modal';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { extractErrorMessage, httpStatus } from '@/lib/apiErrors';
import { sentAlready, storedName } from '@/lib/uploadOutcome';
import { forgetProcessingStart, processingStartedAt } from '@/lib/processingClock';

interface Props {
  datasetId: string;
  videoStatus: string;
  videoError?: string | null;
  /** False when reading the file again cannot help, so Reprocess is not offered. */
  videoErrorRetryable?: boolean;
  videoWarning?: string | null;
  /** How far the transcode has got, 0..1, while the video is processing. */
  processingProgress?: number | null;
  /** Seconds since the processing job last reported progress (see Dataset). */
  processingIdleSeconds?: number | null;
  /** When the dataset was last fetched from the server (a Date.now() value). An upload that
   *  ended after this time stays on screen, because the fetched status still shows pending. */
  statusReadAt: number;
  /** Whether this person may upload and reset (managers only; the server refuses others). */
  canReset?: boolean;
  /** True when the file is a CT scan, which is read as a volume, not turned into streams. */
  scan?: boolean;
  /** The kind of file the dataset's workspace takes: scans or videos. */
  workspaceKind?: WorkspaceKind;
  /** The video is made by the server from clips of other videos (Dataset.made_from). */
  madeFromClips?: boolean;
  onChange: () => void;
}

/** A processing job updates its dataset row every 15 s. After this many seconds without an
 *  update, the job has stopped (the worker restarted or died) and nothing will pick it up
 *  again. */
const PROCESSING_STALLED_SECONDS = 180;
/** After this many seconds waiting for the worker to start, the worker is either busy with
 *  other videos (it processes two at a time) or not running. */
const QUEUE_SLOW_SECONDS = 15 * 60;

/** A dataset's video: the upload drop zone, upload progress, and the processing and error
 *  states. The streaming quality of an already processed video is a dataset setting and not
 *  part of this flow (see StreamQualityDialog). */
export default function VideoUploadPanel({
  datasetId,
  videoStatus,
  videoError,
  videoErrorRetryable = true,
  videoWarning,
  processingProgress,
  processingIdleSeconds,
  statusReadAt,
  canReset = true,
  scan = false,
  workspaceKind,
  madeFromClips = false,
  onChange,
}: Props) {
  // The word for what this dataset contains, matching its workspace.
  const noun = workspaceKind === 'ct' || scan ? 'scan' : 'video';
  // In a CT scans workspace, the text says "scan" even before a file is uploaded.
  const scanWords = noun === 'scan';
  const toast = useToastStore((s) => s.add);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Taken from the app-wide upload list (see uploadStore), so an upload still sending shows
  // here again after a visit to another page. An upload that has ended stays at 100% until
  // the dataset is fetched again and the processing view replaces it.
  const inFlight = useUploadStore((s) => shownUpload(s, datasetId, statusReadAt));
  const uploadEnded = inFlight != null && 'endedAt' in inFlight;
  const endedAt = useUploadStore((s) => s.ended[datasetId]?.endedAt);
  const clearEnded = useUploadStore((s) => s.clearEnded);
  useEffect(() => {
    if (endedAt !== undefined && statusReadAt >= endedAt) clearEnded(datasetId);
  }, [endedAt, statusReadAt, clearEnded, datasetId]);
  const uploadError = useUploadStore((s) => s.failed[datasetId]) ?? '';
  // The file whose upload stopped because the session ended in another tab (see uploadStore).
  const interruptedFile = useUploadStore((s) => s.interrupted[datasetId]);
  const clearInterrupted = useUploadStore((s) => s.clearInterrupted);
  const sendVideo = useUploadStore((s) => s.send);
  const clearFailure = useUploadStore((s) => s.clearFailure);
  const cancelUpload = useUploadStore((s) => s.cancel);
  // A file picked with others on the workspace page, waiting for its turn to upload.
  const queuedFile = useUploadStore((s) => s.queued[datasetId]?.fileName);
  // Cancelling asks for confirmation first: nothing of a cancelled upload is kept, and a large
  // file takes a long time to send again.
  const [confirmCancel, setConfirmCancel] = useState(false);
  // Reset on a job that is still running stops it, so it asks for confirmation too.
  const [confirmReset, setConfirmReset] = useState(false);
  const uploading = inFlight != null;
  const uploadProgress = inFlight?.progress ?? 0;
  // Set once a picked file's picture size and frame rate have been read (each is null when the
  // browser could not read it).
  const [pendingFile, setPendingFile] = useState<{
    file: File;
    size: { width: number; height: number } | null;
    sourceFps: number | null;
    /** True when the frames are not evenly spaced; sourceFps is then their average rate. */
    variableRate: boolean;
  } | null>(null);
  const [chosenQuality, setChosenQuality] = useState<StreamQuality>('720p');
  // null keeps the source rate. Only rates below the source rate are offered (the backend
  // ignores higher ones), or every rate when the browser could not read the file's rate.
  const [chosenFps, setChosenFps] = useState<number | null>(null);
  // Keep the video's sound, at the file's frame rate or a lower one.
  const [keepSound, setKeepSound] = useState(true);
  const [inspecting, setInspecting] = useState(false);
  // The server's upload size limit, fetched so this panel does not keep its own copy of a
  // number the deployment can change. null until it is known.
  const [maxUploadBytes, setMaxUploadBytes] = useState<number | null>(null);

  useEffect(() => {
    fetchAppConfig()
      .then((c) => setMaxUploadBytes(c.max_upload_bytes))
      .catch(() => {
        /* With the limit unknown, uploads start and the server answers 413 if needed. */
      });
  }, []);

  // No upload zone while a file is being sent: the dataset stays "pending" until the server
  // has the whole file, and a second upload would race the first. Only managers may upload
  // (the server refuses anyone else), so others are told who uploads the video instead of
  // seeing a drop zone.
  const noVideoYet =
    (videoStatus === 'pending' || videoStatus === 'error') && !uploading && !queuedFile;
  // A video joined from clips has their annotations from the start, on its
  // frames, so another file cannot take its place.
  const showUploadZone = noVideoYet && canReset && !madeFromClips;
  const isProcessing = videoStatus === 'uploading' || videoStatus === 'processing';
  const idle = processingIdleSeconds ?? 0;
  // Processing with no update for a while has stopped. A job still waiting for the worker may
  // only be queued behind others, so that case gets a milder message.
  const stalled = videoStatus === 'processing' && idle >= PROCESSING_STALLED_SECONDS;
  const slowQueue = videoStatus === 'uploading' && idle >= QUEUE_SLOW_SECONDS;

  /** Handles a picked file: checks it, then for a video reads its resolution and frame rate
   *  and opens the streaming quality dialog. A scan has nothing to choose and uploads at
   *  once. */
  async function handleFileSelected(file: File) {
    // Check the file type against the server's list before asking anything or sending, so a
    // refused type is reported at once.
    const refusal = refusalFor(file.name, workspaceKind);
    if (refusal) {
      toast('error', refusal);
      return;
    }
    // Checked only once the server has sent its limit. While the limit is unknown, the upload
    // proceeds and the server answers 413 if needed, rather than refusing a file this
    // deployment might accept.
    if (maxUploadBytes != null && file.size > maxUploadBytes) {
      toast('error', `File is too large. Maximum size is ${maxUploadBytes / 1024 ** 3} GB.`);
      return;
    }
    clearFailure(datasetId);
    // A scan has no quality or frame rate to choose, so it uploads at once.
    if (isScanName(file.name)) {
      void startUpload(file, '720p', null);
      return;
    }
    setInspecting(true);
    const [size, timing] = await Promise.all([readVideoSize(file), readVideoFrameRate(file)]);
    setInspecting(false);

    // Default to the original resolution: the quality matching the size read, or
    // KEEP_ORIGINAL when the browser could not read the size.
    setChosenQuality(size ? nativeQuality(size.height, size.width) : KEEP_ORIGINAL);
    setChosenFps(null);
    setKeepSound(true);
    setPendingFile({
      file,
      size,
      sourceFps: timing?.fps ?? null,
      variableRate: timing?.variable ?? false,
    });
  }

  async function resetStatus() {
    try {
      const { detail } = await resetVideoStatus(datasetId);
      onChange();
      toast('success', detail);
    } catch (err) {
      toast('error', extractErrorMessage(err, 'Reset failed'), { cause: err });
    }
  }

  async function reprocess() {
    try {
      await reprocessVideo(datasetId);
      onChange();
      toast('success', 'Reprocessing started');
    } catch (err) {
      // The server's message (a busy job queue, a missing source file) tells the person what
      // to do. Re-uploading is refused once a dataset has annotations.
      toast('error', extractErrorMessage(err, 'Reprocess failed'), { cause: err });
      onChange();
    }
  }

  /** The error text when another upload reached the dataset first, naming its file. */
  const otherUploadText = (sent: string, inNow: string | null) =>
    `${sent} was not uploaded: another ${noun}${inNow ? `, ${inNow},` : ''} was uploaded to this dataset just before.`;

  // Runs to the end even if the person leaves this page meanwhile, so the toasts name the
  // file: by then the person may be looking at another dataset.
  async function startUpload(file: File, quality: StreamQuality, fps: number | null, sound = true) {
    // A cancel confirmation left over from an earlier upload must not open over this one.
    setConfirmCancel(false);
    // Check the file is still readable before sending. A file moved or deleted since it was
    // picked would otherwise fail mid-request with "The server could not be reached".
    if (!(await fileReadable(file))) {
      toast('error', `${file.name}: ${FILE_UNREADABLE}`);
      return;
    }
    // A page opened before someone else's upload went in still shows the drop zone, so the
    // dataset is fetched first. If it already has a file, the person is told so and nothing is
    // sent. Sending anyway would be refused, and that refusal could only be told apart from a
    // retry of this upload by the file name, which fails when both files have the same name.
    const before = await fetchDataset(datasetId).catch(() => null);
    if (before && before.video_status !== 'pending' && before.video_status !== 'error') {
      onChange();
      toast('error', otherUploadText(file.name, before.video_filename));
      return;
    }
    try {
      await sendVideo(datasetId, file, quality, fps, sound);
      setConfirmCancel(false);
      onChange();
      toast('success', `${file.name} uploaded, processing started`);
    } catch (err) {
      // The upload was stopped deliberately (cancelled, or the session ended), so there is
      // nothing to report.
      if (err instanceof UploadStopped) return;
      setConfirmCancel(false);
      // When a reply is lost, the browser may send the upload again by itself (Chromium does).
      // The server then refuses the copy as already being processed, because the first copy
      // went in, so this is not a failure. The same refusal comes when someone else's upload
      // went in first. So fetch the dataset, and report success only when its file, quality
      // and frame rate match this upload.
      if (sentAlready(err)) {
        const now = await fetchDataset(datasetId).catch(() => null);
        onChange();
        if (
          now?.video_filename === storedName(file.name) &&
          now.stream_quality === quality &&
          (now.target_fps ?? null) === (isScanName(file.name) ? null : fps)
        ) {
          clearFailure(datasetId);
          toast('success', `${file.name} uploaded, processing started`);
        } else {
          toast('error', otherUploadText(file.name, now?.video_filename ?? null));
        }
        return;
      }
      // With no HTTP response, the cause may be the file becoming unreadable during the
      // upload rather than the server.
      const fileGone = httpStatus(err) === undefined && !(await fileReadable(file));
      toast(
        'error',
        `${file.name}: ${
          fileGone ? FILE_UNREADABLE : extractErrorMessage(err, 'Upload failed. Please try again.')
        }`,
        { cause: err },
      );
      // The server may have kept the file and updated the dataset (for example when the job
      // queue did not answer), so refresh to show the dataset's real state.
      onChange();
    }
  }

  // Counts up while processing so the user can see the job is alive. It is only displayed;
  // the remaining-time estimate deliberately does not use it.
  const [processingElapsed, setProcessingElapsed] = useState(0);
  // Back to zero once processing ends, so a later processing does not start from the old count.
  if (!isProcessing && processingElapsed !== 0) setProcessingElapsed(0);
  useEffect(() => {
    if (!isProcessing) {
      forgetProcessingStart(datasetId);
      return;
    }
    const start = processingStartedAt(datasetId);
    const tick = () => setProcessingElapsed(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [isProcessing, datasetId]);

  // Remaining time, estimated from how fast processing progressed while this page was open
  // (lib/pace). Route changes reuse this component, so the estimate is keyed by dataset and
  // another dataset's pace does not leak into this one.
  const isTranscoding = videoStatus === 'processing';
  const remainingSeconds = useTimeLeft(isTranscoding ? processingProgress : null, datasetId);
  const progressPct = Math.round((processingProgress ?? 0) * 100);

  return (
    <>
      {interruptedFile && showUploadZone && (
        <div
          role="status"
          className="page-section flex items-start gap-3 border-amber-200 bg-amber-50 px-5 py-3 text-sm text-amber-900"
        >
          <AlertTriangle size={16} className="mt-0.5 flex-shrink-0 text-amber-600" />
          <p className="flex-1">
            The upload of <span className="font-medium">{interruptedFile}</span> was interrupted
            when your session ended, and nothing of it was kept. Pick the file again below to start
            over.
          </p>
          <button
            className="text-xs text-amber-700 hover:text-amber-900 flex-shrink-0"
            onClick={() => clearInterrupted(datasetId)}
          >
            Dismiss
          </button>
        </div>
      )}
      {noVideoYet && !canReset && videoStatus === 'pending' && (
        <div className="page-section py-8 text-center text-sm text-slate-500">
          This dataset has no {noun} yet. A manager of this organization uploads it.
        </div>
      )}
      {/* Video upload zone */}
      {showUploadZone && (
        <div
          className="page-section flex flex-col items-center justify-center py-12 border-2 border-dashed border-slate-300 hover:border-brand-400 hover:bg-brand-50/20 transition-colors cursor-pointer"
          // Reachable from the keyboard as well: Enter or Space opens the picker.
          role="button"
          tabIndex={0}
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
          }}
          onDrop={(e) => {
            e.preventDefault();
            const files = e.dataTransfer.files;
            // A dataset takes one video. When several files are dropped at once, none is
            // uploaded and the person is told why.
            if (files.length > 1) {
              toast(
                'error',
                `Nothing was uploaded: ${files.length} files were dropped, and a dataset takes one ` +
                  `${noun}. Drop one ${noun} here, and create a dataset for each of the others.`,
              );
              return;
            }
            const f = files[0];
            if (f) void handleFileSelected(f);
          }}
        >
          <div className="w-14 h-14 rounded-2xl bg-slate-100 flex items-center justify-center mb-3">
            <Upload size={24} className="text-slate-400" />
          </div>
          <p className="text-sm font-medium text-slate-700">
            {workspaceKind === 'ct'
              ? 'Upload a CT scan to this dataset'
              : workspaceKind === 'video'
                ? 'Upload a video to this dataset'
                : 'Upload a video or a CT scan to this dataset'}
          </p>
          <p className="text-xs text-slate-400 mt-1">
            Drag & drop or click to browse ·{' '}
            {workspaceKind === 'ct'
              ? 'DICOM zip or .dcm, NIfTI .nii or .nii.gz'
              : workspaceKind === 'video'
                ? VIDEO_FORMATS_TEXT
                : `${VIDEO_FORMATS_TEXT}, or ${SCAN_FORMATS_TEXT}`}
            {/* The size limit is shown before a file is picked, not only after one too large. */}
            {maxUploadBytes != null && ` · up to ${Math.floor(maxUploadBytes / 1024 ** 3)} GB`}
          </p>
          {inspecting && (
            <p className="mt-3 flex items-center gap-1.5 text-xs text-slate-500">
              <Loader2 size={12} className="animate-spin" /> Reading the video…
            </p>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept={acceptFor(workspaceKind)}
            aria-label={workspaceKind === 'ct' ? 'Scan file' : 'Video file'}
            className="hidden"
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              const f = e.target.files?.[0];
              // Cleared so that picking the same file again (after a refusal or a cancel)
              // still fires a change event.
              e.target.value = '';
              if (f) void handleFileSelected(f);
            }}
          />
          {uploadError && (
            <div className="mt-3 flex items-center gap-1.5 text-xs text-red-600">
              <AlertCircle size={13} />
              {uploadError}
            </div>
          )}
        </div>
      )}

      {queuedFile && !uploading && (
        <div className="page-section px-5 py-4">
          <div className="flex items-center gap-3">
            <Clock size={16} className="text-slate-400 flex-shrink-0" />
            <span className="text-sm font-medium text-slate-700">Waiting to upload</span>
            <span className="text-xs text-slate-400 truncate min-w-0">{queuedFile}</span>
            {/* Nothing has been sent yet, so cancelling asks for no confirmation. */}
            <button
              className="btn-secondary text-xs ml-auto flex-shrink-0"
              onClick={() => {
                cancelUpload(datasetId);
                toast('warning', `Upload of ${queuedFile} cancelled.`);
              }}
            >
              Cancel upload
            </button>
          </div>
          <p className="text-xs text-slate-500 mt-2">
            Files picked together upload one at a time. Keep this tab open until they finish.
          </p>
        </div>
      )}

      {/* Upload progress */}
      {inFlight && (
        <div className="page-section px-5 py-4">
          <div className="flex items-center gap-3 mb-2">
            {inFlight.waiting ? (
              <Clock size={16} className="text-slate-400 flex-shrink-0" />
            ) : (
              <Loader2 size={16} className="text-brand-600 animate-spin" />
            )}
            <span
              className="text-sm font-medium text-slate-700"
              title={
                inFlight.waiting
                  ? 'Too many uploads in the last minute: it is sent again in a minute.'
                  : undefined
              }
            >
              {inFlight.waiting ? 'Waiting to upload' : `Uploading… ${uploadProgress}%`}
            </span>
            <span className="text-xs text-slate-400 truncate min-w-0">{inFlight.fileName}</span>
            {/* Once the upload has ended there is nothing to cancel. The button is
                hidden but keeps its space, so the layout does not shift before the
                processing view replaces it. */}
            <button
              className={`btn-secondary text-xs ml-auto flex-shrink-0 ${uploadEnded ? 'invisible' : ''}`}
              onClick={() => {
                // Nothing is being sent while it waits, so cancelling asks nothing.
                if (inFlight.waiting) {
                  cancelUpload(datasetId);
                  toast('warning', `Upload of ${inFlight.fileName} cancelled.`);
                } else setConfirmCancel(true);
              }}
              disabled={uploadEnded}
            >
              Cancel upload
            </button>
          </div>
          <div className="h-2 w-full bg-slate-100 rounded-full overflow-hidden">
            <div
              className="h-full bg-brand-500 rounded-full transition-all duration-300"
              style={{ width: `${uploadProgress}%` }}
            />
          </div>
          <p className="text-xs text-slate-500 mt-2">
            Keep this tab open until the upload finishes. You can use other pages of the platform
            meanwhile; closing or reloading the tab stops the upload.
          </p>
        </div>
      )}

      {/* Processing that has stopped: say so instead of showing a spinner forever. */}
      {stalled && !uploading && (
        <div className="page-section px-5 py-4 border-red-200" role="alert">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <AlertCircle size={18} className="text-red-500 flex-shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-medium text-slate-900">
                  {scanWords ? 'Reading the scan has stopped' : 'Video processing has stopped'}
                </p>
                <p className="text-xs text-slate-600 mt-1">
                  No sign of progress for {formatElapsed(idle)}. The{' '}
                  {scanWords ? 'worker that reads scans' : 'video worker'} was probably restarted or
                  stopped, and this job will not finish on its own.{' '}
                  {canReset
                    ? 'Press Reset, then Reprocess: the uploaded file is kept, nothing needs uploading again.'
                    : 'Ask a manager of this organization to reset it.'}
                </p>
              </div>
            </div>
            {canReset && (
              <button
                className="btn-secondary text-xs flex-shrink-0"
                onClick={() => void resetStatus()}
              >
                Reset
              </button>
            )}
          </div>
        </div>
      )}

      {/* Processing */}
      {isProcessing && !uploading && !stalled && (
        <div className="page-guide flex items-center gap-3">
          <Loader2 size={16} className="text-amber-600 animate-spin flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="font-medium">
              {videoStatus === 'uploading'
                ? madeFromClips
                  ? 'Joining the clips…'
                  : scanWords
                    ? 'Waiting to read the scan…'
                    : 'Waiting for the video worker…'
                : scanWords
                  ? 'Reading the scan…'
                  : 'Processing video…'}{' '}
              <span className="font-normal tabular-nums">
                ({formatElapsed(processingElapsed)} elapsed
                {remainingSeconds !== null && `, ${formatRemaining(remainingSeconds)} left`})
              </span>
            </p>
            {/* Only while genuinely transcoding: during 'uploading' any progress
                value would be a leftover from an earlier run, not this one's. */}
            {isTranscoding && processingProgress != null && (
              <div className="mt-1.5 flex items-center gap-2">
                <div className="h-1.5 flex-1 bg-amber-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-amber-500 rounded-full transition-all duration-500"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <span className="text-xs tabular-nums opacity-80">{progressPct}%</span>
              </div>
            )}
            <p className="text-xs opacity-80 mt-0.5">
              {slowQueue
                ? `Not started after ${Math.floor(idle / 60)} minutes. It may be waiting for other files to finish, as only a few are processed at a time. If nothing else is processing, the worker may be stopped: ${
                    canReset
                      ? 'press Reset, then Reprocess.'
                      : 'ask a manager of this organization to reset it.'
                  }`
                : scanWords || (madeFromClips && videoStatus === 'uploading')
                  ? 'Safe to leave this page: it continues in the background.'
                  : 'Generating HLS streams. Safe to leave this page: processing continues in the background.'}
            </p>
          </div>
          {canReset && (
            // Here the job may still be running normally, and Reset stops it, so it asks
            // for confirmation first.
            <button
              className="btn-secondary text-xs flex-shrink-0"
              onClick={() => setConfirmReset(true)}
            >
              Reset
            </button>
          )}
        </div>
      )}

      {/* Error state with reprocess */}
      {videoStatus === 'error' && (
        <div className="page-section px-5 py-4 border-red-200">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0">
              <AlertCircle size={18} className="text-red-500 flex-shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-900">
                  {scanWords ? 'Reading the scan failed' : 'Video processing failed'}
                </p>
                {/* Wrapped between words: only a word longer than the line (a
                    file name, a path) is broken. */}
                {videoError ? (
                  <p className="text-xs font-mono text-red-600 mt-1 break-words">{videoError}</p>
                ) : (
                  <p className="text-xs text-slate-400 mt-0.5">
                    You can re-upload or try reprocessing the existing file.
                  </p>
                )}
              </div>
            </div>
            {/* Not offered for a file that can never be read (over the slice
                limit, skewed, not a scan): reprocessing would fail the same way. */}
            {videoErrorRetryable && (
              <button
                className="btn-secondary text-xs flex-shrink-0"
                onClick={() => void reprocess()}
              >
                Reprocess
              </button>
            )}
          </div>
        </div>
      )}

      {/* Notes from reading a scan (the series it was read from, pixels
          resampled to square): information, not a fault. */}
      {videoStatus === 'ready' && videoWarning && scan && (
        <div className="page-section flex items-start gap-3 px-5 py-3">
          <Info size={16} className="text-slate-400 flex-shrink-0 mt-0.5" />
          <p className="text-xs text-slate-600">{videoWarning}</p>
        </div>
      )}
      {/* Non-fatal anomalies found during processing (video still usable) */}
      {videoStatus === 'ready' && videoWarning && !scan && (
        <div className="page-section px-5 py-4 border-amber-200 bg-amber-50/40">
          <div className="flex items-start gap-3">
            <AlertTriangle size={18} className="text-amber-500 flex-shrink-0 mt-0.5" />
            <div>
              <p className="text-sm font-medium text-slate-900">Video processed with warnings</p>
              <p className="text-xs text-amber-700 mt-1">{videoWarning}</p>
            </div>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={confirmCancel && uploading && !uploadEnded}
        onClose={() => setConfirmCancel(false)}
        onConfirm={() => {
          setConfirmCancel(false);
          const name = inFlight?.fileName;
          cancelUpload(datasetId);
          // The server keeps nothing of an interrupted upload and the dataset stays
          // pending, so refresh to show that.
          onChange();
          toast('warning', `Upload of ${name ?? `the ${noun}`} cancelled. Nothing of it was kept.`);
        }}
        title="Cancel this upload?"
        message={`${inFlight?.fileName ?? (scanWords ? 'The scan' : 'The video')} is ${uploadProgress}% sent. Cancelling stops it, and nothing of it is kept: it would need uploading again from the start.`}
        confirmLabel="Cancel upload"
        cancelLabel="Keep uploading"
        danger
      />
      <ConfirmDialog
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        onConfirm={() => {
          setConfirmReset(false);
          void resetStatus();
        }}
        title={scanWords ? 'Stop reading this scan?' : 'Stop processing this video?'}
        message="Reset stops the processing in progress, and what it has done so far is lost. The uploaded file is kept: Reprocess starts processing again from the beginning."
        confirmLabel="Stop processing"
        cancelLabel="Keep processing"
        danger
      />
      {/* The streaming quality dialog. It opens once the picked video's size
        and frame rate have been read, so the choices match the actual video. */}
      <Modal
        open={pendingFile !== null}
        onClose={() => setPendingFile(null)}
        title="Streaming quality"
        width="max-w-md"
        footer={
          <div className="flex justify-end gap-2">
            <button className="btn-secondary text-xs" onClick={() => setPendingFile(null)}>
              Cancel
            </button>
            <button
              className="btn-primary text-xs"
              onClick={() => {
                const picked = pendingFile;
                setPendingFile(null);
                if (picked) void startUpload(picked.file, chosenQuality, chosenFps, keepSound);
              }}
            >
              Upload
            </button>
          </div>
        }
      >
        {pendingFile &&
          (() => {
            const height = pendingFile.size?.height ?? 0;
            const width = pendingFile.size?.width ?? null;
            const qualities = qualitiesFor(height, width);
            const rates = ratesBelow(FRAME_RATE_CHOICES, pendingFile.sourceFps);
            return (
              <div className="space-y-4">
                {/* The file name, so the person sees which file this is about. */}
                <p className="text-sm font-medium text-slate-900 break-all">
                  {pendingFile.file.name}
                </p>
                {pendingFile.size ? (
                  <p className="text-sm text-slate-600">
                    This video is{' '}
                    <span className="font-medium text-slate-900">
                      {pendingFile.size.width}×{pendingFile.size.height}
                    </span>
                    {pendingFile.sourceFps != null &&
                      (pendingFile.variableRate ? (
                        // The frame rate varies, so it is described as variable with its
                        // average, the rate the reductions below are compared with.
                        <>
                          {' '}
                          at a{' '}
                          <span className="font-medium text-slate-900">variable frame rate</span>,
                          about{' '}
                          <span className="font-medium text-slate-900">
                            {formatFps(Math.round(pendingFile.sourceFps))} fps
                          </span>{' '}
                          on average
                        </>
                      ) : (
                        <>
                          {' '}
                          at{' '}
                          <span className="font-medium text-slate-900">
                            {formatFps(Math.round(pendingFile.sourceFps * 100) / 100)} fps
                          </span>
                        </>
                      ))}
                    .
                  </p>
                ) : (
                  // No size: the browser could not decode the file (an MKV or WebM
                  // it cannot play, an AVI, or not a video at all). The server reads
                  // the size once the file is uploaded, so the original resolution
                  // can still be kept.
                  <div className="space-y-1.5">
                    <p className="text-sm text-slate-600">
                      The browser could not read this video&apos;s size. The server reads it once
                      the file is uploaded.
                    </p>
                    <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">
                      Resolution
                    </p>
                    {[
                      { q: KEEP_ORIGINAL, text: 'Keep the original resolution' },
                      { q: '720p' as const, text: '720p only' },
                    ].map(({ q, text }) => (
                      <label
                        key={q}
                        className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer"
                      >
                        <input
                          type="radio"
                          name="upload-quality"
                          value={q}
                          checked={chosenQuality === q}
                          onChange={() => setChosenQuality(q)}
                        />
                        {text}
                      </label>
                    ))}
                  </div>
                )}

                {/* No resolution to choose, but the dialog still says what it will stream at. */}
                {pendingFile.size && qualities.length <= 1 && (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">
                      Resolution
                    </p>
                    <p className="text-sm text-slate-700">{singleStreamNote(height, width)}</p>
                  </div>
                )}
                {qualities.length > 1 && (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">
                      Resolution
                    </p>
                    {qualities
                      .slice()
                      .reverse()
                      .map((q) => (
                        <label
                          key={q}
                          className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer"
                        >
                          <input
                            type="radio"
                            name="upload-quality"
                            value={q}
                            checked={chosenQuality === q}
                            onChange={() => setChosenQuality(q)}
                          />
                          {qualityChoiceLabel(q, height, width)}
                        </label>
                      ))}
                  </div>
                )}

                <div className="space-y-1.5">
                  <label
                    className="text-xs font-medium text-slate-500 uppercase tracking-wide"
                    htmlFor="upload-fps"
                  >
                    Frame rate
                  </label>
                  {rates.length > 0 ? (
                    <select
                      id="upload-fps"
                      className="input py-1 text-sm"
                      value={chosenFps == null ? 'source' : String(chosenFps)}
                      onChange={(e) =>
                        setChosenFps(e.target.value === 'source' ? null : Number(e.target.value))
                      }
                    >
                      <option value="source">Keep the original frame rate</option>
                      {rates.map((r) => (
                        <option key={r} value={r}>
                          Reduce to {r} fps
                        </option>
                      ))}
                    </select>
                  ) : (
                    <p id="upload-fps" className="text-sm text-slate-700">
                      Kept as it is: there is no lower rate to offer.
                    </p>
                  )}
                  <p className="text-[0.6875rem] text-slate-400">
                    {pendingFile.sourceFps == null &&
                      "The browser could not read this video's frame rate: a rate at or above it keeps the original. "}
                    The maximum frame rate for the dataset is fixed once the video is uploaded; the
                    streaming resolution can still be changed later. Note that individual samples
                    can be created at a lower frame rate.
                  </p>
                </div>

                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">
                    Sound
                  </p>
                  <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={keepSound}
                      onChange={(e) => setKeepSound(e.target.checked)}
                    />
                    Keep the sound
                  </label>
                </div>
              </div>
            );
          })()}
      </Modal>
    </>
  );
}
