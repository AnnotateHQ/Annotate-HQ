import type { FinetuneEvaluation } from '../api/ai';
import { frameNaming } from './frameNaming';

export type VerdictTone = 'good' | 'neutral' | 'bad' | 'none';

export interface VerdictBadge {
  tone: VerdictTone;
  /** Short chip text next to the model name (empty when there's no verdict). */
  label: string;
  /** One-line detail: which test, and the base-vs-fine-tuned IoU. */
  detail: string;
  /** True when pairing this model should warn first (it didn't beat base). */
  needsConfirm: boolean;
  /** Tested on too few test frames to judge. `detail` is then a full
   *  sentence, and no verdict is given. */
  tooFew: boolean;
}

const NONE: VerdictBadge = {
  tone: 'none',
  label: '',
  detail: '',
  needsConfirm: false,
  tooFew: false,
};

/** With fewer test frames than this, the comparison with base SAM2 means
 *  nothing (a verdict such as "No gain vs base, won 0/1" would rest on a
 *  single frame). The AI service uses the same number for its verdict
 *  (MIN_FRAMES_TO_JUDGE in finetune_eval.py); models it tested before that
 *  can still carry a verdict on fewer frames, so the check stays here too. */
const FRAMES_TO_JUDGE = 5;

/** Tailwind classes for each verdict tone (chip next to a model name). */
export const VERDICT_CHIP: Record<Exclude<VerdictTone, 'none'>, string> = {
  good: 'text-emerald-700 bg-emerald-100',
  neutral: 'text-amber-700 bg-amber-100',
  bad: 'text-red-700 bg-red-100',
};

/**
 * Turns a model's evaluation into a compact badge for the model list.
 *
 * Mirrors the service's verdict: propagation decides when a clip was set
 * aside, otherwise the prompted test decides. `needsConfirm` makes the Pair
 * action ask first, so a user cannot activate, without a warning, a model that
 * base SAM2 matches or beats.
 */
export function verdictBadge(ev: FinetuneEvaluation | null | undefined): VerdictBadge {
  if (!ev || !ev.verdict) return NONE;
  const primary = ev.propagation ?? ev.prompted;
  if (!primary) return NONE;

  if (primary.frames < FRAMES_TO_JUDGE) {
    return {
      tone: 'neutral',
      label: 'Too few to tell',
      detail:
        `Checked on ${frameNaming().count(primary.frames)} only: too few to tell whether it ` +
        'beats the base model',
      // The model is not known to beat the base model, so pairing asks first,
      // as for a model that did not beat it.
      needsConfirm: true,
      tooFew: true,
    };
  }
  const test = ev.verdict.primary_test === 'propagation' ? 'propagation' : 'prompted';
  const deltaPct = primary.delta * 100;
  const sign = deltaPct >= 0 ? '+' : '';
  const detail =
    `${test}: fine-tuned ${primary.finetuned_iou.toFixed(3)} vs ` +
    `base ${primary.base_iou.toFixed(3)} IoU (${sign}${deltaPct.toFixed(1)} pts, ` +
    `won ${primary.wins}/${primary.frames})`;

  if (ev.verdict.beats_base) {
    return {
      tone: 'good',
      label: `Beats base ${sign}${deltaPct.toFixed(1)}%`,
      detail,
      needsConfirm: false,
      tooFew: false,
    };
  }
  const margin = ev.verdict.min_delta ?? 0.01;
  const worse = primary.delta <= -margin;
  // Better on average but not on most frames (a few frames raise the mean).
  const mixed = primary.delta >= margin;
  return {
    tone: worse ? 'bad' : 'neutral',
    label: worse ? 'Base is better' : mixed ? 'Mixed vs base' : 'No gain vs base',
    detail,
    needsConfirm: true,
    tooFew: false,
  };
}

/**
 * Whether a model trained here was never tested against base SAM2: trained on
 * one video with fewer than 5 examples, nothing is kept aside for the test.
 * Like a model that did not beat base SAM2, it asks before it is paired or
 * chosen. An uploaded model was not trained here and is not asked about.
 */
export function wasNotTested(m: {
  uploaded?: boolean;
  evaluation?: FinetuneEvaluation | null;
}): boolean {
  return !m.uploaded && verdictBadge(m.evaluation).tone === 'none';
}

/** Said when pairing or choosing a model that was never tested. */
export const NOT_TESTED_TEXT = 'Nothing was kept aside to test this model against base SAM2.';

/**
 * What is said when a training ends, from the AI service's headline: a
 * success when the model beats the base model, a warning otherwise, or null
 * when there is no headline. Checked on too few frames, the headline's claim
 * is not made: the message says, as the model's badge does, that it is too
 * few to tell.
 */
export function verdictMessage(
  ev: FinetuneEvaluation | null | undefined,
): { tone: 'success' | 'warning'; text: string } | null {
  const headline = ev?.verdict?.headline;
  if (!ev || !headline) return null;
  const badge = verdictBadge(ev);
  if (badge.tooFew) return { tone: 'warning', text: `Model trained. ${badge.detail}.` };
  return { tone: ev.verdict.beats_base ? 'success' : 'warning', text: headline };
}
