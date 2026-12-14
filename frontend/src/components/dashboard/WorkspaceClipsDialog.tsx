import { useId, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Clapperboard, Loader2 } from 'lucide-react';
import Modal from '@/components/ui/Modal';
import {
  createEventClips,
  fetchEventClips,
  joinEventClips,
  type ClipsChoice,
  type EventSampleClips,
} from '@/api/workspaces';
import type { TrainingSource } from '@/api/aiTraining';
import { extractErrorMessage } from '@/lib/apiErrors';
import { formatNumber } from '@/lib/formatNumber';
import { framesInClips, mergedClips, ratesOf, type Clip } from '@/lib/sampleClips';
import { formatFps } from '@/lib/streamQuality';
import { sourceTag, tagSourceHelp, tagSources } from '@/lib/trainingSource';
import { useMutateOnce } from '@/hooks/useMutateOnce';
import { useSelectedSamples, useTrainingPerson } from '@/hooks/useTrainingForm';
import { useToastStore } from '@/stores/toastStore';

interface Props {
  workspaceId: string;
  /** A CT scans workspace: slice marks and slices instead of events and frames. */
  scan: boolean;
  /** How many datasets of the workspace have a video or scan. */
  videoCount: number;
  /** The frame rate of each dataset, by id: only videos at the same rate can
   *  be joined. */
  fps?: Record<string, number | null>;
  onClose: () => void;
}

const NONE: ReadonlySet<string> = new Set();

/** "3 clips, 151 frames"; of CT scans, "3 slice ranges, 151 slices". */
function summary(clips: number, frames: number, scan: boolean): string {
  const clipWord = scan
    ? clips === 1
      ? 'slice range'
      : 'slice ranges'
    : clips === 1
      ? 'clip'
      : 'clips';
  const frameWord = scan ? (frames === 1 ? 'slice' : 'slices') : frames === 1 ? 'frame' : 'frames';
  return `${formatNumber(clips)} ${clipWord}, ${formatNumber(frames)} ${frameWord}`;
}

/** The most clips a sample, or a video made of clips, takes. */
const MAX_CLIPS = 2000;

/** A sample of the list, keyed as the training dialogs' lists are. */
type Listed = EventSampleClips & { sampleId: string };

/** Every sample listed has clips of the event, so every one can be ticked. */
/** A sample with tags of the event and no clips in the layer is listed, and cannot be ticked. */
const tickable = (s: Listed) => s.clips.length > 0;

/** The rate with samples in the most videos; between rates level on that, the first listed. */
function widestRate(samples: Listed[]): string | null {
  const videos = new Map<string, Set<string>>();
  for (const s of samples) {
    const v = videos.get(s.rate) ?? new Set<string>();
    v.add(s.dataset_id);
    videos.set(s.rate, v);
  }
  let best: string | null = null;
  for (const [rate, v] of videos) if (best == null || v.size > videos.get(best)!.size) best = rate;
  return best;
}

/** The ticked samples that go together. Joined into one video, they are all at one frame rate
 *  (that of the ticked samples in the most videos). With a sample made in each video, only
 *  those of one video are at one rate (that of its first ticked): each video gets its own
 *  sample, so two videos need not match. */
function together(samples: Listed[], ids: ReadonlySet<string>, joinAll: boolean): Listed[] {
  const picked = samples.filter((s) => ids.has(s.sampleId));
  if (joinAll) {
    const rate = widestRate(picked);
    return picked.filter((s) => s.rate === rate);
  }
  const rates = new Map<string, string>();
  return picked.filter((s) => {
    if (!rates.has(s.dataset_id)) rates.set(s.dataset_id, s.rate);
    return rates.get(s.dataset_id) === s.rate;
  });
}

/** The frame rate a sample's rate names ("1 fps"), null for a share of the frames. */
function fpsOf(rate: string | undefined): number | null {
  const found = rate?.match(/^([\d.]+) fps$/);
  return found ? Number(found[1]) : null;
}

/** How many frames clips of a video at `videoFps` give at `rate`: the first of each clip and
 *  every Nth after it, as a sample at that rate has them. */
function framesAt(clips: Clip[], videoFps: number | null | undefined, rate: number): number {
  const step = Math.max(1, Math.round((videoFps ?? rate) / rate));
  return clips.reduce((n, [a, b]) => n + Math.floor((b - a) / step) + 1, 0);
}

/** The clips of each video: those of its ticked samples, joined. */
function videosOf(samples: Listed[]): { id: string; name: string; clips: Clip[] }[] {
  const byVideo = new Map<string, { name: string; spans: Clip[] }>();
  for (const s of samples) {
    const v = byVideo.get(s.dataset_id) ?? { name: s.dataset_name, spans: [] };
    v.spans.push(...s.clips);
    byVideo.set(s.dataset_id, v);
  }
  return [...byVideo.entries()].map(([id, v]) => ({
    id,
    name: v.name,
    clips: mergedClips(v.spans),
  }));
}

/** Creates, in each video of the workspace where an event is tagged, a sample
 *  with only the stretches where it is tagged: Create clips of the editor, for
 *  every video at once. As for a fine-tune, the tags come from the layer
 *  chosen, in the samples ticked. For videos, the clips can instead make one
 *  new dataset, its video the clips joined (made by the server). */
export default function WorkspaceClipsDialog({
  workspaceId,
  scan,
  videoCount,
  fps = {},
  onClose,
}: Props) {
  const eventId = useId();
  const sourceId = useId();
  const nameId = useId();
  const noun = scan ? 'scan' : 'video';
  const tags = scan ? 'slice marks' : 'tags';
  const { orgSlug } = useParams<{ orgSlug: string }>();
  // One new dataset of the clips joined, instead of a sample in each video.
  const [joinAll, setJoinAll] = useState(false);
  const [source, setSource] = useState<TrainingSource>('auto');
  const [chosenId, setChosenId] = useState<string | null>(null);
  // Set by useTrainingPerson below, once the people of the event are known.
  const [personSeen, setPersonSeen] = useState('');
  const {
    data: events,
    isLoading,
    isPlaceholderData,
    error,
  } = useQuery({
    queryKey: ['event-clips', workspaceId, source, source === 'person' ? personSeen : ''],
    queryFn: () => fetchEventClips(workspaceId, source, personSeen),
    // The list of another layer replaces this one once it is read.
    placeholderData: keepPreviousData,
    // Read again each time the dialog opens: tags change in the editor, and samples are made
    // here.
    staleTime: 0,
    gcTime: 0,
  });
  const [typedName, setTypedName] = useState<string | null>(null);
  const chosen = events?.find((e) => e.label_id === chosenId) ?? events?.[0];
  // Everyone who tagged the event, as the training dialogs list people.
  const people = useMemo(
    () => chosen?.people.map((p) => ({ id: p.id, name: p.name, shapes: p.tags })) ?? null,
    [chosen],
  );
  const [person, setPerson] = useTrainingPerson(source, people);
  if (person !== personSeen) setPersonSeen(person);
  const name = typedName ?? (chosen ? `${chosen.name} ${scan ? 'slices' : 'clips'}` : '');
  const personName = chosen?.people.find((p) => p.id === person)?.name;
  // Waiting for the list of the layer chosen.
  const finding = isPlaceholderData || person !== personSeen;

  const samples = useMemo<Listed[]>(
    () =>
      finding || (source === 'person' && !person)
        ? []
        : (chosen?.samples.map((s) => ({ ...s, sampleId: s.sample_id })) ?? []),
    [chosen, finding, source, person],
  );
  const [selectedIds, setSelectedIds] = useSelectedSamples(samples, tickable);
  // The list opens with nothing ticked: which samples to take is chosen, not undone. A sample
  // that can be ticked for the first time (another event or layer gives it clips) comes
  // unticked too; those ticked stay ticked.
  const [seen, setSeen] = useState<ReadonlySet<string>>(NONE);
  const fresh = samples.filter((s) => tickable(s) && !seen.has(s.sampleId));
  if (fresh.length) {
    setSeen(new Set([...seen, ...fresh.map((s) => s.sampleId)]));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const s of fresh) next.delete(s.sampleId);
      return next;
    });
  }
  const ticked = useMemo(
    () => together(samples, selectedIds, joinAll),
    [samples, selectedIds, joinAll],
  );
  // The rate a sample must be at to be ticked with those ticked: that of all of them when
  // joined, that of the ticked samples of its own video otherwise.
  const rateOfVideo = new Map(ticked.map((t) => [t.dataset_id, t.rate]));
  const rateWith = (s: Listed) =>
    joinAll ? (ticked[0]?.rate ?? null) : (rateOfVideo.get(s.dataset_id) ?? null);
  // A video with samples at several rates: the rule for a sample in each video is shown.
  const ratesIn = new Map<string, Set<string>>();
  for (const s of samples.filter(tickable))
    ratesIn.set(s.dataset_id, (ratesIn.get(s.dataset_id) ?? new Set()).add(s.rate));
  const manyRatesInOne = [...ratesIn.values()].some((r) => r.size > 1);
  const manyRates = new Set(samples.filter(tickable).map((s) => s.rate)).size > 1;
  // The samples made keep the rate of those ticked: a sample at 1 fps gives clips at 1 fps.
  const sampledRate =
    ticked[0]?.sampled && ticked.every((t) => t.rate === ticked[0]!.rate) ? ticked[0].rate : null;
  const toggle = (s: Listed, on: boolean) =>
    setSelectedIds(
      new Set([
        ...ticked.filter((t) => t.sampleId !== s.sampleId).map((t) => t.sampleId),
        ...(on ? [s.sampleId] : []),
      ]),
    );
  // One sample of each video that has none ticked: at the rate of those ticked (else the rate
  // in the most videos), then, for a sample in each video, its first listed at any rate.
  const tickAll = () => {
    const rate = (joinAll ? ticked[0]?.rate : null) ?? widestRate(samples.filter(tickable));
    const videos = new Set(ticked.map((t) => t.dataset_id));
    const added: Listed[] = [];
    for (const atRate of joinAll ? [true] : [true, false])
      for (const s of samples) {
        if (!tickable(s) || videos.has(s.dataset_id) || (atRate && s.rate !== rate)) continue;
        videos.add(s.dataset_id);
        added.push(s);
      }
    setSelectedIds(new Set([...ticked, ...added].map((s) => s.sampleId)));
  };
  // Videos with several samples ticked: the sample made gets the annotations of each.
  const perVideo = new Map<string, number>();
  for (const t of ticked) perVideo.set(t.dataset_name, (perVideo.get(t.dataset_name) ?? 0) + 1);
  const several = [...perVideo].filter(([, n]) => n > 1).map(([name]) => name);
  const videos = useMemo(() => videosOf(ticked), [ticked]);
  const tooMany = videos.filter((v) => v.clips.length > MAX_CLIPS);
  const usable = joinAll ? videos : videos.filter((v) => v.clips.length <= MAX_CLIPS);
  const clipCount = usable.reduce((n, v) => n + v.clips.length, 0);
  const tooManyJoined = joinAll && clipCount > MAX_CLIPS;
  const rates = ratesOf(
    usable.map((v) => v.id),
    fps,
  );
  // Videos whose files are at different frame rates are joined when their samples are at one
  // frame rate ("1 fps": every frame of a video at 1 fps, a sample at 1 fps of one at 30 fps).
  // The video made is then at that rate, with only the frames the samples have.
  const samplesFps = joinAll && rates.length > 1 ? fpsOf(ticked[0]?.rate) : null;
  const mixedRates = joinAll && rates.length > 1 && samplesFps === null;
  const frameCount = usable.reduce(
    (n, v) => n + (samplesFps ? framesAt(v.clips, fps[v.id], samplesFps) : framesInClips(v.clips)),
    0,
  );
  const choice: ClipsChoice = {
    source,
    personId: person,
    sampleIds: ticked.map((s) => s.sampleId),
  };

  const queryClient = useQueryClient();
  const create = useMutation({
    mutationFn: () => createEventClips(workspaceId, chosen!.label_id, name.trim(), choice),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['samples'] });
      void queryClient.invalidateQueries({ queryKey: ['my-samples-enriched'] });
      // The samples made have the event's tags too.
      void queryClient.invalidateQueries({ queryKey: ['event-clips', workspaceId] });
    },
    onError: (err) =>
      useToastStore.getState().add('error', extractErrorMessage(err), { cause: err }),
  });
  const createOnce = useMutateOnce(create);
  const made = create.data;
  const join = useMutation({
    mutationFn: () => joinEventClips(workspaceId, chosen!.label_id, name.trim(), choice),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['datasets', workspaceId] });
      void queryClient.invalidateQueries({ queryKey: ['event-clips', workspaceId] });
    },
    onError: (err) =>
      useToastStore.getState().add('error', extractErrorMessage(err), { cause: err }),
  });
  const joinOnce = useMutateOnce(join);
  const joined = join.data;
  const pending = create.isPending || join.isPending;
  const blocked = !name.trim() || usable.length === 0 || tooManyJoined || mixedRates || finding;

  return (
    <Modal
      open
      onClose={onClose}
      title={scan ? 'Samples from slice marks' : 'Create clips'}
      icon={<Clapperboard className="w-5 h-5 text-slate-600" />}
      width="max-w-lg"
    >
      <div className="space-y-3">
        {joined ? (
          <>
            <p className="text-sm text-gray-700">
              Dataset <span className="font-medium">{joined.name}</span> created from{' '}
              {joined.clips === 1 ? '1 clip' : `${formatNumber(joined.clips)} clips`} of{' '}
              {joined.videos === 1 ? '1 video' : `${formatNumber(joined.videos)} videos`}. Its video
              is being made.
            </p>
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={onClose}>
                Close
              </button>
              <Link
                className="btn-primary"
                to={`/org/${orgSlug}/ws/${workspaceId}/ds/${joined.dataset_id}`}
                onClick={onClose}
              >
                Open dataset
              </Link>
            </div>
          </>
        ) : made ? (
          <>
            <p className="text-sm text-gray-700">
              Sample <span className="font-medium">{name.trim()}</span> created in{' '}
              {made.samples.length === 1 ? `1 ${noun}` : `${made.samples.length} ${noun}s`}.
            </p>
            {made.left_out.length > 0 && (
              <p className="text-xs text-amber-700">
                Not created in {made.left_out.map((v) => v.dataset_name).join(', ')}: more than
                2,000 {scan ? 'slice ranges' : 'clips'}.
              </p>
            )}
            <div className="flex justify-end">
              <button className="btn-secondary" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : isLoading ? (
          <p className="text-sm text-gray-500">Loading…</p>
        ) : error ? (
          <p className="text-sm text-red-600">{extractErrorMessage(error)}</p>
        ) : !chosen ? (
          <>
            <p className="text-sm text-gray-700">
              {scan
                ? `No slice mark in any ${noun} of this workspace.`
                : `No event tagged in any ${noun} of this workspace.`}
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
              if (blocked) return;
              if (joinAll) joinOnce();
              else createOnce();
            }}
          >
            <div className="field-stack">
              <label className="field-label" htmlFor={eventId}>
                {scan ? 'Slice mark' : 'Event'}
              </label>
              <select
                id={eventId}
                className="input"
                value={chosen.label_id}
                onChange={(e) => setChosenId(e.target.value)}
              >
                {events!.map((event) => (
                  <option key={event.label_id} value={event.label_id}>
                    {event.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field-stack">
              <label className="field-label" htmlFor={sourceId}>
                {scan ? 'Slice marks from' : 'Tags from'}
              </label>
              <select
                id={sourceId}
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
                  value={person}
                  onChange={(e) => setPerson(e.target.value)}
                  className="input mt-1.5"
                  disabled={chosen.people.length === 0}
                >
                  {chosen.people.length === 0 && (
                    <option value="">Nobody has tagged {chosen.name} yet</option>
                  )}
                  {chosen.people.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({formatNumber(p.tags)} {p.tags === 1 ? tags.slice(0, -1) : tags})
                    </option>
                  ))}
                </select>
              )}
              <p className="text-[0.6875rem] text-slate-400">{tagSourceHelp(source, tags)}</p>
            </div>
            <div className="field-stack">
              <div className="flex items-center justify-between">
                <span className="field-label">Samples</span>
                {samples.length > 0 && (
                  <div className="flex items-center gap-2 text-[0.6875rem]">
                    <button
                      type="button"
                      className="text-brand-600 hover:underline"
                      onClick={tickAll}
                      title={`One sample of each ${noun}`}
                    >
                      All {noun}s
                    </button>
                    <button
                      type="button"
                      className="text-slate-500 hover:underline"
                      onClick={() => setSelectedIds(new Set())}
                    >
                      None
                    </button>
                  </div>
                )}
              </div>
              {finding ? (
                <div className="flex items-center gap-2 py-2 text-xs text-slate-400">
                  <Loader2 size={13} className="animate-spin" /> Finding samples with {chosen.name}{' '}
                  {tags}…
                </div>
              ) : source === 'person' && !person ? (
                <p className="py-1 text-xs text-slate-500">Nobody has tagged {chosen.name} yet.</p>
              ) : samples.length === 0 ? (
                <p className="py-1 text-xs text-amber-600">
                  No sample has <strong>{chosen.name}</strong> {tags} from this choice.
                </p>
              ) : (
                <div
                  className="max-h-48 divide-y divide-slate-50 overflow-y-auto rounded-lg border border-slate-200"
                  role="group"
                  aria-label="Samples"
                >
                  {samples.map((s) => {
                    const checked = ticked.some((t) => t.sampleId === s.sampleId);
                    // Samples at another rate cannot go with those ticked.
                    const against = rateWith(s);
                    const empty = !tickable(s);
                    const otherRate = !empty && against !== null && s.rate !== against;
                    const off = empty || otherRate;
                    return (
                      <label
                        key={s.sampleId}
                        className={`flex flex-wrap items-center gap-x-2 px-3 py-1.5 text-xs ${
                          off ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-slate-50'
                        }`}
                        title={
                          empty
                            ? (s.no_clips ?? undefined)
                            : otherRate
                              ? joinAll
                                ? `At ${s.rate}. The ticked samples are at ${against}.`
                                : `At ${s.rate}. The ticked sample of this ${noun} is at ${against}.`
                              : undefined
                        }
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={off}
                          onChange={() => toggle(s, !checked)}
                        />
                        <span className="min-w-0 flex-1 text-slate-700">
                          <span className="block truncate">
                            <span className="text-slate-400">{s.dataset_name} / </span>
                            {s.sample_name}
                          </span>
                          {s.note && (
                            <span className="block whitespace-pre-line text-amber-600">
                              {s.note}
                            </span>
                          )}
                        </span>
                        <span className="w-full pl-5 text-slate-400 sm:w-auto sm:shrink-0 sm:pl-0">
                          {sourceTag(
                            { source: s.layer, layers: s.layers, rule: s.rule },
                            personName,
                          )}{' '}
                          · {s.rate} ·{' '}
                          {empty
                            ? `no ${scan ? 'slice ranges' : 'clips'}`
                            : summary(s.clips.length, s.frames, scan)}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
              {!finding && (joinAll ? manyRates : manyRatesInOne) && (
                <p className="text-xs text-gray-500">
                  {joinAll
                    ? 'Only samples at the same frame rate can be joined.'
                    : `The samples of one ${noun} must be at the same ${scan ? 'rate' : 'frame rate'}.`}
                </p>
              )}
              {!finding && several.length > 0 && (
                <p className="text-xs text-amber-700">
                  Several samples of {several.join(', ')} are ticked: the annotations of each are
                  copied.
                </p>
              )}
              {!finding && usable.length > 0 && (
                <p className="text-xs text-gray-500">
                  In {formatNumber(usable.length)} of {formatNumber(videoCount)} {noun}s:{' '}
                  {summary(clipCount, frameCount, scan)}
                </p>
              )}
              {!finding && !joinAll && tooMany.length > 0 && (
                <p className="text-xs text-amber-700">
                  Left out, more than 2,000 {scan ? 'slice ranges' : 'clips'}:{' '}
                  {tooMany.map((v) => v.name).join(', ')}.
                </p>
              )}
              {!finding && tooManyJoined && (
                <p className="text-xs text-amber-700">
                  A video made of clips takes at most {formatNumber(MAX_CLIPS)}.
                </p>
              )}
              {!finding && mixedRates && (
                <p className="text-xs text-amber-700">
                  Only videos at the same frame rate can be joined. These have{' '}
                  {rates.map((r) => formatFps(r)).join(', ')} fps.
                </p>
              )}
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
            {!scan && (
              <fieldset className="space-y-1">
                <legend className="field-label">Make</legend>
                <label className="flex items-center gap-2 text-sm text-slate-700">
                  <input
                    type="radio"
                    name="make"
                    checked={!joinAll}
                    onChange={() => setJoinAll(false)}
                  />
                  A sample in each video
                </label>
                <label
                  className="flex items-center gap-2 text-sm text-slate-700"
                  title="The clips one after the other, in video name order. Only samples at the same frame rate can be joined; smaller videos are scaled up to the size of the largest."
                >
                  <input
                    type="radio"
                    name="make"
                    checked={joinAll}
                    onChange={() => setJoinAll(true)}
                  />
                  One new dataset of all the clips
                </label>
              </fieldset>
            )}
            <p className="text-xs text-gray-500">
              {joinAll
                ? samplesFps
                  ? `One new dataset, its video the frames of these clips at ${ticked[0]!.rate}, with a full-video sample and the annotations in the clips.`
                  : `One new dataset, its video these clips joined, with a ${
                      sampledRate ? `sample at ${sampledRate}` : 'full-video sample'
                    } and the annotations in the clips.`
                : `One new sample in each ${noun}, with only these ${scan ? 'slice ranges' : 'clips'}${
                    sampledRate ? ` at ${sampledRate}` : ''
                  } and the annotations in them.`}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-secondary" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn-primary" disabled={blocked || pending}>
                {pending ? 'Creating…' : 'Create'}
              </button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
