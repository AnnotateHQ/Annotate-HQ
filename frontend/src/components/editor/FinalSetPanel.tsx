import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Layers, RefreshCw } from 'lucide-react';
import {
  buildFinalSet,
  claimFinalSet,
  fetchFinalSet,
  RULE_NAME,
  ruleExplained,
  shortLabelLines,
  staleReason,
  type BuildResult,
  type FinalSet,
  type OverlapRule,
} from '../../api/finalSet';
import { updateSample } from '../../api/samples';
import { useEditorUIStore } from '../../stores/editor';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { useIsScan } from '../../stores/editor/scanStore';
import { eventWords } from '../../lib/eventWords';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';
import ConfirmDialog from '../ui/ConfirmDialog';
import { checkboxKeysBack } from '../../hooks/editor/keysBackAfterPick';

interface Props {
  sampleId: string;
  /** The sample's status: an approved sample's final set is fixed. */
  sampleStatus: string;
  /** May change the rule this sample's final set is built by (managers). */
  canManage: boolean;
  /** Runs a change to the final set on the server: saves this page's work
   *  first, and loads the annotations again after. Resolves to whether it ran. */
  onAction: (run: () => Promise<FinalSet>) => Promise<boolean>;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** What each rule keeps, in the words used to explain an empty set. */
const RULE_KEEPS: Record<OverlapRule, string> = {
  majority: 'keeps what more than half the annotators covered',
  intersection: 'keeps only what every annotator covered',
  union: 'keeps everything any annotator covered',
};

/**
 * The final set of this sample, built from its annotators' work.
 *
 * Built from the assigned annotators' work by a rule (majority, intersection
 * or union): their shapes and events are combined, keeping what enough of
 * them covered. Once built, the final set is what the canvas shows (the
 * annotators' own work can be shown next to it), and the reviewer who owns
 * it adjusts it by hand, like anything they drew, before approving the
 * sample.
 */
export default function FinalSetPanel({ sampleId, sampleStatus, canManage, onAction }: Props) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const currentUserId = useAuthStore((s) => s.user?.id);
  const showRaters = useEditorUIStore((s) => s.finalShowsRaters);
  const setShowRaters = useEditorUIStore((s) => s.setFinalShowsRaters);
  // A CT scan's events are its slice marks.
  const isScan = useIsScan();
  const words = eventWords(isScan);
  const [busy, setBusy] = useState(false);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  // Building again removes the objects tracked in the final set, so the
  // confirm says so when there are any.
  const trackedInSet = useTrackingStore((s) => s.objects.some((o) => o.is_final));
  // The rule is fetched from the server again when the Rebuild confirm opens,
  // because a manager may have changed the workspace's (or this sample's)
  // rule since the tab loaded it, and the confirm must name the rule the
  // build will use.
  const [checkingRule, setCheckingRule] = useState(false);
  // A rule of the sample's own, waiting for the manager to confirm it: the
  // workspace's rule is the one review uses unless a sample is given its own.
  const [askRule, setAskRule] = useState<OverlapRule | null>(null);

  const {
    data: finalSet,
    isLoading,
    isError,
    refetch,
    isRefetchError,
  } = useQuery({
    queryKey: ['final-set', sampleId],
    queryFn: () => fetchFinalSet(sampleId),
  });

  const run = async (change: () => Promise<FinalSet>) => {
    setBusy(true);
    try {
      return await onAction(change);
    } finally {
      setBusy(false);
    }
  };

  const build = async (rebuild: boolean) => {
    const out: { result?: BuildResult } = {};
    const done = await run(async () => {
      const made = await buildFinalSet(sampleId, rebuild);
      out.result = made.result;
      return made;
    });
    const result = out.result;
    if (done && result) {
      // Show the set that was just built, without the annotators' layers.
      setShowRaters(false);
      toast(
        'success',
        `Final set built (${RULE_NAME[result.rule]}): ${plural(result.shapes, 'shape', 'shapes')}, ` +
          `${plural(result.events, words.one, words.many)}.`,
      );
    }
  };

  const openRebuild = async () => {
    setConfirmRebuild(true);
    setCheckingRule(true);
    try {
      await refetch();
    } finally {
      setCheckingRule(false);
    }
  };

  // If loading failed, fetch again as soon as the browser is back online.
  useEffect(() => {
    if (!isError) return;
    const again = () => void refetch();
    window.addEventListener('online', again);
    return () => window.removeEventListener('online', again);
  }, [isError, refetch]);

  // A failed refresh keeps showing the set it had (and, while the confirm is
  // open, the rule it knew; the confirm then says the rule could not be
  // checked). The panel shows the failure only when there is nothing to show.
  if (isError && !finalSet) {
    return (
      <div className="p-3 space-y-2 text-xs text-gray-600 dark:text-gray-300">
        <p>The final set could not be loaded.</p>
        <button
          className="rounded border border-gray-300 dark:border-slate-600 px-2 py-1 hover:bg-gray-50 dark:hover:bg-gray-700"
          onClick={() => void refetch()}
        >
          Try again
        </button>
      </div>
    );
  }
  if (isLoading || !finalSet) {
    return (
      <div className="p-3 text-xs text-gray-500 dark:text-gray-400">Loading the final set…</div>
    );
  }

  const frozen = sampleStatus === 'approved';
  const holder = finalSet.holder_id;
  const mine = !!holder && holder === currentUserId;
  // Only the reviewer who owns the set may change it, and only while the
  // sample is not approved.
  const canChange = mine && !frozen;
  const idle = finalSet.annotators.filter((a) => a.annotations === 0);
  // Labels the rule keeps none of, because too few annotators drew them. An
  // annotator who drew nothing at all is named in the note above instead.
  const short = shortLabelLines(
    finalSet.short_labels
      .map((s) => ({
        ...s,
        missing: s.missing.filter((name) => !idle.some((a) => a.full_name === name)),
      }))
      .filter((s) => s.missing.length > 0),
    finalSet.rule,
    finalSet.annotators.length,
  );

  const shortNote = short.length > 0 && (
    <p className="whitespace-pre-line rounded border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 px-2 py-1.5 text-amber-800 dark:text-amber-200">
      {short.join('\n')}
    </p>
  );

  const changeRule = async (value: OverlapRule | '') => {
    try {
      await updateSample(sampleId, { overlap_rule: value === '' ? null : value });
      await queryClient.invalidateQueries({ queryKey: ['final-set', sampleId] });
      toast(
        'success',
        finalSet.built ? 'Rule changed. Rebuild the final set to apply it.' : 'Rule changed.',
      );
    } catch (err) {
      toast('error', extractErrorMessage(err, 'The rule could not be changed'), { cause: err });
    }
  };

  return (
    <div className="p-3 space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 font-medium text-gray-800 dark:text-gray-100">
          <Layers size={14} className="text-purple-600 dark:text-purple-300" /> Final set
        </div>
        {finalSet.built && (
          <button
            className="inline-flex items-center gap-1 rounded border border-gray-300 dark:border-slate-600 px-1.5 py-0.5 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
            onClick={() => void openRebuild()}
            disabled={busy || frozen || (!!holder && !mine)}
            title={
              frozen
                ? 'The sample is approved: its final set is fixed'
                : holder && !mine
                  ? 'Take the final set over first'
                  : "Build the final set again from the annotators' work"
            }
          >
            <RefreshCw size={12} /> Rebuild
          </button>
        )}
      </div>

      {isRefetchError && !confirmRebuild && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 rounded border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 px-2 py-1.5 text-amber-800 dark:text-amber-200"
        >
          <span className="min-w-0 flex-1">
            The final set could not be refreshed, so what is shown here may be out of date.
          </span>
          <button
            className="rounded border border-amber-300 dark:border-amber-700 bg-white dark:bg-gray-900 px-1.5 py-0.5 hover:bg-amber-100 dark:hover:bg-amber-900"
            onClick={() => void refetch()}
          >
            Try again
          </button>
        </div>
      )}

      {/* The rule, and where it comes from. */}
      <div className="rounded border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-gray-900 px-2 py-1.5 space-y-1">
        <div className="text-gray-700 dark:text-gray-200">
          Rule: <span className="font-semibold">{RULE_NAME[finalSet.rule]}</span>{' '}
          <span className="text-gray-500 dark:text-gray-400">
            {finalSet.sample_rule
              ? `(this sample's own; the workspace uses ${RULE_NAME[finalSet.workspace_rule]})`
              : "(the workspace's)"}
          </span>
        </div>
        <p className="text-gray-500 dark:text-gray-400">{ruleExplained(finalSet.rule, isScan)}</p>
        {canManage && (
          <select
            className="block w-full rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-gray-950 dark:[color-scheme:dark] px-1.5 py-1 text-xs"
            value={finalSet.sample_rule ?? ''}
            onChange={(e) => {
              const value = e.target.value as OverlapRule | '';
              if (value === '') void changeRule(value);
              else setAskRule(value);
            }}
            disabled={frozen}
            aria-label="Rule for this sample"
          >
            <option value="">
              The workspace&apos;s rule ({RULE_NAME[finalSet.workspace_rule]})
            </option>
            {(Object.keys(RULE_NAME) as OverlapRule[]).map((r) => (
              <option key={r} value={r}>
                {RULE_NAME[r]}, for this sample only
              </option>
            ))}
          </select>
        )}
      </div>

      {!finalSet.built ? (
        <div className="space-y-2">
          {finalSet.annotators.length === 0 ? (
            <p className="rounded border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 px-2 py-1.5 text-amber-800 dark:text-amber-200">
              Nobody is assigned to annotate this sample yet, so there is nothing to build from.
            </p>
          ) : (
            <p className="text-gray-600 dark:text-gray-300">
              Built from the work of{' '}
              {finalSet.annotators.map((a) => `${a.full_name} (${a.annotations})`).join(', ')}. Once
              built, the canvas shows the final set; you can then adjust it by hand.
            </p>
          )}
          {idle.length > 0 && finalSet.annotators.length > 0 && (
            <p className="rounded border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 px-2 py-1.5 text-amber-800 dark:text-amber-200">
              {idle.map((a) => a.full_name).join(', ')} {idle.length === 1 ? "hasn't" : "haven't"}{' '}
              drawn anything on this sample yet. The build counts that as nothing found.
            </p>
          )}
          {finalSet.annotators.length > 0 && shortNote}
          <button
            className="w-full rounded bg-purple-600 px-2 py-1.5 font-medium text-white hover:bg-purple-500 disabled:opacity-50"
            disabled={busy || frozen || finalSet.annotators.length === 0}
            onClick={() => void build(false)}
          >
            {busy ? 'Building…' : 'Build the final set'}
          </button>
        </div>
      ) : (
        <>
          <div className="text-sm text-gray-800 dark:text-gray-100">
            In the final set: {plural(finalSet.final_shapes, 'shape', 'shapes')},{' '}
            {plural(finalSet.final_events, words.one, words.many)},{' '}
            {plural(finalSet.final_texts, 'text', 'texts')}
          </div>
          {shortNote}
          {/* When the set is empty, explain why: the rule kept nothing. */}
          {finalSet.final_shapes === 0 &&
            finalSet.final_events === 0 &&
            finalSet.final_texts === 0 && (
              <p className="rounded border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 px-2 py-1.5 text-amber-800 dark:text-amber-200">
                It is empty: nothing the annotators drew reached its threshold when it was built (
                {RULE_NAME[finalSet.built_rule ?? finalSet.rule]}{' '}
                {RULE_KEEPS[finalSet.built_rule ?? finalSet.rule]}). Show the annotators&apos; work
                below to compare it.
              </p>
            )}
          {/* A set keeps the rule it was built with: a change of rule is noted
              here and does not make the set out of date. */}
          {finalSet.built_rule && (
            <p className="text-gray-600 dark:text-gray-300">
              Built by &quot;{RULE_NAME[finalSet.built_rule]}&quot;.
              {finalSet.built_rule !== finalSet.rule &&
                (frozen
                  ? ` The rule is now "${RULE_NAME[finalSet.rule]}"; this approved set stays as it was built.`
                  : ` The rule is now "${RULE_NAME[finalSet.rule]}": build it again to use it.`)}
            </p>
          )}

          {/* After a click the box gives the keyboard back to the editor, so it
              does not take the editor's keys (E, End). */}
          <label
            className="flex items-start gap-2 rounded border border-purple-200 dark:border-purple-800 bg-purple-50/60 dark:bg-purple-950/40 px-2 py-1.5 text-gray-700 dark:text-gray-200"
            {...checkboxKeysBack}
          >
            <input
              type="checkbox"
              className="mt-0.5"
              checked={showRaters}
              onChange={(e) => setShowRaters(e.target.checked)}
            />
            <span>
              Show the annotators&apos; work
              <span className="block text-[0.6875rem] text-gray-500 dark:text-gray-400">
                {showRaters
                  ? `Their shapes and ${words.many} show beside the final set.`
                  : 'Off: the canvas shows the final set alone.'}
              </span>
            </span>
          </label>

          {finalSet.stale && !frozen && (
            <div
              role="status"
              className="rounded border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 px-2 py-1.5 text-amber-800 dark:text-amber-200"
            >
              {staleReason(finalSet)} The sample can&apos;t be approved with it. Rebuild it first;
              your edits to it will be replaced.
            </div>
          )}

          {frozen ? (
            <div className="rounded border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-gray-900 px-2 py-1.5 text-gray-700 dark:text-gray-200">
              The sample is approved, so its final set is fixed. To change it, use Re-open Review in
              the Sample panel.
            </div>
          ) : !mine ? (
            <div className="rounded border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 px-2 py-1.5 text-amber-800 dark:text-amber-200">
              {holder
                ? `${finalSet.holder_name ?? 'Another reviewer'} has the final set, so it is read-only for you. `
                : 'Nobody has the final set now. '}
              <button
                className="font-medium underline disabled:opacity-50"
                disabled={busy}
                onClick={() => void run(() => claimFinalSet(sampleId))}
              >
                Take it over
              </button>
              {holder
                ? ` (${finalSet.holder_name ?? 'they'} then can't change it).`
                : ' to change it.'}
            </div>
          ) : (
            <p className="text-gray-600 dark:text-gray-300">
              You can edit these shapes on the canvas. Anything you draw now is added to the final
              set.
              {sampleStatus === 'review' && !finalSet.stale
                ? ' When it looks right, approve the sample (Sample → Approve).'
                : ''}
            </p>
          )}
          {canChange || frozen ? null : (
            <p className="text-[0.6875rem] text-gray-500 dark:text-gray-400">
              What you draw goes into your own layer, not the final set.
            </p>
          )}
        </>
      )}

      <ConfirmDialog
        open={confirmRebuild}
        onClose={() => setConfirmRebuild(false)}
        onConfirm={() => {
          setConfirmRebuild(false);
          void build(true);
        }}
        title="Rebuild the final set"
        message={
          checkingRule
            ? 'Checking which rule the final set is built by…'
            : `The final set is built again from the annotators' work, by "${RULE_NAME[finalSet.rule]}"` +
              `${isRefetchError ? ' (the rule could not be checked just now: the server uses its current one)' : ''}. ` +
              'Your edits to it are replaced.' +
              (trackedInSet ? ' The objects tracked in it are removed.' : '')
        }
        confirmLabel="Rebuild"
        confirmDisabled={checkingRule}
        danger
      />
      <ConfirmDialog
        open={askRule !== null}
        onClose={() => setAskRule(null)}
        onConfirm={() => {
          if (askRule) void changeRule(askRule);
          setAskRule(null);
        }}
        title="Change the rule for this sample"
        message={
          askRule
            ? `The workspace's rule is "${RULE_NAME[finalSet.workspace_rule]}". ` +
              `This sample will be built by "${RULE_NAME[askRule]}" instead.`
            : ''
        }
        confirmLabel="Change the rule"
      />
    </div>
  );
}
