import type {
  ClipSource,
  DetectorFrame,
  DetectorJob,
  DetectorModel,
  DetectorSize,
  TrainingPerson,
} from '../api/ai';
import type { Point } from './geometry';
import type { SampleFrames } from './finetuneCapture';
import { frameNaming } from './frameNaming';

/** What a manager can train from the same annotations. */
export type TrainKind = 'sam2' | 'yolo';

export const TRAIN_KINDS: { value: TrainKind; label: string }[] = [
  { value: 'sam2', label: 'SAM2 (outlines, for AI Segment)' },
  { value: 'yolo', label: 'YOLOX (finds objects as boxes)' },
];

/** What a choice does, in a sentence, shown under it. */
export const TRAIN_KIND_HELP: Record<TrainKind, string> = {
  sam2: 'Learns to outline objects of one label. Used by AI Segment and propagation.',
  yolo:
    'Learns to find objects of the chosen labels and draw a box around each. It learns from ' +
    'the boxes and outlines you drew.',
};

/** The cache key of a workspace's detectors, shared by every list of them. */
export const yoloModelsKey = (workspaceId: string) => ['detectors', workspaceId];
/** The query key of the workspace's detector for each label (api/aiDetector DetectorChoice). */
export const detectorChoiceKey = (workspaceId: string) => ['detector-choice', workspaceId];

/** The backend refuses a job past this many frames. */
export const YOLO_MAX_FRAMES = 600;
// The most points per object and objects per frame the backend accepts. Past
// either limit it refuses the whole job, and only after every frame has been
// captured and sent, so the limits are applied here first.
const MAX_POINTS = 6000;
const MAX_OBJECTS = 500;

/** The sizes of YOLO a detector can be trained from, smallest first. */
export const YOLO_SIZES: { value: DetectorSize; label: string; gpu: boolean }[] = [
  { value: 'tiny', label: 'Tiny (fastest)', gpu: false },
  { value: 's', label: 'Small (default)', gpu: false },
  { value: 'm', label: 'Medium (needs a GPU)', gpu: true },
  { value: 'l', label: 'Large (needs a GPU)', gpu: true },
  { value: 'x', label: 'Extra large (needs a GPU)', gpu: true },
];

export const YOLO_SIZE_HELP = 'Larger finds objects better, but trains and runs more slowly.';

/** A size's short name, for summaries and model cards. */
export const YOLO_SIZE_NAME: Record<DetectorSize, string> = {
  tiny: 'Tiny',
  s: 'Small',
  m: 'Medium',
  l: 'Large',
  x: 'Extra large',
};

/** The sizes worth offering: the AI service refuses the larger three without a GPU. */
export function yoloSizesFor(noGpu: boolean): typeof YOLO_SIZES {
  return noGpu ? YOLO_SIZES.filter((s) => !s.gpu) : YOLO_SIZES;
}

/** One object to find on a frame: its label's place in label_ids, and its
 *  polygons in video pixels. */
export interface YoloObject {
  cls: number;
  polygons: Point[][];
}

/** One video's frames to capture, each with every chosen label's objects. */
export interface YoloVideo {
  datasetId: string;
  datasetName: string;
  fps: number;
  framesByNumber: Map<number, YoloObject[]>;
}

/** One sample's frames, every chosen label's objects together. */
export interface YoloSample extends YoloVideo {
  sampleId: string;
  sampleName: string;
  /** Where its objects came from ("final set"), as shown in the list of samples. */
  sourceTag: string;
  /** The same, as stored in the model's record (see provenanceTag). */
  provenance: string;
  /** A note on the labels' examples here, such as why a label has none (else null). */
  note: string | null;
  /** For a video joined from clips, the videos its clips come from. */
  clipsFrom?: ClipSource[];
}

const joinUnique = (parts: string[]) => [...new Set(parts)].join(', ');

/**
 * Each label's examples (`perLabel[i]` belongs to label_ids[i]), merged by
 * sample and frame. A detector learns from whole pictures, so each frame must
 * include every chosen label's objects at once; otherwise the objects of the
 * other labels would be learnt as background there. Samples keep the order in
 * which they first appear.
 */
export function mergeLabelSamples(perLabel: SampleFrames[][]): YoloSample[] {
  const bySample = new Map<
    string,
    YoloSample & { tags: string[]; provs: string[]; notes: string[] }
  >();
  perLabel.forEach((samples, cls) => {
    for (const s of samples) {
      let out = bySample.get(s.sampleId);
      if (!out) {
        out = {
          sampleId: s.sampleId,
          sampleName: s.sampleName,
          datasetId: s.datasetId,
          datasetName: s.datasetName,
          fps: s.fps,
          framesByNumber: new Map(),
          sourceTag: '',
          provenance: '',
          note: null,
          clipsFrom: s.clipsFrom ?? [],
          tags: [],
          provs: [],
          notes: [],
        };
        bySample.set(s.sampleId, out);
      }
      // Only labels that gave examples add to the tags; a label with none here
      // explains that in its note instead.
      if (s.exampleCount > 0) {
        out.tags.push(s.sourceTag);
        out.provs.push(s.provenance);
      }
      if (s.note) out.notes.push(s.note);
      for (const [frame, objects] of s.framesByNumber) {
        const list = out.framesByNumber.get(frame) ?? [];
        for (const polygons of objects.values()) list.push({ cls, polygons });
        out.framesByNumber.set(frame, list);
      }
    }
  });
  return [...bySample.values()].map(({ tags, provs, notes, ...s }) => ({
    ...s,
    sourceTag: joinUnique(tags),
    provenance: joinUnique(provs),
    note: notes.length ? [...new Set(notes)].join('\n') : null,
  }));
}

/**
 * Of the labels ticked (`names`, in order), those with no shape in what the
 * detector would learn from. `perLabel[i]` is label i's samples (undefined
 * while it is loading), and only `sampleIds` count when given. The detector
 * never sees an example of such a label, so it cannot learn to find it, yet it
 * would still list the label as one it finds. The training forms therefore
 * warn about these labels (a label can be ticked by default with nothing
 * drawn).
 */
export function labelsNeverShown(
  names: string[],
  perLabel: (SampleFrames[] | undefined)[] | null | undefined,
  sampleIds?: Set<string>,
): string[] {
  if (!perLabel) return [];
  return names.filter((_, i) => {
    const list = perLabel[i];
    if (!list) return false;
    return !list.some((s) => (!sampleIds || sampleIds.has(s.sampleId)) && s.exampleCount > 0);
  });
}

/** The warning shown under the training forms for the labels labelsNeverShown returns. */
export function neverShownWords(names: string[]): string {
  return names.length === 1
    ? `${names[0]} has no shapes here, so the detector cannot learn to find it. Untick it, or draw some first.`
    : `${namesInWords(names)} have no shapes here, so the detector cannot learn to find them. Untick them, or draw some first.`;
}

/** Folds samples into one capture job per video, as SAM2's training does: the
 *  off-screen player loads each video once, and a frame two samples share is
 *  one picture with both samples' objects. An object of the same label with
 *  the same outlines as one of another sample on that frame is a copy (a
 *  sample of clips starts with the annotations of the sample it was made
 *  from), so it is taken once: the picture does not get the box twice. */
export function foldYoloVideos(samples: YoloVideo[]): YoloVideo[] {
  const byDataset = new Map<string, YoloVideo>();
  // video -> frame -> label and outlines -> the sample that gave them
  const seenIn = new Map<string, Map<number, Map<string, number>>>();
  for (const [i, s] of samples.entries()) {
    let v = byDataset.get(s.datasetId);
    if (!v) {
      v = {
        datasetId: s.datasetId,
        datasetName: s.datasetName,
        fps: s.fps,
        framesByNumber: new Map(),
      };
      byDataset.set(s.datasetId, v);
    }
    let video = seenIn.get(s.datasetId);
    if (!video) seenIn.set(s.datasetId, (video = new Map<number, Map<string, number>>()));
    for (const [frame, objects] of s.framesByNumber) {
      let seen = video.get(frame);
      if (!seen) video.set(frame, (seen = new Map<string, number>()));
      const kept: YoloObject[] = [];
      for (const o of objects) {
        const shape = JSON.stringify([o.cls, o.polygons]);
        const from = seen.get(shape);
        if (from !== undefined && from !== i) continue;
        seen.set(shape, i);
        kept.push(o);
      }
      v.framesByNumber.set(frame, [...(v.framesByNumber.get(frame) ?? []), ...kept]);
    }
  }
  return [...byDataset.values()];
}

/** Frames in all the videos. */
export function frameTotal(videos: YoloVideo[]): number {
  return videos.reduce((n, v) => n + v.framesByNumber.size, 0);
}

/**
 * The videos cut down to `max` frames in all, each keeping an even share of
 * its own frames spread over its length, so no video's frames crowd out
 * another's. A video whose share rounds down to zero is left out.
 */
export function capYoloFrames(videos: YoloVideo[], max = YOLO_MAX_FRAMES): YoloVideo[] {
  const total = frameTotal(videos);
  if (total <= max) return videos;
  // Largest remainders: the shares add up to exactly `max`.
  const shares = videos.map((v, i) => {
    const exact = (v.framesByNumber.size * max) / total;
    return { i, keep: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  let left = max - shares.reduce((n, s) => n + s.keep, 0);
  for (const s of [...shares].sort((a, b) => b.rest - a.rest)) {
    if (left <= 0) break;
    s.keep += 1;
    left -= 1;
  }
  const out: YoloVideo[] = [];
  for (const { i, keep } of shares) {
    const v = videos[i]!; // from videos.map
    if (keep === 0) continue;
    const frames = [...v.framesByNumber.keys()].sort((a, b) => a - b);
    const step = frames.length / keep;
    const framesByNumber: YoloVideo['framesByNumber'] = new Map();
    for (let k = 0; k < keep; k++) {
      const f = frames[Math.floor(k * step)]!; // k * step < frames.length
      framesByNumber.set(f, v.framesByNumber.get(f)!);
    }
    out.push({ ...v, framesByNumber });
  }
  return out;
}

/** At most `max` points, always with the leftmost, rightmost, topmost and
 *  bottommost: the box around them is what the service learns from, and an
 *  even share of the rest keeps the shape for its augmentations. */
export function thinPoints(points: [number, number][], max = MAX_POINTS): [number, number][] {
  if (points.length <= max) return points;
  const ends = [0, 0, 0, 0];
  points.forEach(([x, y], i) => {
    if (x < points[ends[0]!]![0]) ends[0] = i;
    if (x > points[ends[1]!]![0]) ends[1] = i;
    if (y < points[ends[2]!]![1]) ends[2] = i;
    if (y > points[ends[3]!]![1]) ends[3] = i;
  });
  const keep = new Set(ends);
  const step = points.length / (max - ends.length);
  for (let k = 0; k < max - ends.length; k++) keep.add(Math.floor(k * step));
  return [...keep].sort((a, b) => a - b).map((i) => points[i]!);
}

/**
 * A frame's objects as the detector training takes them: each object's points
 * are all of its polygons' points, scaled from video pixels to the captured
 * picture's. Rounded to a tenth of a pixel, which no box needs finer, to keep
 * the upload small. An object with fewer than two points is left out, as the
 * service would.
 */
export function yoloObjects(objects: YoloObject[], scale: number): DetectorFrame['objects'] {
  const out: DetectorFrame['objects'] = [];
  for (const o of objects) {
    const points = o.polygons
      .flat()
      .map(([x, y]): [number, number] => [
        Math.round(x * scale * 10) / 10,
        Math.round(y * scale * 10) / 10,
      ]);
    if (points.length < 2) continue;
    out.push({ class: o.cls, points: thinPoints(points) });
    if (out.length === MAX_OBJECTS) break;
  }
  return out;
}

/** Everyone who has drawn any of the labels, once each, with their shapes added up. */
export function mergePeople(lists: TrainingPerson[][]): TrainingPerson[] {
  const byId = new Map<string, TrainingPerson>();
  for (const list of lists) {
    for (const p of list) {
      const seen = byId.get(p.id);
      byId.set(p.id, seen ? { ...seen, shapes: seen.shapes + p.shapes } : p);
    }
  }
  return [...byId.values()];
}

/** "Box", "Box and Hand", "Box, Hand and Tool". */
export function namesInWords(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

type Scores = Pick<DetectorModel, 'map50' | 'map50_95' | 'precision' | 'recall' | 'val_frames'>;

/** The confidence the AI service counts found objects at (REPORT_CONFIDENCE in
 *  its detector.py), which is also the Detect panel's default. */
const SCORED_AT = 0.5;

/** A trained detector's scores on the frames kept aside, in plain words. The
 *  share found is measured at one confidence and the mAP over all of them, so
 *  the text names the confidence: a detector whose boxes are all in the right
 *  place but score under 0.5 finds 0% of the objects at 0.5, yet has an mAP50
 *  of 1.00. */
export function yoloScoreWords(m: Scores): string {
  if (m.map50 == null || !m.val_frames) {
    return `Too few ${frameNaming().words} to keep some aside for a test, so there are no scores.`;
  }
  const map = `mAP50 ${m.map50.toFixed(2)}${
    m.map50_95 != null ? `, mAP50-95 ${m.map50_95.toFixed(2)}` : ''
  }`;
  const lead = `Tested on ${plural(m.val_frames, frameNaming().word)} kept aside.`;
  const found =
    m.recall == null
      ? ''
      : m.precision == null
        ? ` At confidence ${SCORED_AT} it found none of the objects, as its boxes scored lower.` +
          ' Try a lower confidence in Detect.'
        : ` At confidence ${SCORED_AT} it found ${pct(m.recall)} of the objects, and ` +
          `${pct(m.precision)} of its boxes were right.`;
  return `${lead}${found} ${map} (1.00 is perfect).`;
}

/** The same, short, for a model's card. */
export function yoloScoreShort(m: Scores): string {
  if (m.map50 == null || !m.val_frames) return 'no test scores';
  const map = `mAP50 ${m.map50.toFixed(2)}${
    m.map50_95 != null ? ` · mAP50-95 ${m.map50_95.toFixed(2)}` : ''
  }`;
  return `${map} on ${plural(m.val_frames, `test ${frameNaming().word}`)}`;
}

/** Where a training run is, for the line under its progress bar. */
export function yoloJobLine(job: DetectorJob): string {
  const parts: string[] = [];
  if (job.epoch != null) {
    parts.push(job.epochs ? `epoch ${job.epoch} of up to ${job.epochs}` : `epoch ${job.epoch}`);
  }
  if (job.loss != null) parts.push(`loss ${job.loss.toFixed(3)}`);
  if (job.map50 != null) parts.push(`mAP50 ${job.map50.toFixed(2)}`);
  if (job.map50_95 != null) parts.push(`mAP50-95 ${job.map50_95.toFixed(2)}`);
  // The epoch that "Stop and keep" saves.
  if (job.best_epoch != null) parts.push(`best so far: epoch ${job.best_epoch}`);
  return parts.join(' · ');
}
