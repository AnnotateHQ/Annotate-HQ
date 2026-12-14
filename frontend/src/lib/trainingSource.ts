import type { SampleLayer, TrainingSource } from '../api/ai';
import type { OverlapRule } from '../api/finalSet';

/** The choices of what a fine-tune learns from, the default first. */
export const TRAINING_SOURCES: { value: TrainingSource; label: string }[] = [
  { value: 'auto', label: 'Final set, else one computed by the workspace’s rule, else yours' },
  { value: 'final', label: 'Final set only' },
  { value: 'all', label: 'Every annotator’s shapes' },
  { value: 'mine', label: 'Your own annotations' },
  { value: 'person', label: 'One person’s annotations' },
];

/** What a choice does, in a sentence, shown under it. */
export const TRAINING_SOURCE_HELP: Record<TrainingSource, string> = {
  auto:
    'For each sample: its final set if it has one. If not, the final set its rule would ' +
    'build (the workspace’s, unless the sample has its own). If nobody annotated it, your ' +
    'own shapes.',
  final: 'Only samples that have a final set.',
  all:
    'Each annotator’s shapes. A reviewer’s correction replaces what it corrects; rejected ' +
    'shapes are left out.',
  mine: 'Only the shapes you drew.',
  person: 'Only the shapes one person drew.',
};

/** The same choices for event tags (slice marks on a CT scan), as Create clips
 *  on the workspace page offers them. `tags` is 'tags' or 'slice marks'. */
export function tagSources(tags: string): { value: TrainingSource; label: string }[] {
  return TRAINING_SOURCES.map((o) =>
    o.value === 'all' ? { ...o, label: `Every annotator’s ${tags}` } : o,
  );
}

/** What a choice does for tags, in a sentence, shown under it. */
export function tagSourceHelp(source: TrainingSource, tags: string): string {
  switch (source) {
    case 'auto':
      return (
        'For each sample: its final set if it has one. If not, the final set its rule would ' +
        'build (the workspace’s, unless the sample has its own). If nobody annotated it, your ' +
        `own ${tags}.`
      );
    case 'all':
      return (
        `Each annotator’s ${tags}. A reviewer’s correction replaces what it corrects; ` +
        `rejected ${tags} are left out.`
      );
    case 'mine':
      return `Only the ${tags} you made.`;
    case 'person':
      return `Only the ${tags} one person made.`;
    default:
      return TRAINING_SOURCE_HELP[source];
  }
}

interface Sourced {
  source: SampleLayer;
  layers: number | null;
  rule?: OverlapRule | null;
}

/** Where a sample's examples came from, short, for the list of samples. */
export function sourceTag(s: Sourced, personName?: string): string {
  switch (s.source) {
    case 'final':
      return 'final set';
    case 'rule': {
      // "majority of 3 layers": the final set its rule would build.
      const rule = s.rule ?? 'final set rule';
      if (s.layers == null) return rule;
      return s.layers === 1 ? 'its one annotator' : `${rule} of ${s.layers} layers`;
    }
    case 'mine':
      return 'your own';
    case 'all':
      return 'every layer';
    case 'person':
      return personName ?? 'one person';
  }
}

/** The same tag for a model's record, which others read later. There "your
 *  own" would refer to the reader, so the trainer's role is named instead. */
export function provenanceTag(s: Sourced, personName?: string): string {
  return s.source === 'mine' ? 'trainer’s own' : sourceTag(s, personName);
}
