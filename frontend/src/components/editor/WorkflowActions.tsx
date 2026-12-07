import type { AnnotatorProgress } from '@/lib/annotatorProgress';
import { STATUS, type SampleStatus } from '@/lib/status';

interface Props {
  status: SampleStatus;
  isAnnotator: boolean;
  isReviewer: boolean;
  pending: boolean;
  onTransition: (status: 'in_progress' | 'completed' | 'review' | 'approved') => void;
  /** Embedded in a panel (e.g. the sample details modal): no header divider/label. */
  embedded?: boolean;
  /** Why Approve is disabled (for example, the final set is out of date), if it is. */
  approveBlocked?: string | null;
  /** The annotators' progress on the sample: each marks their own part
   *  complete, and the sample is completed once all of them have. */
  progress?: AnnotatorProgress;
  /** Whether the user may send an approved sample back to review, as on the
   *  dataset page: true for a reviewer of the sample, or a manager not
   *  annotating it. */
  mayReopenReview?: boolean;
}

/** Role-aware status-transition buttons (start / complete / review / approve / request changes). */
export default function WorkflowActions({
  status,
  isAnnotator,
  isReviewer,
  pending,
  onTransition,
  embedded = false,
  approveBlocked = null,
  progress,
  mayReopenReview = false,
}: Props) {
  if (!isAnnotator && !isReviewer && !mayReopenReview) return null;
  const waiting = progress ? progress.total - progress.done : 0;
  const othersWaiting = progress ? waiting - (progress.mineDone ? 0 : 1) : 0;
  return (
    <>
      {!embedded && <div className="w-px h-5 bg-[#cbd5e1] dark:bg-slate-700 mx-1" />}
      <div className="flex items-center gap-1.5">
        {!embedded && (
          <span className="text-[0.625rem] uppercase tracking-wide text-gray-400 dark:text-gray-500">
            {STATUS[status].label}
          </span>
        )}
        {isAnnotator && status === 'pending' && (
          <button
            onClick={() => onTransition('in_progress')}
            disabled={pending}
            className="px-2.5 py-1 rounded text-xs font-medium bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-50"
          >
            Start Working
          </button>
        )}
        {isAnnotator && status === 'in_progress' && !progress?.mineDone && (
          <button
            onClick={() => onTransition('completed')}
            disabled={pending}
            className="px-2.5 py-1 rounded text-xs font-medium bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50"
            title="Mark your part complete. The sample is complete once every annotator has."
          >
            Mark Complete
          </button>
        )}
        {/* An annotator can take back their Mark Complete until the review
            starts, even once every annotator is done. */}
        {isAnnotator &&
          (status === 'in_progress' || status === 'completed') &&
          progress?.mineDone && (
            <>
              <span className="text-xs text-gray-600 dark:text-gray-300">
                {status === 'completed'
                  ? 'Every annotator marked their part complete. Waiting for the review to start.'
                  : `Your part is complete. Waiting for ${othersWaiting} other annotator${othersWaiting === 1 ? '' : 's'}.`}
              </span>
              <button
                onClick={() => onTransition('in_progress')}
                disabled={pending}
                className="px-2 py-1 rounded text-xs font-medium bg-white dark:bg-gray-800 border border-gray-300 dark:border-slate-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
                title="Take back your Mark Complete to keep working"
              >
                Not finished
              </button>
            </>
          )}
        {isReviewer && status === 'in_progress' && progress && progress.total > 0 && (
          <span className="text-xs text-gray-600 dark:text-gray-300">
            {progress.done} of {progress.total} annotators marked complete
          </span>
        )}
        {isReviewer && status === 'completed' && (
          <button
            onClick={() => onTransition('review')}
            disabled={pending}
            className="px-2.5 py-1 rounded text-xs font-medium bg-purple-600 text-white hover:bg-purple-500 disabled:opacity-50"
          >
            Start Review
          </button>
        )}
        {isReviewer && status === 'review' && (
          <>
            <button
              onClick={() => onTransition('approved')}
              disabled={pending || !!approveBlocked}
              className="px-2.5 py-1 rounded text-xs font-medium bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-50"
              title={approveBlocked ?? undefined}
            >
              Approve
            </button>
            <button
              onClick={() => onTransition('in_progress')}
              disabled={pending}
              className="px-2.5 py-1 rounded text-xs font-medium bg-white dark:bg-gray-800 border border-amber-400 text-amber-600 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950 disabled:opacity-50"
              title="Send back to the annotator for changes"
            >
              Request Changes
            </button>
          </>
        )}
        {/* Offered in the same cases as on the dataset page. */}
        {mayReopenReview && status === 'approved' && (
          <button
            onClick={() => onTransition('review')}
            disabled={pending}
            className="px-2.5 py-1 rounded text-xs font-medium bg-purple-600 text-white hover:bg-purple-500 disabled:opacity-50"
          >
            Re-open Review
          </button>
        )}
      </div>
      {isReviewer && status === 'review' && approveBlocked && (
        <p className="mt-1 text-[0.6875rem] text-gray-500 dark:text-gray-400">{approveBlocked}</p>
      )}
    </>
  );
}
