import { Undo2 } from 'lucide-react';
import type { Adjudication } from '@/api/adjudications';

interface Props {
  /** A recorded rejection, if a reviewer entered one. */
  verdict: Adjudication | undefined;
  /** True once someone has drawn their own corrected version of this one. */
  corrected: boolean;
  disabled: boolean;
  onWithdraw: (adj: Adjudication) => void;
}

/**
 * Shows a decision a reviewer recorded on another user's annotation: a
 * rejection (which can be withdrawn) or a correction the reviewer drew as
 * their own. No new decision is made here, because review builds the final
 * set instead (FinalSetPanel). An annotation without a recorded decision
 * shows nothing.
 */
export default function AdjudicationControls({ verdict, corrected, disabled, onWithdraw }: Props) {
  if (verdict) {
    return (
      <span className="flex items-center gap-1 shrink-0">
        <span
          className="inline-flex items-center rounded border border-red-200 bg-red-50 px-1 text-[0.625rem] font-medium text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-300"
          title={verdict.note ?? undefined}
        >
          Rejected{verdict.reviewer_name ? ` · ${verdict.reviewer_name}` : ''}
        </span>
        <button
          onClick={(e) => {
            e.stopPropagation();
            onWithdraw(verdict);
          }}
          disabled={disabled}
          className="p-0.5 text-slate-400 hover:text-slate-700 disabled:opacity-40 dark:hover:text-slate-100"
          title="Withdraw this rejection"
          aria-label="Withdraw this rejection"
        >
          <Undo2 size={11} />
        </button>
      </span>
    );
  }

  if (corrected) {
    return (
      <span className="inline-flex shrink-0 items-center rounded border border-sky-200 bg-sky-50 px-1 text-[0.625rem] font-medium text-sky-700 dark:border-sky-800 dark:bg-sky-950 dark:text-sky-300">
        Corrected
      </span>
    );
  }

  return null;
}
