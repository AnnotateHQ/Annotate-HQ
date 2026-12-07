import { useState } from 'react';
import { CircleStop, Save } from 'lucide-react';
import { cancelDetectorTraining, cancelFinetune, finishTraining } from '../../api/ai';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useToastStore } from '@/stores/toastStore';
import { useTrainingStopStore } from '@/stores/trainingStopStore';
import { extractErrorMessage } from '@/lib/apiErrors';

/** True when the request is refused for now (409: not training, or no epoch has ended yet).
 *  Such a refusal is shown as a warning, not a failure. */
const refusedNow = (err: unknown) => (err as { status?: unknown } | null)?.status === 409;

interface Props {
  kind: 'sam2' | 'detector';
  jobId: string;
  workspaceId: string;
  /** True when the server reports that the training is being stopped to keep its best epoch. */
  finishing?: boolean;
  /** Used instead of calling the AI service directly, by a view that tracks the training
   *  itself (useYoloTraining). */
  keep?: () => Promise<void>;
  stop?: () => Promise<void>;
}

/**
 * Two ways to stop a training: keep the best epoch so far (scored and saved as if training had
 * finished), or save nothing.
 */
export default function StopTrainingButtons({
  kind,
  jobId,
  workspaceId,
  finishing = false,
  keep,
  stop,
}: Props) {
  const toast = useToastStore((s) => s.add);
  const [busy, setBusy] = useState<'keep' | 'stop' | null>(null);
  const [asking, setAsking] = useState(false);
  const run = async (what: 'keep' | 'stop') => {
    setBusy(what);
    useTrainingStopStore.getState().ask(jobId);
    try {
      if (what === 'keep') {
        await (keep ? keep() : finishTraining(kind, jobId, workspaceId));
      } else {
        await (stop
          ? stop()
          : kind === 'detector'
            ? cancelDetectorTraining(jobId, workspaceId)
            : cancelFinetune(jobId, workspaceId));
      }
      setAsking(false);
    } catch (err) {
      setBusy(null);
      useTrainingStopStore.getState().withdraw(jobId);
      toast(
        refusedNow(err) ? 'warning' : 'error',
        extractErrorMessage(err, 'The training could not be stopped.'),
        { cause: err },
      );
    }
  };
  const keeping = finishing || busy === 'keep';
  const button =
    'flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium disabled:opacity-50';
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        onClick={() => void run('keep')}
        disabled={busy !== null || finishing}
        className={`${button} border-brand-300 bg-white dark:bg-gray-800 text-brand-700 dark:text-brand-200 hover:bg-brand-50 dark:hover:bg-brand-900`}
      >
        <Save size={13} /> {keeping ? 'Keeping the best so far…' : 'Stop and keep the best so far'}
      </button>
      <button
        onClick={() => setAsking(true)}
        disabled={busy !== null || finishing}
        className={`${button} border-slate-300 dark:border-slate-600 bg-white dark:bg-gray-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-gray-700`}
      >
        <CircleStop size={13} /> {busy === 'stop' ? 'Stopping…' : 'Stop without saving'}
      </button>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={() => void run('stop')}
        title="Stop without saving?"
        message="Nothing is saved from this training. To keep what it has learned so far, use Stop and keep the best so far."
        confirmLabel="Stop training"
        danger
        loading={busy === 'stop'}
      />
    </div>
  );
}
