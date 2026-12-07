import { useCallback, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import type { TrainingPerson, TrainingSource } from '../api/ai';

/**
 * The person whose annotations a training uses when the source is one
 * person's layer. It starts with the person who drew the most shapes of the
 * chosen labels. A previously chosen person who has drawn none of them is
 * replaced in the same way. `people` is null while the list is not loaded.
 */
export function useTrainingPerson(
  source: TrainingSource,
  people: TrainingPerson[] | null | undefined,
): [string, (id: string) => void] {
  const [person, setPerson] = useState('');
  if (source === 'person' && people && !(person && people.some((p) => p.id === person))) {
    const most = people.reduce<TrainingPerson | null>(
      (a, b) => (!a || b.shapes > a.shapes ? b : a),
      null,
    );
    if ((most?.id ?? '') !== person) setPerson(most?.id ?? '');
  }
  return [person, setPerson];
}

/**
 * The samples ticked in a training dialog. Every sample that has something to
 * train on is ticked, except those the user unticked: they stay unticked when
 * the list is fetched again or changes (another label or layer), and a sample
 * new to the list comes ticked. Ticking or unticking changes only the samples
 * in the current list.
 */
export function useSelectedSamples<T extends { sampleId: string }>(
  samples: T[],
  hasExamples: (s: T) => boolean,
): [Set<string>, Dispatch<SetStateAction<Set<string>>>] {
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(() => new Set());
  const tickable = useMemo(
    () => samples.filter(hasExamples).map((s) => s.sampleId),
    [samples, hasExamples],
  );
  const selectedIds = useMemo(
    () => new Set(tickable.filter((id) => !unticked.has(id))),
    [tickable, unticked],
  );
  const setSelectedIds = useCallback<Dispatch<SetStateAction<Set<string>>>>(
    (next) =>
      setUnticked((prev) => {
        const ticked =
          typeof next === 'function' ? next(new Set(tickable.filter((id) => !prev.has(id)))) : next;
        const listed = new Set(tickable);
        const out = new Set([...prev].filter((id) => !listed.has(id)));
        for (const id of tickable) if (!ticked.has(id)) out.add(id);
        return out;
      }),
    [tickable],
  );
  return [selectedIds, setSelectedIds];
}

/** The time a training dialog was last opened, which the suggested model name uses. */
export function useOpenedAt(open: boolean): Date {
  const [openedAt, setOpenedAt] = useState(() => new Date());
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) setOpenedAt(new Date());
  }
  return openedAt;
}
