import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createSample, fetchSamples } from '@/api/samples';
import Modal from '@/components/ui/Modal';
import { useMutateOnce } from '@/hooks/useMutateOnce';
import { extractErrorMessage, httpStatus } from '@/lib/apiErrors';
import { MAX_LENGTH } from '@/lib/fieldChecks';
import type { FrameNaming } from '@/lib/frameNaming';
import { isBlankName } from '@/lib/names';
import { formatFps } from '@/lib/streamQuality';
import { ordinal } from '@/lib/ordinal';
import { useToastStore } from '@/stores/toastStore';
import type { Dataset, Sample } from '@/types';
import { formatNumber } from '@/lib/formatNumber';

/**
 * Reads a sampling field's text as a number clamped to [min, max].
 *
 * An empty or half-typed value returns `fallback` and the text in the box is left as typed,
 * so the field can be cleared and retyped. The clamped value is what gets submitted.
 */
function samplingValue(text: string, min: number, max: number, fallback: number): number {
  const n = Number(text);
  if (text.trim() === '' || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Parses a frame box's text: null when empty, NaN when it is not a whole number of
 *  0 or more (for example a negative number or a fraction). */
function frameValue(text: string): number | null {
  if (text.trim() === '') return null;
  const n = Number(text);
  return Number.isInteger(n) && n >= 0 ? n : NaN;
}

/**
 * Reads the frame range of a new sample from the start and end boxes.
 *
 * The boxes use the numbering people see: video frames from 0, scan slices from 1 (see
 * lib/frameNaming). An empty start means the first frame and an empty end the last one.
 * Returns the range as stored frame indices, with a message saying what is wrong with it,
 * or null when nothing is.
 */
function readFrameRange(
  startText: string,
  endText: string,
  frameCount: number | null | undefined,
  n: FrameNaming,
): { start: number; end: number | undefined; problem: string | null } {
  const first = n.show(0);
  const start = frameValue(startText) ?? first;
  const end = frameValue(endText);
  const last = frameCount ? n.show(frameCount - 1) : null;
  let problem: string | null = null;
  if (Number.isNaN(start) || start < first)
    problem = `The start ${n.word} must be a whole number, ${first} or more.`;
  else if (end !== null && (Number.isNaN(end) || end < first))
    problem = `The end ${n.word} must be a whole number, ${first} or more.`;
  else if (last !== null && start > last)
    problem = `The start ${n.word} can be ${formatNumber(last)} at most, the last ${n.word} of the ${n.thing}.`;
  else if (last !== null && end !== null && end > last)
    problem = `The end ${n.word} can be ${formatNumber(last)} at most, the last ${n.word} of the ${n.thing}.`;
  else if (end !== null && start > end)
    problem = `The start ${n.word} cannot come after the end ${n.word}.`;
  return {
    start: n.read(start),
    end: end === null || Number.isNaN(end) ? undefined : n.read(end),
    problem,
  };
}

interface Props {
  open: boolean;
  onClose: () => void;
  dataset: Dataset;
  /** The dataset's samples, used to find a sample created by a request whose reply was lost. */
  samples: Sample[];
  /** True for a scan: slices are numbered from 1 and there is no frame rate. */
  isScan: boolean;
  naming: FrameNaming;
  /** Fetches the sample list again (after a creation, successful or refused). */
  refreshSamples: () => void;
}

/** The "New Sample" dialog of a dataset's page: a whole video or scan, a
 *  range of it, a reduced frame rate, or a sampled set of its frames. A video
 *  made of clips of other videos takes only the whole video. */
export default function CreateSampleDialog({
  open,
  onClose,
  dataset,
  samples,
  isScan,
  naming,
  refreshSamples,
}: Props) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const datasetId = dataset.id;
  const formId = useId();
  const [sampleName, setSampleName] = useState('');
  const [sampleType, setSampleType] = useState<
    'full_video' | 'frame_range' | 'reduced_fps' | 'sampled'
  >('full_video');
  const [samplingMode, setSamplingMode] = useState<'random' | 'even'>('random');
  // Kept as text while being edited, clamped only when read (and normalised on
  // blur), so that a box can be emptied and typed again.
  const [samplingPercentText, setSamplingPercentText] = useState('10');
  const [samplingFpsText, setSamplingFpsText] = useState('5');
  const samplingPercent = samplingValue(samplingPercentText, 0.1, 100, 10);
  const samplingFps = samplingValue(samplingFpsText, 0.1, 240, 5);
  // Text as well, for the same reason, and so that "-5" or "1e3" is refused
  // rather than read as another number.
  // The first slice is 1, the first frame 0.
  const [startFrameText, setStartFrameText] = useState(isScan ? '1' : '0');
  const [endFrameText, setEndFrameText] = useState('');
  // The dataset can turn out to be a scan after the dialog is mounted (its workspace loads
  // later), so the choices above follow it.
  const [scanSeen, setScanSeen] = useState(isScan);
  if (scanSeen !== isScan) {
    setScanSeen(isScan);
    if (isScan && startFrameText === '0') setStartFrameText('1');
    if (!isScan && startFrameText === '1') setStartFrameText('0');
  }
  const frameRange = readFrameRange(startFrameText, endFrameText, dataset.frame_count, naming);
  // Every type but the whole video takes a start and an end: a sample at a
  // reduced rate or a sampled one can cover a stretch of the video only.
  const usesRange = sampleType !== 'full_video';
  const rangeProblem = usesRange ? frameRange.problem : null;
  // The frames the sample is taken from, for the counts the hints give.
  const poolFrames =
    dataset.frame_count && frameRange.problem === null && usesRange
      ? (frameRange.end ?? dataset.frame_count - 1) - frameRange.start + 1
      : (dataset.frame_count ?? null);

  // The reply to a create request can be lost after the sample was made. When there is no
  // response, the sample list is fetched again, and a new sample with that name is taken as
  // the one just made, so pressing Create again does not make a second one.
  const createOrFind = async () => {
    const name = sampleName.trim();
    const before = new Set(samples.filter((s) => s.name === name).map((s) => s.id));
    try {
      return await createSample(datasetId, {
        name,
        sample_type: sampleType === 'sampled' ? 'keyframes' : sampleType,
        start_frame: usesRange ? frameRange.start : 0,
        end_frame: usesRange ? frameRange.end : undefined,
        sampling_mode:
          sampleType === 'sampled'
            ? samplingMode
            : sampleType === 'reduced_fps'
              ? 'fps'
              : undefined,
        sampling_percent: sampleType === 'sampled' ? samplingPercent : undefined,
        sampling_fps: sampleType === 'reduced_fps' ? samplingFps : undefined,
      });
    } catch (err) {
      if (httpStatus(err) !== undefined) throw err;
      const now = await queryClient
        .fetchQuery({
          queryKey: ['samples', datasetId],
          queryFn: () => fetchSamples(datasetId),
          staleTime: 0,
        })
        .catch((): Sample[] => []);
      const made = now.find((s) => s.name === name && !before.has(s.id));
      if (made) return made;
      throw err;
    }
  };
  const createMutation = useMutation({
    mutationFn: createOrFind,
    onSuccess: () => {
      refreshSamples();
      onClose();
      setSampleName('');
      setSampleType('full_video');
      // The first slice is 1, the first frame 0.
      setStartFrameText(String(naming.show(0)));
      setEndFrameText('');
      setSamplingMode('random');
      setSamplingPercentText('10');
      setSamplingFpsText('5');
      toast('success', 'Sample created');
    },
    onError: (err) => {
      refreshSamples();
      toast('error', extractErrorMessage(err, 'Failed to create sample'), { cause: err });
    },
  });
  const createOnce = useMutateOnce(createMutation);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New Sample"
      width="max-w-md"
      onSubmit={() =>
        !isBlankName(sampleName) &&
        rangeProblem === null &&
        !createMutation.isPending &&
        createOnce()
      }
      footer={
        <>
          <button className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn-primary"
            disabled={isBlankName(sampleName) || rangeProblem !== null || createMutation.isPending}
            onClick={() => createOnce()}
          >
            {createMutation.isPending ? 'Creating…' : 'Create'}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="field-stack">
          <label className="field-label" htmlFor={`${formId}-name`}>
            Sample name
          </label>
          <input
            id={`${formId}-name`}
            className="input"
            value={sampleName}
            maxLength={MAX_LENGTH.sampleName}
            onChange={(e) => setSampleName(e.target.value)}
            placeholder="e.g. Phase A"
            autoFocus
          />
        </div>
        {/* A video made of clips of other videos takes full-video samples
            only (and samples of clips, made in the editor). */}
        {!dataset.made_from && (
          <div className="field-stack">
            <span id={`${formId}-type`} className="field-label">
              Type
            </span>
            <div className="flex gap-2" role="group" aria-labelledby={`${formId}-type`}>
              <button
                onClick={() => setSampleType('full_video')}
                aria-pressed={sampleType === 'full_video'}
                className={`flex-1 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                  sampleType === 'full_video'
                    ? 'border-brand-500 bg-brand-50 text-brand-700'
                    : 'border-slate-200 text-slate-500 hover:bg-slate-50'
                }`}
              >
                {isScan ? 'Whole scan' : 'Full video'}
              </button>
              <button
                onClick={() => setSampleType('frame_range')}
                aria-pressed={sampleType === 'frame_range'}
                className={`flex-1 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                  sampleType === 'frame_range'
                    ? 'border-brand-500 bg-brand-50 text-brand-700'
                    : 'border-slate-200 text-slate-500 hover:bg-slate-50'
                }`}
              >
                {isScan ? 'Slice range' : 'Frame range'}
              </button>
              {/* A scan has no frame rate to reduce. */}
              {!isScan && (
                <button
                  onClick={() => setSampleType('reduced_fps')}
                  aria-pressed={sampleType === 'reduced_fps'}
                  className={`flex-1 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                    sampleType === 'reduced_fps'
                      ? 'border-brand-500 bg-brand-50 text-brand-700'
                      : 'border-slate-200 text-slate-500 hover:bg-slate-50'
                  }`}
                >
                  Reduce fps
                </button>
              )}
              <button
                onClick={() => setSampleType('sampled')}
                aria-pressed={sampleType === 'sampled'}
                className={`flex-1 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                  sampleType === 'sampled'
                    ? 'border-brand-500 bg-brand-50 text-brand-700'
                    : 'border-slate-200 text-slate-500 hover:bg-slate-50'
                }`}
              >
                Sampled
              </button>
            </div>
          </div>
        )}
        {sampleType === 'reduced_fps' && (
          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-reduce-fps`}>
              Frames per second
            </label>
            <input
              id={`${formId}-reduce-fps`}
              type="number"
              className="input"
              min={0.1}
              max={240}
              step={0.5}
              value={samplingFpsText}
              onChange={(e) => setSamplingFpsText(e.target.value)}
              onBlur={() => setSamplingFpsText(String(samplingFps))}
            />
            <p className="text-[0.625rem] text-slate-400">
              {dataset.fps && poolFrames
                ? (() => {
                    const stride = Math.max(1, Math.round(dataset.fps / samplingFps));
                    const kept = Math.floor((poolFrames - 1) / stride) + 1;
                    return stride === 1
                      ? `At or above the video's ${formatFps(dataset.fps)} fps, so it keeps every frame.`
                      : `Keeps every ${ordinal(stride)} frame (${formatFps(dataset.fps / stride)} fps): ${formatNumber(kept)} of ${formatNumber(poolFrames)} frames. Only these frames are in the sample.`;
                  })()
                : 'Keeps one frame in every few, and only those: a video at this frame rate.'}
            </p>
          </div>
        )}
        {sampleType === 'sampled' && (
          <div className="space-y-3">
            <div className="field-stack">
              <span id={`${formId}-selection`} className="field-label">
                Selection
              </span>
              <div className="flex gap-2" role="group" aria-labelledby={`${formId}-selection`}>
                <button
                  onClick={() => setSamplingMode('random')}
                  aria-pressed={samplingMode === 'random'}
                  className={`flex-1 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                    samplingMode === 'random'
                      ? 'border-brand-500 bg-brand-50 text-brand-700'
                      : 'border-slate-200 text-slate-500 hover:bg-slate-50'
                  }`}
                >
                  Random
                </button>
                <button
                  onClick={() => setSamplingMode('even')}
                  aria-pressed={samplingMode === 'even'}
                  className={`flex-1 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                    samplingMode === 'even'
                      ? 'border-brand-500 bg-brand-50 text-brand-700'
                      : 'border-slate-200 text-slate-500 hover:bg-slate-50'
                  }`}
                >
                  Evenly spaced
                </button>
              </div>
            </div>
            <div className="field-stack">
              <label className="field-label" htmlFor={`${formId}-percent`}>
                Percent of {naming.words}
              </label>
              <input
                id={`${formId}-percent`}
                type="number"
                className="input"
                min={0.1}
                max={100}
                step={0.5}
                value={samplingPercentText}
                onChange={(e) => setSamplingPercentText(e.target.value)}
                onBlur={() => setSamplingPercentText(String(samplingPercent))}
              />
              {poolFrames ? (
                <p className="text-[0.625rem] text-slate-400">
                  ~{formatNumber(Math.max(1, Math.round((poolFrames * samplingPercent) / 100)))} of{' '}
                  {naming.count(poolFrames)},{' '}
                  {samplingMode === 'random' ? 'picked at random' : 'evenly spaced'}.
                </p>
              ) : null}
            </div>
          </div>
        )}
        {usesRange && (
          <div className="grid grid-cols-2 gap-3">
            <div className="field-stack">
              <label className="field-label" htmlFor={`${formId}-start`}>
                {isScan ? 'Start slice' : 'Start frame'}
              </label>
              <input
                id={`${formId}-start`}
                type="number"
                className="input"
                min={naming.show(0)}
                step={1}
                max={dataset.frame_count ? naming.show(dataset.frame_count - 1) : undefined}
                value={startFrameText}
                onChange={(e) => setStartFrameText(e.target.value)}
                placeholder={String(naming.show(0))}
                aria-invalid={rangeProblem !== null}
                aria-describedby={rangeProblem ? `${formId}-range-problem` : undefined}
              />
            </div>
            <div className="field-stack">
              <label className="field-label" htmlFor={`${formId}-end`}>
                {isScan ? 'End slice' : 'End frame'}
              </label>
              <input
                id={`${formId}-end`}
                type="number"
                className="input"
                min={naming.show(0)}
                step={1}
                max={dataset.frame_count ? naming.show(dataset.frame_count - 1) : undefined}
                value={endFrameText}
                onChange={(e) => setEndFrameText(e.target.value)}
                placeholder={
                  dataset.frame_count ? String(naming.show(dataset.frame_count - 1)) : 'end'
                }
                aria-invalid={rangeProblem !== null}
                aria-describedby={rangeProblem ? `${formId}-range-problem` : undefined}
              />
            </div>
            {rangeProblem && (
              <p
                id={`${formId}-range-problem`}
                className="col-span-2 text-xs text-red-600"
                role="alert"
              >
                {rangeProblem}
              </p>
            )}
            {dataset.frame_count && (
              <p className="col-span-2 text-[0.625rem] text-slate-400">
                Total {naming.words}: {formatNumber(dataset.frame_count)}
              </p>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
