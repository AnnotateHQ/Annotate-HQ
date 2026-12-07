import { useId, useState } from 'react';
import { Check, Layers, Loader2, X } from 'lucide-react';
import type { Label } from '../../api/labels';
import { useWorkspaceFinetune } from '../../hooks/useWorkspaceFinetune';
import { useYoloTraining } from '../../hooks/useYoloTraining';
import { useWorkspaceYoloForm } from '../../hooks/useWorkspaceYoloForm';
import { useWorkspaceSam2Form } from '../../hooks/useWorkspaceSam2Form';
import { useTrainingLeft } from '../../hooks/useTimeLeft';
import { TRAIN_KINDS, TRAIN_KIND_HELP, type TrainKind } from '../../lib/yoloTraining';
import { sam2Curves, trainingLeft } from '../../lib/trainingCurves';
import WorkspaceYoloFields from '../dashboard/WorkspaceYoloFields';
import WorkspaceSam2Fields from '../dashboard/WorkspaceSam2Fields';
import YoloProgress from './YoloProgress';
import TrainingNow from './TrainingNow';
import StopTrainingButtons from './StopTrainingButtons';
import TrainingCurves from './TrainingCurves';

interface Props {
  workspaceId: string;
  /** The workspace's shape labels. */
  shapeLabels: Label[];
  /** Whether the window is on screen. It stays mounted while hidden, so a training keeps its
   *  progress when another window is opened. */
  visible: boolean;
  /** Called when a SAM2 training has saved its model. */
  onTrained: () => void;
}

/**
 * Trains a SAM2 model or a YOLOX detector on the workspace's annotations, choosing which samples
 * across the workspace to include. One training runs at a time.
 */
export default function TrainModelPanel({ workspaceId, shapeLabels, visible, onTrained }: Props) {
  const formId = useId();
  const wf = useWorkspaceFinetune(workspaceId, onTrained);
  const wfLeft = useTrainingLeft(wf.phase === 'training' ? wf.progress : null, wf.job);
  // Per-epoch training curves, with the kept epoch marked.
  const wfCurves = wf.phase === 'training' || wf.phase === 'done' ? sam2Curves(wf.job) : null;
  // Whether to train SAM2 or YOLO. It can be changed only while neither training is running or
  // showing its result.
  const [trainKind, setTrainKind] = useState<TrainKind>('sam2');
  const yolo = useYoloTraining(workspaceId);
  const idle = wf.phase === 'idle' && yolo.phase === 'idle';
  const sam2Form = useWorkspaceSam2Form({
    workspaceId,
    shapeLabels,
    open: visible,
    active: visible && wf.phase === 'idle' && trainKind === 'sam2',
    training: wf,
  });
  const yoloForm = useWorkspaceYoloForm({
    workspaceId,
    shapeLabels,
    defaultLabelId: sam2Form.label?.id ?? '',
    active: visible && trainKind === 'yolo' && idle,
    training: yolo,
  });

  // A training under way or showing its result, else the kind chosen.
  const kind: TrainKind = yolo.phase !== 'idle' ? 'yolo' : wf.phase !== 'idle' ? 'sam2' : trainKind;

  const finished = !idle && !wf.busy && !yolo.busy;
  const again = () => {
    wf.reset();
    sam2Form.clear();
    yolo.reset();
    yoloForm.clear();
  };

  const kindField = (
    <>
      {/* A training already running, wherever it was started (one runs at a time). */}
      <TrainingNow workspaceId={workspaceId} />
      <div className="field-stack">
        <label className="field-label" htmlFor={`${formId}-kind`}>
          What to train
        </label>
        <select
          id={`${formId}-kind`}
          value={trainKind}
          onChange={(e) => setTrainKind(e.target.value as TrainKind)}
          className="input"
        >
          {TRAIN_KINDS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <p className="text-[0.6875rem] text-slate-400">{TRAIN_KIND_HELP[trainKind]}</p>
      </div>
    </>
  );

  return (
    <section className="page-section max-w-2xl overflow-hidden" aria-label="Train a model">
      <div className="page-section-header band">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500">
          <Layers size={12} className="text-brand-500" />
          {kind === 'yolo' ? 'Train a detector' : 'Train a fine-tuned model'}
        </h3>
      </div>
      <div className="px-5 py-4">
        {shapeLabels.length === 0 ? (
          <p className="text-sm text-slate-500">No shape labels yet.</p>
        ) : idle && trainKind === 'yolo' ? (
          <div className="space-y-4">
            {kindField}
            <WorkspaceYoloFields form={yoloForm} shapeLabels={shapeLabels} formId={formId} />
          </div>
        ) : yolo.phase !== 'idle' ? (
          <YoloProgress training={yolo} stacked />
        ) : wf.phase === 'idle' ? (
          <div className="space-y-4">
            {kindField}
            <WorkspaceSam2Fields form={sam2Form} shapeLabels={shapeLabels} formId={formId} />
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-sm text-slate-600">
              {wf.phase === 'error' ? (
                <X size={15} className="text-red-600" />
              ) : wf.phase === 'done' ? (
                <Check size={15} className="text-brand-600" />
              ) : (
                <Loader2 size={15} className="animate-spin text-brand-600" />
              )}
              <span>{wf.message}</span>
            </div>
            {wf.phase !== 'error' && (
              <div className="h-1.5 w-full overflow-hidden rounded bg-slate-100">
                <div
                  className="h-full bg-brand-500 transition-all"
                  style={{ width: `${Math.round(wf.progress * 100)}%` }}
                />
              </div>
            )}
            {wf.job && wf.phase === 'training' && (
              <div className="text-xs text-slate-400">
                {wfLeft != null && `${trainingLeft(wfLeft, wf.job.patience != null)} · `}
                step {wf.job.step ?? 0}/{wf.job.total_steps ?? '?'} · IoU {wf.job.iou ?? '–'}
                {wf.job.best_iou != null && ` · best ${wf.job.best_iou}`}
              </div>
            )}
            {wfCurves && <TrainingCurves {...wfCurves} stacked />}
            {wf.job && wf.phase === 'training' && (
              <StopTrainingButtons
                kind="sam2"
                jobId={wf.job.job_id}
                workspaceId={workspaceId}
                finishing={!!wf.job.finishing}
              />
            )}
          </div>
        )}
      </div>
      {shapeLabels.length > 0 && (idle || finished) && (
        <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
          {finished ? (
            <button className="btn-secondary" onClick={again}>
              Train another
            </button>
          ) : trainKind === 'yolo' ? (
            <button
              className="btn-primary"
              // canStart is false while the sample list is fetched again, because the list may
              // change under the person's choice.
              disabled={!yoloForm.canStart}
              onClick={yoloForm.start}
            >
              Start training
            </button>
          ) : (
            <button className="btn-primary" disabled={!sam2Form.canStart} onClick={sam2Form.start}>
              Start training
            </button>
          )}
        </div>
      )}
    </section>
  );
}
