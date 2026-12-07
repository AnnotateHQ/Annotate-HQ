import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Clapperboard } from 'lucide-react';
import { createSample } from '../../api/samples';
import Modal from '@/components/ui/Modal';
import { clipsSummary, type Clip } from '@/lib/sampleClips';
import { useAnnotationStore, useEditorUIStore } from '../../stores/editor';
import { tagStretches } from '../../stores/editor/annotationStore';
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
}

/** The events tagged on this sample, leaving out layers the user has hidden. */
function taggedEvents(annotations: EditorAnnotation[], hidden: Set<string>): EventTags[] {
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
    clips: tagStretches(tags),
  }));
}

interface Props {
  sample: Sample;
  onClose: () => void;
}

/** Dialog that creates a new sample of this video containing only the stretches
 *  where an event was tagged. */
export default function CreateClipsDialog({ sample, onClose }: Props) {
  // On a CT scan, the clips are the ranges of its slice marks, counted in slices.
  const scan = useIsScan();
  const eventId = useId();
  const nameId = useId();
  const annotations = useAnnotationStore((s) => s.annotations);
  const hiddenAnnotatorIds = useEditorUIStore((s) => s.hiddenAnnotatorIds);
  const events = useMemo(
    () => taggedEvents(annotations, hiddenAnnotatorIds),
    [annotations, hiddenAnnotatorIds],
  );
  const [chosenId, setChosenId] = useState<string | null>(null);
  // The name follows the chosen event until the user types a name of their own.
  const [typedName, setTypedName] = useState<string | null>(null);
  const chosen = events.find((e) => e.labelId === chosenId) ?? events[0];
  const name = typedName ?? (chosen ? `${chosen.name} ${scan ? 'slices' : 'clips'}` : '');
  const tooMany = (chosen?.clips.length ?? 0) > MAX_CLIPS;

  const queryClient = useQueryClient();
  const create = useMutation({
    mutationFn: () =>
      createSample(sample.dataset_id, {
        name: name.trim(),
        sample_type: 'clips',
        clips: chosen!.clips,
        event: chosen!.name,
      }),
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
              {clipsSummary(made.keyframes?.clips ?? [], scan)}.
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
              if (name.trim() && !tooMany) createOnce();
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
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {tooMany
                  ? `${chosen.clips.length.toLocaleString()} ${scan ? 'slice ranges' : 'clips'}: a sample can have at most ${MAX_CLIPS.toLocaleString()}.`
                  : clipsSummary(chosen.clips, scan)}
              </p>
            </div>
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
                ? 'A new sample of this scan, with only these slice ranges. It starts with no annotations.'
                : 'A new sample of this video, with only these clips. It starts with no annotations.'}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-secondary" onClick={onClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={!name.trim() || tooMany || create.isPending}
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
