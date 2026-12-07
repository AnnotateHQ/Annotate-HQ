import { frameNaming, type FrameNaming } from './frameNaming';
import type { TrackedObject, TrackingRun } from '../api/tracking';
import { isOwnAnnotation } from './annotationOwnership';
import { drawnInLayer, finalObjectIds, objectInLayer } from './trackLayer';
import { formatRemaining } from './time';
import { baseModelPhrase } from './finetuneSize';
import type { EditorAnnotation } from '../stores/editor/types';

/** "2 other runs": the runs taking turns with this one. */
export function otherRuns(n: number): string {
  return `${n} other run${n === 1 ? '' : 's'}`;
}

/** When a waiting run gets its turn, as the end of a sentence: ", starts in
 *  about 8 minutes" (", goes on in" for a run stopped and resumed), or "". */
export function turnComes(run: TrackingRun): string {
  if (run.starts_in == null) return '';
  return `, ${run.frames_done > 0 ? 'goes on' : 'starts'} in ${formatRemaining(run.starts_in)}`;
}

/** "Waiting: 1 ahead of you" while an active run waits behind others in the
 *  AI service's queue (a Propagate, say), or null. The top bar, the Track
 *  panel and My Assignments say it alike. */
export function aiAheadLine(run: Pick<TrackingRun, 'status' | 'ai_ahead'>): string | null {
  const ahead = run.ai_ahead ?? 0;
  if (ahead <= 0 || !(run.status === 'running' || run.status === 'queued')) return null;
  return `Waiting: ${ahead} ahead of you`;
}

/** When a Track or Detect run paused for people using AI goes on: WINDOW_SECONDS
 *  and MAX_WAIT_SECONDS in the backend's ai_use.py. */
const PAUSE_ENDS =
  'It goes on 20 seconds after the last AI Segment or Propagate, or after 3 minutes at most.';

/** The hover text of a run's state line when it says the run is paused for
 *  people using AI (every such line starts with "Paused", PAUSED in ai_use.py):
 *  the line, then when the run goes on. Undefined for any other line. */
export function pausedHover(line: string | null | undefined): string | undefined {
  return line?.startsWith('Paused') ? `${line}. ${PAUSE_ENDS}` : undefined;
}

/** A run's state in a few words, for the Track panel and the card above the
 *  objects list while it runs. */
export function runLine(run: TrackingRun): string {
  if (run.stop_requested) return 'Stopping…';
  if (run.waiting_for) return run.waiting_for;
  const ahead = aiAheadLine(run);
  if (ahead) return ahead;
  if (run.status === 'running' && run.phase === 'tidying') return 'Checking the result…';
  const turns = run.turns_with ?? 0;
  switch (run.status) {
    case 'queued':
      return turns
        ? `Waiting for its turn: ${otherRuns(turns)}${turnComes(run)}`
        : 'Waiting to start…';
    case 'running': {
      // The time left includes the other runs' turns, which the server works out.
      const left = run.seconds_left;
      const time = left != null ? `, ${formatRemaining(left)} left` : '';
      if (turns) return `Tracking, taking turns with ${otherRuns(turns)}${time}`;
      return time ? `Tracking${time}` : 'Tracking…';
    }
    case 'stopped':
      return 'Stopped.';
    case 'failed':
      return run.error ?? 'Tracking stopped.';
    default:
      return 'Done.';
  }
}

/** Where a run's shapes go once seen: "the final set" for a run in the final
 *  set, else "your annotations". */
export function whereShapesGo(run: Pick<TrackingRun, 'is_final'>): string {
  return run.is_final ? 'the final set' : 'your annotations';
}

/**
 * Which model a run tracks each label with, from what the run recorded when it
 * started (`label_models`). The panel's own model line shows the current
 * pairings, which a run already under way does not follow. `tracks` are the
 * labels the run tracks (its own label, or every label the person has when it
 * took all), `nameOf` names a label, and `base` is the base model. Null for a
 * run that recorded no models, or while the labels it tracks are not known.
 */
export function runModelLine(
  run: TrackingRun,
  tracks: readonly string[],
  nameOf: (labelId: string) => string,
  base: string,
): string | null {
  const models = run.label_models;
  if (!models || tracks.length === 0) return null;
  // A run on all labels records the model of every label in its scope, also
  // those the person has no shapes of: only the labels it tracks are named. A
  // label recorded with the base model at the workspace's size is one of the
  // others.
  const modelOf = (id: string): string | null => {
    const m = models[id];
    if (!m) return null;
    if (m.id) return `the fine-tuned “${m.name ?? ''}”`;
    const own = m.base ? baseModelPhrase(m.base) : null;
    return own && own !== base ? own : null;
  };
  const named = tracks.flatMap((id) => {
    const m = modelOf(id);
    return m ? [`${nameOf(id)} with ${m}`] : [];
  });
  if (named.length === 0) return `Model: ${base}.`;
  const rest = named.length < tracks.length ? ` Other labels with ${base}.` : '';
  return `Model: ${named.join(', ')}.${rest}`;
}

/**
 * What stopping a run now would lose, shown before it is stopped, or null when
 * it would lose nothing. A run whose labels use two models goes over each part
 * of the video with the first model, then the same part with the second. If it
 * is stopped while a model other than the last is working on a part, nothing
 * of that part is kept, so the person is told this first.
 */
export function stopLoses(run: TrackingRun, naming: FrameNaming): string | null {
  if (!(run.chunk_models_left && run.chunk_models_left > 0)) return null;
  const last = run.chunk_last_frame;
  const tail = 'not finished for every label yet, so';
  // Until the first part is stored, the frontier does not say where the run
  // works (it is -1 for a run started from its first drawn frame), so the
  // part is told without its frames.
  if (last == null || run.frames_done === 0) {
    return `The part under way is ${tail} it will not be kept.`;
  }
  // Runs go forward only: the part goes from the frame after the last one
  // finished to the last frame of the part.
  const from = Math.min(run.frontier + 1, last);
  const to = Math.max(run.frontier + 1, last);
  if (from === to) return `${naming.Word} ${naming.show(from)} is ${tail} it will not be kept.`;
  return `${naming.Words} ${naming.show(from)} to ${naming.show(to)} are ${tail} they will not be kept.`;
}

/** The frames a run has tracked, the chunk under way included. */
export function framesDone(run: TrackingRun): number {
  return Math.min(run.frames_total, run.frames_done + (run.chunk_done ?? 0));
}

/** How far a run has got, 0 to 100. */
export function runPercent(run: TrackingRun): number {
  return Math.round((100 * framesDone(run)) / Math.max(1, run.frames_total));
}

/** The frames the person already has of each tracked object: the frames of
 *  their shapes tied to it, and of their own drawn shapes by label (a keyframe
 *  they drew is the object on that frame, and the tracked shape there is never
 *  taken). With `final`, the same for the final set: its shapes tied to its
 *  objects (`objects`), and every other final-set shape as drawn. */
export function heldFrames(
  annotations: readonly EditorAnnotation[],
  userId: string | undefined,
  final = false,
  objects: readonly Pick<TrackedObject, 'id' | 'is_final'>[] = [],
): { byTrack: Map<string, Set<number>>; drawnByLabel: Map<string, Set<number>> } {
  const byTrack = new Map<string, Set<number>>();
  const drawnByLabel = new Map<string, Set<number>>();
  const finals = finalObjectIds(objects);
  for (const a of annotations) {
    if (final ? !a.isFinal : a.isFinal || !isOwnAnnotation(a, userId)) continue;
    // In the final set, a shape tied to a track that is not one of its own
    // objects (an annotator's, kept by the build) counts as drawn.
    if (a.trackId && (!final || finals.has(a.trackId))) {
      const frames = byTrack.get(a.trackId);
      if (frames) frames.add(a.frameNumber);
      else byTrack.set(a.trackId, new Set([a.frameNumber]));
    } else if (
      (a.type === 'polygon' || a.type === 'bounding_box' || a.type === 'point') &&
      drawnInLayer(a, final) &&
      a.geometry.length > 0
    ) {
      const frames = drawnByLabel.get(a.labelId);
      if (frames) frames.add(a.frameNumber);
      else drawnByLabel.set(a.labelId, new Set([a.frameNumber]));
    }
  }
  return { byTrack, drawnByLabel };
}

/** How many of an object's tracked shapes the person has not seen yet (and so
 *  has not taken as theirs), and the first of their frames. `runs` are the
 *  object's frames as [first, last, step] (fetchTrackedFrames). */
export function framesLeft(
  object: Pick<TrackedObject, 'id' | 'label_id'>,
  runs: number[][],
  held: ReturnType<typeof heldFrames>,
  declined: Set<string>,
): { left: number; first: number | null } {
  const mine = held.byTrack.get(object.id);
  const drawn = held.drawnByLabel.get(object.label_id);
  let left = 0;
  let first: number | null = null;
  for (const [lo, hi, step] of runs) {
    for (let f = lo!; f <= hi!; f += Math.max(1, step!)) {
      if (mine?.has(f) || drawn?.has(f) || declined.has(`${object.id}:${f}`)) continue;
      left += 1;
      if (first == null) first = f;
    }
  }
  return { left, first };
}

/** On how many frames the objects of a layer (the person's own, or the
 *  final set's with `final`) have tracked shapes that are not in it yet
 *  (frames not seen), or null while the tracked frames are not loaded. The
 *  Track panel's "left to see" counts the same. */
export function shapesLeftToSee(
  objects: readonly Pick<TrackedObject, 'id' | 'label_id' | 'owner_id' | 'is_final'>[],
  frames: Record<string, number[][]> | null,
  annotations: readonly EditorAnnotation[],
  userId: string | undefined,
  declined: Set<string>,
  final = false,
): number | null {
  if (!frames) return null;
  const theirs = heldFrames(annotations, userId, final, objects);
  let left = 0;
  for (const o of objects) {
    if (!objectInLayer(o, { final, userId })) continue;
    left += framesLeft(o, frames[o.id] ?? [], theirs, declined).left;
  }
  return left;
}

/** The question asked before marking one's part complete while tracked
 *  shapes on `count` frames are not one's own yet. */
export function unseenTrackedMessage(count: number, naming: FrameNaming = frameNaming()): string {
  return (
    `Your tracked shapes on ${naming.count(count)} you have not looked at are not in your ` +
    'annotations yet, so the reviewer will not see them. To add them, go through those ' +
    `${naming.words}, or press the check mark of each object in the Track panel.`
  );
}

/** The question asked before approving while tracked shapes of the final set
 *  on `count` frames are not in it yet. */
export function unseenFinalTrackedMessage(
  count: number,
  naming: FrameNaming = frameNaming(),
): string {
  return (
    `Tracked shapes on ${naming.count(count)} you have not looked at are not in the final set ` +
    'yet, so the approval and the exports leave them out. To add them, go through those ' +
    `${naming.words}, or press the check mark of each object in the Track panel.`
  );
}

/** The same question asked when approving from the dataset page, where the
 *  person may not have the final set open. */
export function finalTrackedNotAddedMessage(
  count: number,
  naming: FrameNaming = frameNaming(),
): string {
  return (
    `Tracked shapes on ${naming.count(count)} are not in the final set yet, so the approval and ` +
    `the exports leave them out. To add them, open the final set and go through those ` +
    `${naming.words}, or press the check mark of each object in the Track panel.`
  );
}

/** The stretches of an object the person still has to see, for the timeline.
 *  Each frame left extends up to the next tracked frame (an object tracked
 *  every few frames shows its shape on the frames between), and stretches that
 *  touch are merged. */
export function stretchesLeft(
  object: Pick<TrackedObject, 'id' | 'label_id'>,
  runs: number[][],
  held: ReturnType<typeof heldFrames>,
  declined: Set<string>,
): [number, number][] {
  const mine = held.byTrack.get(object.id);
  const drawn = held.drawnByLabel.get(object.label_id);
  const out: [number, number][] = [];
  for (const [lo, hi, step] of runs) {
    const beat = Math.max(1, step!);
    for (let f = lo!; f <= hi!; f += beat) {
      if (mine?.has(f) || drawn?.has(f) || declined.has(`${object.id}:${f}`)) continue;
      const end = f === hi ? f : f + beat - 1;
      const last = out[out.length - 1];
      if (last && f <= last[1] + 1) last[1] = Math.max(last[1], end);
      else out.push([f, end]);
    }
  }
  return out;
}

/**
 * A waiting line of the user's own run, said of the run: "Your tracking is
 * paused while you use AI Segment or Propagate", "Your tracking waits: 1 ahead
 * of you". The bar says only whether the user's work is paused, why, and how
 * many people are ahead of it or pause it.
 */
export function yourRunWaits(what: string, text: string): string {
  if (text.startsWith('Paused')) return `Your ${what} is p${text.slice(1)}`;
  if (text.startsWith('Waiting: ')) return `Your ${what} waits: ${text.slice('Waiting: '.length)}`;
  if (text.startsWith('Waiting for its turn: ')) {
    return `Your ${what} waits for its turn: ${text.slice('Waiting for its turn: '.length)}`;
  }
  return `Your ${what}: ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}
