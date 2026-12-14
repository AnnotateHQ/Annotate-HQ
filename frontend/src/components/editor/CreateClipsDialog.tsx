import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Clapperboard } from 'lucide-react';
import { createSample } from '../../api/samples';
import { createEventClips, fetchEventClips, type EventSampleClips } from '@/api/workspaces';
import type { TrainingSource } from '@/api/aiTraining';
import { formatNumber } from '@/lib/formatNumber';
import { sourceTag, tagSourceHelp, tagSources } from '@/lib/trainingSource';
import { useTrainingPerson } from '@/hooks/useTrainingForm';
import Modal from '@/components/ui/Modal';
import { clipsSummary, type Clip } from '@/lib/sampleClips';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { sampledTagStretches, tagStretches } from '../../stores/editor/annotationStore';
import { effectiveEnd } from '../../stores/editor/playbackStore';
import type { EditorAnnotation } from '../../stores/editor/types';
import { useToastStore } from '../../stores/toastStore';
import { useMutateOnce } from '@/hooks/useMutateOnce';
import { extractErrorMessage } from '@/lib/apiErrors';
import type { Sample } from '@/types';
import { useIsScan } from '@/stores/editor/scanStore';

/** The most clips the server accepts in one sample. */
const MAX_CLIPS = 2000;

interface EventTags {
  labelId: string;
  name: string;
  clips: Clip[];
  /** With a choice of whose tags: what the chosen layer gives in this sample (none while
   *  nobody is chosen for one person's), and everyone who tagged the event in it. */
  row?: EventSampleClips | null;
  people?: { id: string; name: string; tags: number }[];
}

/** The events tagged on this sample, leaving out layers the user has hidden.
 *  On a sample of sampled frames, `sampled` holds them and its last frame. */
function taggedEvents(
  annotations: EditorAnnotation[],
  hidden: Set<string>,
  sampled: { frames: number[]; end: number } | null,
): EventTags[] {
  const byLabel = new Map<string, EditorAnnotation[]>();
  for (const a of annotations) {
    if (a.type !== 'tag') continue;
    // As on the timeline, final-set tags stay even when the layer of the user
    // who made them is hidden.
    if (a.createdById && hidden.has(a.createdById) && !a.isFinal) continue;
    const list = byLabel.get(a.labelId);
    if (list) list.push(a);
    else byLabel.set(a.labelId, [a]);
  }
  return [...byLabel.entries()].map(([labelId, tags]) => ({
    labelId,
    name: tags[0]!.labelName,
    clips: sampled ? sampledTagStretches(tags, sampled.frames, sampled.end) : tagStretches(tags),
  }));
}

interface Props {
  sample: Sample;
  onClose: () => void;
  /** Saves the user's changes, so the new sample's copy of the annotations
   *  has them. Resolves to true if the save succeeded. */
  save: () => Promise<boolean>;
  /** The workspace, for someone who may choose whose tags of this sample make the clips, as
   *  on the workspace page: a manager who sees every layer of it. Otherwise the clips come
   *  from the tags shown on the timeline. */
  workspaceId?: string | null;
}

/** Dialog that creates a new sample of this video containing only the stretches
 *  where an event was tagged, with a copy of this sample's annotations in them. */
export default function CreateClipsDialog({ sample, onClose, save, workspaceId }: Props) {
  // On a CT scan, the clips are the ranges of its slice marks, counted in slices.
  const scan = useIsScan();
  const eventId = useId();
  const nameId = useId();
  const annotations = useAnnotationStore((s) => s.annotations);
  const hiddenAnnotatorIds = useEditorUIStore((s) => s.hiddenAnnotatorIds);
  // The frames of a sample at a reduced frame rate or of sampled frames. A
  // sample made of clips has none.
  const keyframes = usePlaybackStore((s) => s.keyframes);
  const end = usePlaybackStore(effectiveEnd);
  const shown = useMemo(
    () =>
      taggedEvents(
        annotations,
        hiddenAnnotatorIds,
        keyframes?.length ? { frames: keyframes, end } : null,
      ),
    [annotations, hiddenAnnotatorIds, keyframes, end],
  );
  // Whose tags of this sample make the clips, for someone who may choose: the server lists
  // the events tagged in it and the clips the chosen layer gives. It reads the saved tags, so
  // unsaved changes are saved first.
  const tags = scan ? 'slice marks' : 'tags';
  const sourceId = useId();
  const [source, setSource] = useState<TrainingSource>('auto');
  const [personSeen, setPersonSeen] = useState('');
  const listed = useQuery({
    queryKey: [
      'event-clips',
      workspaceId,
      source,
      source === 'person' ? personSeen : '',
      sample.id,
    ],
    queryFn: async () => {
      if (useAnnotationStore.getState().isDirty && !(await save()))
        throw new Error('Your changes could not be saved.');
      return fetchEventClips(workspaceId!, source, personSeen, sample.id);
    },
    enabled: !!workspaceId,
    placeholderData: keepPreviousData,
    staleTime: 0,
    gcTime: 0,
  });
  const events = useMemo<EventTags[]>(
    () =>
      workspaceId
        ? (listed.data ?? []).map((e) => {
            const row = e.samples.find((r) => r.sample_id === sample.id) ?? null;
            return {
              labelId: e.label_id,
              name: e.name,
              clips: row?.clips ?? [],
              row,
              people: e.people,
            };
          })
        : shown,
    [workspaceId, listed.data, shown, sample.id],
  );
  const [chosenId, setChosenId] = useState<string | null>(null);
  // The name follows the chosen event until the user types a name of their own.
  const [typedName, setTypedName] = useState<string | null>(null);
  const chosen = events.find((e) => e.labelId === chosenId) ?? events[0];
  const people = useMemo(
    () => chosen?.people?.map((p) => ({ id: p.id, name: p.name, shapes: p.tags })) ?? null,
    [chosen],
  );
  const [person, setPerson] = useTrainingPerson(source, people);
  if (person !== personSeen) setPersonSeen(person);
  // Waiting for what the chosen layer gives.
  const finding =
    !!workspaceId && (listed.isLoading || listed.isPlaceholderData || person !== personSeen);
  const none = !finding && (chosen?.clips.length ?? 0) === 0;
  const name = typedName ?? (chosen ? `${chosen.name} ${scan ? 'slices' : 'clips'}` : '');
  const tooMany = (chosen?.clips.length ?? 0) > MAX_CLIPS;

  const queryClient = useQueryClient();
  const create = useMutation({
    mutationFn: async () => {
      if (useAnnotationStore.getState().isDirty && !(await save()))
        throw new Error('Your changes could not be saved, so the sample was not created.');
      if (workspaceId) {
        const made = await createEventClips(workspaceId, chosen!.labelId, name.trim(), {
          source,
          personId: person,
          sampleIds: [sample.id],
        });
        const first = made.samples[0];
        if (!first) throw new Error('The sample was not created.');
        return { id: first.sample_id, name: name.trim(), clips: chosen!.clips };
      }
      const made = await createSample(sample.dataset_id, {
        name: name.trim(),
        sample_type: 'clips',
        clips: chosen!.clips,
        event: chosen!.name,
        copy_from: sample.id,
      });
      return { id: made.id, name: made.name, clips: made.keyframes?.clips ?? [] };
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['samples', sample.dataset_id] }),
    onError: (err) =>
      useToastStore.getState().add('error', extractErrorMessage(err), { cause: err }),
  });
  const createOnce = useMutateOnce(create);
  const made = create.data;

  return (
    <Modal
      open
      onClose={onClose}
      title={scan ? 'Sample from slice marks' : 'Create clips'}
      icon={<Clapperboard className="w-5 h-5 text-slate-600 dark:text-slate-300" />}
      width="max-w-md"
      captureEscape
    >
      <div className="space-y-3">
        {made ? (
          <>
            <p className="text-sm text-gray-700 dark:text-gray-200">
              Sample <span className="font-medium">{made.name}</span> is in this dataset, with{' '}
              {clipsSummary(made.clips, scan)}.
            </p>
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={onClose}>
                Close
              </button>
              <Link to={`/editor/${made.id}`} className="btn-primary">
                Open it
              </Link>
            </div>
          </>
        ) : workspaceId && !chosen && (listed.isLoading || listed.error) ? (
          <>
            <p className="text-sm text-gray-700 dark:text-gray-200">
              {listed.error ? extractErrorMessage(listed.error) : 'Loading…'}
            </p>
            <div className="flex justify-end">
              <button className="btn-secondary" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : !chosen ? (
          <>
            <p className="text-sm text-gray-700 dark:text-gray-200">
              {scan
                ? 'No slice mark is on this sample yet. Mark where one starts and ends with the flags, then come back here.'
                : 'No event is tagged on this sample yet. Mark where one starts and ends with the flags, then come back here.'}
            </p>
            <div className="flex justify-end">
              <button className="btn-secondary" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim() && !tooMany && !none && !finding) createOnce();
            }}
          >
            <div className="field-stack">
              <label className="field-label" htmlFor={eventId}>
                {scan ? 'Slice mark' : 'Event'}
              </label>
              <select
                id={eventId}
                data-own-keys
                className="input"
                value={chosen.labelId}
                onChange={(e) => setChosenId(e.target.value)}
              >
                {events.map((event) => (
                  <option key={event.labelId} value={event.labelId}>
                    {event.name}
                  </option>
                ))}
              </select>
              {!workspaceId && (
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {tooMany
                    ? `${chosen.clips.length.toLocaleString()} ${scan ? 'slice ranges' : 'clips'}: a sample can have at most ${MAX_CLIPS.toLocaleString()}.`
                    : clipsSummary(chosen.clips, scan)}
                </p>
              )}
            </div>
            {workspaceId && (
              <div className="field-stack">
                <label className="field-label" htmlFor={sourceId}>
                  {scan ? 'Slice marks from' : 'Tags from'}
                </label>
                <select
                  id={sourceId}
                  data-own-keys
                  className="input"
                  value={source}
                  onChange={(e) => setSource(e.target.value as TrainingSource)}
                >
                  {tagSources(tags).map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                {source === 'person' && (
                  <select
                    aria-label={scan ? 'Whose slice marks' : 'Whose tags'}
                    data-own-keys
                    value={person}
                    onChange={(e) => setPerson(e.target.value)}
                    className="input mt-1.5"
                    disabled={!chosen.people?.length}
                  >
                    {!chosen.people?.length && (
                      <option value="">Nobody has tagged {chosen.name} yet</option>
                    )}
                    {chosen.people?.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({formatNumber(p.tags)} {p.tags === 1 ? tags.slice(0, -1) : tags})
                      </option>
                    ))}
                  </select>
                )}
                <p className="text-[0.6875rem] text-slate-400">{tagSourceHelp(source, tags)}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="layer-clips">
                  {finding
                    ? 'Loading…'
                    : tooMany
                      ? `${chosen.clips.length.toLocaleString()} ${scan ? 'slice ranges' : 'clips'}: a sample can have at most ${MAX_CLIPS.toLocaleString()}.`
                      : chosen.row && chosen.clips.length > 0
                        ? `${sourceTag(
                            {
                              source: chosen.row.layer,
                              layers: chosen.row.layers,
                              rule: chosen.row.rule,
                            },
                            chosen.people?.find((p) => p.id === person)?.name,
                          )} · ${clipsSummary(chosen.clips, scan)}`
                        : (chosen.row?.no_clips ??
                          `No ${scan ? 'slice ranges' : 'clips'} from this choice.`)}
                </p>
              </div>
            )}
            <div className="field-stack">
              <label className="field-label" htmlFor={nameId}>
                Name
              </label>
              <input
                id={nameId}
                className="input"
                maxLength={300}
                value={name}
                onChange={(e) => setTypedName(e.target.value)}
              />
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {scan
                ? 'A new sample of this scan, with only these slice ranges and the annotations in them.'
                : 'A new sample of this video, with only these clips and the annotations in them.'}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-secondary" onClick={onClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={!name.trim() || tooMany || none || finding || create.isPending}
              >
                {create.isPending ? 'Creating…' : 'Create'}
              </button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
