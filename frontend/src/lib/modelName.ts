import { formatNumber } from './formatNumber';

/**
 * The name suggested for a model being trained (a SAM2 model or a detector). It
 * gives what the model learns, from where, who trained it and when, for example
 * "Suction tool · Cholec80 · Case 4 · Alex Kim · 7 Nov 15:42", so that several
 * models of the same label can be told apart.
 */

/** The longest model name the server accepts. */
const MAX_NAME = 100;
/** The longest a single part may be, so that no part fills the whole name. */
const MAX_PART = 32;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "7 Nov 15:42", in the browser's time zone. */
export function shortWhen(at: Date): string {
  const hh = String(at.getHours()).padStart(2, '0');
  const mm = String(at.getMinutes()).padStart(2, '0');
  return `${at.getDate()} ${MONTHS[at.getMonth()]} ${hh}:${mm}`;
}

function cut(part: string): string {
  const clean = part.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_PART ? `${clean.slice(0, MAX_PART - 1)}…` : clean;
}

/** One sample's names, or how many there are: "Cholec80 · Case 4", "Cholec80 ·
 *  3 samples", "5 samples". */
export function wherePart(samples: { datasetName: string; sampleName: string }[]): string[] {
  if (samples.length === 0) return [];
  if (samples.length === 1) return [samples[0]!.datasetName, samples[0]!.sampleName];
  const datasets = new Set(samples.map((s) => s.datasetName));
  const count = `${formatNumber(samples.length)} samples`;
  return datasets.size === 1 ? [samples[0]!.datasetName, count] : [count];
}

/** Several labels in a short part: "Box, Hand", "Box and 4 more". */
export function labelsPart(names: string[]): string {
  if (names.length === 0) return '';
  const all = names.join(', ');
  return all.length <= MAX_PART ? all : `${names[0]} and ${names.length - 1} more`;
}

export function suggestedModelName(parts: {
  labels: string;
  where?: string[];
  person?: string | null;
  at: Date;
}): string {
  const all = [parts.labels, ...(parts.where ?? []), parts.person ?? '', shortWhen(parts.at)]
    .map(cut)
    .filter(Boolean);
  return all.join(' · ').slice(0, MAX_NAME);
}
