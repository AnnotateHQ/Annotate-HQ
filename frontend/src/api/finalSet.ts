import api from './client';
import { eventWords } from '@/lib/eventWords';

/** How a final set is built: the annotators' shapes and events are combined,
 *  keeping what more than half of them covered (majority), what all of them
 *  covered (intersection), or what any of them covered (union). */
export type OverlapRule = 'majority' | 'intersection' | 'union';

export interface FinalSet {
  /** The rule it is built with: the sample's own, else the workspace's. */
  rule: OverlapRule;
  /** The sample's own rule; null means the workspace's rule applies. */
  sample_rule: OverlapRule | null;
  workspace_rule: OverlapRule;
  built: boolean;
  built_at: string | null;
  /** The rule the existing set was built with; null when it is not built. */
  built_rule: OverlapRule | null;
  /** The annotators' work (or who the annotators are) has changed since the
   *  set was built, so it needs building again. A change of rule does not make
   *  it stale. */
  stale: boolean;
  final_shapes: number;
  final_events: number;
  final_texts: number;
  /** On how many frames tracked shapes of the final set are not in it yet;
   *  approving asks about them first. */
  tracked_left: number;
  /** The user the final set belongs to (who edits it as their own layer);
   *  null when there is none (not built, or that user's account was deleted). */
  holder_id: string | null;
  holder_name: string | null;
  /** Whose work it is built from: the assigned annotators, with how many
   *  annotations each has on the sample. */
  annotators: { id: string; full_name: string; annotations: number }[];
  /** Shape labels drawn by fewer annotators than the rule needs, so it keeps
   *  none of them: how many drew each, and who did not. */
  short_labels: { label: string; drawn_by: number; missing: string[] }[];
}

/** A summary of what a build did, returned along with the final set. */
export interface BuildResult {
  rule: OverlapRule;
  annotators: number;
  shapes: number;
  events: number;
}

export async function fetchFinalSet(sampleId: string): Promise<FinalSet> {
  const { data } = await api.get<FinalSet>(`/samples/${sampleId}/final`);
  return data;
}

/** Builds the final set. With `rebuild`, it replaces the set that belongs to
 *  the caller; without it, a set built in the meantime by someone else is not
 *  replaced. */
export async function buildFinalSet(
  sampleId: string,
  rebuild = false,
): Promise<FinalSet & { result: BuildResult }> {
  const { data } = await api.post<FinalSet & { result: BuildResult }>(
    `/samples/${sampleId}/final/build`,
    { rebuild },
    // Combining a heavily annotated sample takes seconds; as long as nginx
    // waits.
    { timeout: 600_000 },
  );
  return data;
}

export async function claimFinalSet(sampleId: string): Promise<FinalSet> {
  const { data } = await api.post<FinalSet>(`/samples/${sampleId}/final/claim`);
  return data;
}

export const RULE_NAME: Record<OverlapRule, string> = {
  majority: 'Majority',
  intersection: 'Intersection',
  union: 'Union',
};

const RULE_KEEPING: Record<OverlapRule, string> = {
  majority: 'keeping what more than half the annotators covered',
  intersection: 'keeping only what every annotator covered',
  union: 'keeping everything any annotator covered',
};

/** What each rule keeps, in the words shown wherever the rule is chosen. For
 *  a CT scan the text says "slice marks" instead of "events", a word that CT
 *  screens do not otherwise use. */
export function ruleExplained(rule: OverlapRule, isScan: boolean): string {
  return `Shapes and ${eventWords(isScan).many} are combined, ${RULE_KEEPING[rule]}.`;
}

/**
 * Whether a built final set is empty although its annotators drew something,
 * because nothing reached the rule's threshold. The reviewer is asked before
 * approving such a sample (EMPTY_FINAL_SET_QUESTION).
 */
export function emptyAgainstWork(f: FinalSet): boolean {
  return (
    f.built &&
    f.final_shapes === 0 &&
    f.final_events === 0 &&
    f.final_texts === 0 &&
    f.annotators.some((a) => a.annotations > 0)
  );
}

/** The question asked before approving such a sample. */
export const EMPTY_FINAL_SET_QUESTION =
  "The final set is empty: nothing reached the rule's threshold. Approve anyway?";

/** Why a built final set is out of date, or null when it is not. */
export function staleReason(f: FinalSet): string | null {
  // Only changed work makes a set out of date. A set built with a rule other
  // than the current one keeps that rule, and the panel shows which.
  if (!f.built || !f.stale) return null;
  return "The annotators' work changed after it was built.";
}

/** One line per group of labels the rule cannot keep, because fewer
 *  annotators drew them than it needs: "Liver, Kidney: Chris drew none, so
 *  the intersection of these labels is null.", or "... so the majority (2 of
 *  2) of these labels is null." Only those labels are null, which the line
 *  says. Who did not draw them is named when they are one or two. */
export function shortLabelLines(
  short: FinalSet['short_labels'],
  rule: OverlapRule,
  annotators: number,
): string[] {
  const groups = new Map<string, { labels: string[]; drawnBy: number; missing: string[] }>();
  for (const s of short) {
    const key = `${s.drawn_by}|${s.missing.join('|')}`;
    const g = groups.get(key) ?? { labels: [], drawnBy: s.drawn_by, missing: s.missing };
    g.labels.push(s.label);
    groups.set(key, g);
  }
  // The majority says how many annotators it needs, since with two annotators
  // it needs both, which is not obvious.
  const keeps =
    rule === 'intersection'
      ? 'the intersection'
      : `the majority (${Math.floor(annotators / 2) + 1} of ${annotators})`;
  return [...groups.values()].map(({ labels, drawnBy, missing }) => {
    const who =
      missing.length <= 2
        ? `${missing.join(' and ')} drew none`
        : `drawn by ${drawnBy} of ${annotators} annotators`;
    const these = labels.length === 1 ? 'this label' : 'these labels';
    return `${labels.join(', ')}: ${who}, so ${keeps} of ${these} is null.`;
  });
}
