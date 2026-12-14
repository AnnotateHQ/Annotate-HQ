import Hls from 'hls.js';
import {
  captureFrameAsBase64,
  fetchTrainingExamples,
  type ClipSource,
  type TrainingPerson,
  type TrainingSampleExamples,
  type TrainingSource,
} from '../api/ai';
import { ANNOTATION_RENDITION_HEIGHT, authorizeHlsRequest, pinHlsToRenditionHeight } from './hls';
import type { Point } from './geometry';
import { hlsMasterUrl } from '../api/media';
import { fetchDataset } from '../api/datasets';
import { drawPlane, fetchScanVolume, rememberedWindow, windowLut } from './scanVolume';
import type { ScanMeta } from '../types';
import { readScanMeta } from './scanSeries';
import { provenanceTag, sourceTag } from './trainingSource';
import { ALL_FRAMES, pickVideoFrames, type FramePick } from './framePick';

export const FINETUNE_MAX_DIM = 1024;

/** Why a video cannot be captured in this browser. */
const HLS_UNSUPPORTED =
  'This browser cannot load the video for training. Use a recent Chrome, Edge or Safari.';

/** The time a video has to start loading, counted only while the page is on
 *  screen (onScreenTimer). */
const LOAD_LIMIT_SECONDS = 30;

/**
 * Calls `fire` once the page has been on screen for `ms` in all, and returns
 * a function that cancels it. Time while the page is hidden (another tab in
 * front, the window minimized or covered) does not count: Chrome does not
 * start loading a video in a hidden page that has not played one yet, so the
 * video only starts when the page is shown again.
 */
export function onScreenTimer(ms: number, fire: () => void): () => void {
  let left = ms;
  let since = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const start = () => {
    since = Date.now();
    timer = setTimeout(() => {
      cancel();
      fire();
    }, left);
  };
  const changed = () => {
    if (document.visibilityState !== 'hidden') {
      if (timer === null) start();
    } else if (timer !== null) {
      clearTimeout(timer);
      timer = null;
      left -= Date.now() - since;
    }
  };
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    document.removeEventListener('visibilitychange', changed);
  };
  document.addEventListener('visibilitychange', changed);
  if (document.visibilityState !== 'hidden') start();
  return cancel;
}

/** Attached and visible but off-screen (not display:none or 1px), so the
 *  browser decodes full-resolution frames for drawImage to capture. */
const OFFSCREEN_STYLE =
  'position:fixed;left:-9999px;top:0;opacity:0.01;pointer-events:none;z-index:-1';

/** Two black frames, 16 x 16 pixels, silent (public/blank-clip.mp4). Served as
 *  a file: the page's Content-Security-Policy refuses data: video. */
const BLANK_CLIP = '/blank-clip.mp4';

let playbackUnlocked = false;

/**
 * Plays a tiny silent clip, off-screen, once per page. Chrome does not start
 * loading a video in a hidden page that has never played one, so a training
 * started on screen would wait at its first video if the person went to
 * another tab or window before it loaded. Called when Start is clicked, while
 * the page is on screen. Returns at once; a play the browser refuses changes
 * nothing else, and playOnce still plays each video once loaded.
 */
export function unlockPlayback(): void {
  if (playbackUnlocked) return;
  const el = document.createElement('video');
  // Videos are H.264: a browser that cannot play it cannot train either.
  if (!el.canPlayType('video/mp4; codecs="avc1.42E01E"')) return;
  el.muted = true;
  el.playsInline = true;
  el.style.cssText = OFFSCREEN_STYLE;
  el.src = BLANK_CLIP;
  document.body.appendChild(el);
  void Promise.race([
    el.play().then(() => {
      playbackUnlocked = true;
    }),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ])
    .catch(() => {
      // Refused by the browser: each video is still played once loaded.
    })
    .finally(() => {
      el.pause();
      el.removeAttribute('src');
      el.load();
      el.remove();
    });
}

/**
 * Plays a loaded video for a moment. It is muted and off-screen, so nothing
 * is seen or heard. Once a page has played a video, Chrome loads the next
 * ones even while the page is hidden, so the capture goes on while the person
 * is in another tab or window. Waits at most a second; a play the browser
 * refuses changes nothing else.
 */
async function playOnce(el: HTMLVideoElement): Promise<void> {
  try {
    await Promise.race([el.play(), new Promise((resolve) => setTimeout(resolve, 1000))]);
  } catch {
    // Refused by the browser: the capture goes on without it.
  }
  el.pause();
}

/** Rasterize a label's polygons (video-pixel coords) into a binary PNG mask at the
 *  captured (scaled) frame size, so image and mask line up for the trainer. */
export function rasterizeMask(polygons: Point[][], scale: number, w: number, h: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not get canvas context');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#fff';
  for (const poly of polygons) {
    const [first, ...rest] = poly;
    if (!first || poly.length < 3) continue;
    ctx.beginPath();
    ctx.moveTo(first[0] * scale, first[1] * scale);
    for (const pt of rest) ctx.lineTo(pt[0] * scale, pt[1] * scale);
    ctx.closePath();
    ctx.fill();
  }
  // toDataURL always yields "data:image/png;base64,<payload>".
  return canvas.toDataURL('image/png').split(',')[1] ?? '';
}

/** One video's annotated frames for a label, keyed by frame number. */
export interface VideoFrames {
  datasetId: string;
  datasetName: string;
  fps: number;
  /** frame → (object key → that object's polygons). One object per mask. */
  framesByNumber: Map<number, Map<string, Point[][]>>;
  /** For a video joined from clips, the videos its clips come from. */
  clipsFrom?: ClipSource[];
}

/** One SAMPLE's annotated frames for a label (so training can be scoped to a
 *  chosen subset of samples rather than every video in the workspace). */
export interface SampleFrames {
  sampleId: string;
  sampleName: string;
  datasetId: string;
  datasetName: string;
  fps: number;
  /** frame → (object key → that object's polygons). One object per mask. */
  framesByNumber: Map<number, Map<string, Point[][]>>;
  /** Training examples this sample contributes (one per object per frame). */
  exampleCount: number;
  /** Where its examples came from, for the list ("final set", ...). */
  sourceTag: string;
  /** The same, as a trained model records it (see provenanceTag). */
  provenance: string;
  /** A note on the sample's examples, such as why it has none (else null). */
  note: string | null;
  /** The sample's objects are known (keys per frame) but not yet their
   *  outlines, which are fetched when training starts (withOutlines). */
  pending: boolean;
  /** For a video joined from clips, the videos its clips come from. */
  clipsFrom?: ClipSource[];
}

/** One sample's examples as the capture works with them. */
export function toSampleFrames(s: TrainingSampleExamples, personName?: string): SampleFrames {
  const framesByNumber = new Map<number, Map<string, Point[][]>>();
  let exampleCount = 0;
  for (const f of s.frames) {
    const objects = new Map<string, Point[][]>();
    for (const o of f.objects) {
      const polys = o.polygons.filter((p) => p.length >= 3) as Point[][];
      // The key includes the sample. Samples of one video are merged per
      // frame for the capture (mergeSamplesToVideos), and two samples' objects
      // with the same key (group 1 in both) would otherwise be fused into one
      // training mask. A pending sample's objects have no outlines yet. They
      // are kept by key, for the counts and the test clip, and filled in when
      // training starts.
      if (polys.length || s.pending) objects.set(`${s.sample_id}/${o.key}`, polys);
    }
    if (objects.size) {
      framesByNumber.set(f.frame, objects);
      exampleCount += objects.size;
    }
  }
  return {
    sampleId: s.sample_id,
    sampleName: s.sample_name,
    datasetId: s.dataset_id,
    datasetName: s.dataset_name,
    fps: s.fps || 30,
    framesByNumber,
    exampleCount,
    sourceTag: sourceTag(s, personName),
    provenance: provenanceTag(s, personName),
    note: s.note,
    pending: !!s.pending,
    clipsFrom: s.clips_from ?? [],
  };
}

/**
 * Fetches every sample of the workspace with examples of `labelId`, each from
 * the layer that `source` selects for it (the server decides, in one request
 * for the whole workspace), plus the people who have drawn the label.
 *
 * The caller chooses which samples to train on, and planTraining() groups them
 * into capture work per video. With `outlines: false`, samples combined by
 * a rule come back pending (their objects without outlines), and
 * withOutlines fills them in.
 */
export async function fetchLabelSamples(
  workspaceId: string,
  labelId: string,
  source: TrainingSource,
  personId?: string,
  opts: { outlines?: boolean; sampleIds?: string[]; boxes?: boolean } = {},
): Promise<{ samples: SampleFrames[]; people: TrainingPerson[] }> {
  const r = await fetchTrainingExamples({ workspaceId, labelId, source, personId, ...opts });
  const personName = r.people.find((p) => p.id === personId)?.name;
  return { samples: r.samples.map((s) => toSampleFrames(s, personName)), people: r.people };
}

// How many pending samples to request at once. Their ids go in the URL, and
// the web server in front of the API refuses a URL longer than about 8 kB
// (some 200 ids), so 100 per request stays well under the limit.
const OUTLINE_BATCH = 100;

/** A chosen sample that turned out to give nothing, and why (if known). */
export interface DroppedSample {
  sampleName: string;
  note: string | null;
}

/**
 * Returns the chosen samples with all their outlines.
 *
 * Samples that the list returned as pending (objects combined by a rule,
 * matched but not yet combined) are requested again, only those samples, from
 * the same layer. A sample that turns out to give nothing (its combined
 * outlines are empty, or it changed in the meantime) is moved to `dropped` so
 * the run can report it.
 */
export async function withOutlines(
  samples: SampleFrames[],
  ctx: {
    workspaceId: string;
    labelId: string;
    source: TrainingSource;
    personId?: string;
    /** Drawn boxes as well as outlines (an object detector's training). */
    boxes?: boolean;
  },
): Promise<{ samples: SampleFrames[]; dropped: DroppedSample[] }> {
  const pending = samples.filter((s) => s.pending);
  if (pending.length === 0) return { samples, dropped: [] };
  const filled: SampleFrames[] = [];
  for (let i = 0; i < pending.length; i += OUTLINE_BATCH) {
    const { samples: got } = await fetchLabelSamples(
      ctx.workspaceId,
      ctx.labelId,
      ctx.source,
      ctx.personId,
      {
        sampleIds: pending.slice(i, i + OUTLINE_BATCH).map((s) => s.sampleId),
        boxes: ctx.boxes,
      },
    );
    filled.push(...got);
  }
  const byId = new Map(filled.map((s) => [s.sampleId, s]));
  const kept: SampleFrames[] = [];
  const dropped: DroppedSample[] = [];
  for (const s of samples) {
    const got = s.pending ? byId.get(s.sampleId) : s;
    if (got && got.exampleCount > 0) kept.push(got);
    else dropped.push({ sampleName: s.sampleName, note: got?.note ?? null });
  }
  return { samples: kept, dropped };
}

/** Groups the chosen samples into one capture job per video (the off-screen
 *  player loads each video once), merging samples that share a dataset. An
 *  object with the same outlines on the same frame as one of another sample
 *  of the video is a copy (a sample of clips starts with the annotations of
 *  the sample it was made from): it is taken once, so that one picture does
 *  not count twice, or go both to training and to the check. */
function mergeSamplesToVideos(samples: SampleFrames[]): {
  videos: VideoFrames[];
  totalFrames: number;
} {
  const byDataset = new Map<string, VideoFrames>();
  // video -> frame -> outlines -> the sample that gave them
  const outlines = new Map<string, Map<number, Map<string, string>>>();
  for (const s of samples) {
    let v = byDataset.get(s.datasetId);
    if (!v) {
      v = {
        datasetId: s.datasetId,
        datasetName: s.datasetName,
        fps: s.fps,
        framesByNumber: new Map(),
        clipsFrom: s.clipsFrom ?? [],
      };
      byDataset.set(s.datasetId, v);
    }
    let seenHere = outlines.get(s.datasetId);
    if (!seenHere) outlines.set(s.datasetId, (seenHere = new Map<number, Map<string, string>>()));
    for (const [frame, groups] of s.framesByNumber) {
      let dst = v.framesByNumber.get(frame);
      if (!dst) {
        dst = new Map();
        v.framesByNumber.set(frame, dst);
      }
      let seen = seenHere.get(frame);
      if (!seen) seenHere.set(frame, (seen = new Map<string, string>()));
      for (const [key, polys] of groups) {
        // A pending object has no outlines yet: it is compared once they are
        // fetched, when the run plans again.
        if (polys.length) {
          const shape = JSON.stringify(polys);
          const from = seen.get(shape);
          if (from !== undefined && from !== s.sampleId) continue;
          seen.set(shape, s.sampleId);
        }
        const arr = dst.get(key) ?? [];
        arr.push(...polys);
        dst.set(key, arr);
      }
    }
  }
  let totalFrames = 0;
  for (const v of byDataset.values())
    for (const groups of v.framesByNumber.values()) totalFrames += groups.size;
  return { videos: [...byDataset.values()], totalFrames };
}

// Test clip size for the base-vs-fine-tuned propagation test.
const EVAL_CLIP_MIN_FRAMES = 3; // enough frames for propagation to be meaningful
const EVAL_CLIP_MAX_FRAMES = 24; // bound propagation cost + upload size

/** The object (by its key) present in the most frames of a video, frames sorted. */
function primaryObject(video: VideoFrames): { key: string; frames: number[] } | null {
  const framesByKey = new Map<string, number[]>();
  for (const f of [...video.framesByNumber.keys()].sort((a, b) => a - b)) {
    for (const key of video.framesByNumber.get(f)!.keys()) {
      const arr = framesByKey.get(key) ?? [];
      arr.push(f);
      framesByKey.set(key, arr);
    }
  }
  let best: { key: string; frames: number[] } | null = null;
  for (const [key, frames] of framesByKey) {
    if (!best || frames.length > best.frames.length) best = { key, frames };
  }
  return best;
}

/** For each video, whether another of them holds the same pictures: a video
 *  joined from clips and the videos its clips come from, or two videos joined
 *  from clips of one. */
function samePictures(videos: VideoFrames[]): boolean[] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  for (const v of videos) {
    for (const c of v.clipsFrom ?? []) {
      const a = find(v.datasetId);
      const b = find(c.id);
      if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
    }
  }
  const members = new Map<string, number>();
  for (const v of videos) {
    const g = find(v.datasetId);
    members.set(g, (members.get(g) ?? 0) + 1);
  }
  return videos.map((v) => members.get(find(v.datasetId))! > 1);
}

/**
 * Chooses one video to set aside for the base-vs-fine-tuned propagation test.
 *
 * Returns that video's most frequent object as an ordered single-object clip
 * (one mask per frame), plus the video's index so the caller can exclude it
 * from training and the test uses only unseen data. Picks the SMALLEST
 * eligible video so training keeps the most data, and only when another video
 * remains to train on. Returns null when no clean split exists (for example a
 * single video). The service then falls back to its prompted-only test on its
 * internal split. A video with the same pictures as another of them (a video
 * joined from clips, or one its clips come from) is never set aside: it stays
 * in training with them.
 */
export function selectEvalClip(
  videos: VideoFrames[],
): { evalIndex: number; clip: VideoFrames } | null {
  if (videos.length < 2) return null;
  let bestIndex = -1;
  let bestObj: { key: string; frames: number[] } | null = null;
  let bestSize = Infinity;
  const shared = samePictures(videos);
  for (let i = 0; i < videos.length; i++) {
    if (shared[i]) continue;
    const video = videos[i]!; // i is within bounds
    const obj = primaryObject(video);
    if (!obj || obj.frames.length < EVAL_CLIP_MIN_FRAMES) continue;
    const size = video.framesByNumber.size;
    if (size < bestSize) {
      bestIndex = i;
      bestObj = obj;
      bestSize = size;
    }
  }
  if (bestIndex < 0 || !bestObj) return null;

  const src = videos[bestIndex];
  if (!src) return null;
  const framesByNumber: VideoFrames['framesByNumber'] = new Map();
  for (const f of bestObj.frames.slice(0, EVAL_CLIP_MAX_FRAMES)) {
    framesByNumber.set(f, new Map([[bestObj.key, src.framesByNumber.get(f)!.get(bestObj.key)!]]));
  }
  return { evalIndex: bestIndex, clip: { ...src, framesByNumber } };
}

// The backend limits a job to 600 frames. Staying below that also keeps the
// training time reasonable.
const MAX_TRAINING_EXAMPLES = 500;

function exampleCount(video: VideoFrames): number {
  let n = 0;
  for (const groups of video.framesByNumber.values()) n += groups.size;
  return n;
}

/** What a training run does with the chosen samples. */
export interface TrainingPlan {
  /** The chosen samples folded into one entry per video. */
  videos: VideoFrames[];
  /** Every example in the chosen samples. */
  totalExamples: number;
  /** The videos trained on: all of them, or all but the one kept aside. */
  trainVideos: VideoFrames[];
  /** Examples in the videos trained on, on the frames the choice of frames
   *  takes. */
  trainExamples: number;
  /** Frames with shapes in the videos trained on, and how many of them the
   *  choice of frames takes. */
  framesWithShapes: number;
  framesTaken: number;
  /** How many of those are sent. Above the limit, an even share of each video
   *  is sent. */
  sentExamples: number;
  /** Share of each trained video's frames kept to stay under the limit. */
  keepRatio: number;
  /** The video kept out of training to compare the finished model with base
   *  SAM2: its example count, and the clip (one object) the model is scored on. */
  heldOut: { datasetName: string; examples: number; clip: VideoFrames } | null;
}

/**
 * Decides, before anything is captured, which video is kept aside to test the
 * model and how many examples are left to train on.
 *
 * The dialog and the run both use this function, so the counts the dialog
 * shows match what the run does (the kept-aside video's examples are not
 * counted as training examples). The dialog plans from the objects listed.
 * For combined samples listed as pending, the run plans again once their
 * outlines are fetched, and may then have fewer examples.
 */
export function planTraining(
  samples: SampleFrames[],
  maxExamples = MAX_TRAINING_EXAMPLES,
  frames: FramePick = ALL_FRAMES,
): TrainingPlan {
  const { videos, totalFrames } = mergeSamplesToVideos(samples);
  const pick = selectEvalClip(videos);
  const others = pick ? videos.filter((_, i) => i !== pick.evalIndex) : videos;
  // The choice of frames applies to the videos trained on; the clip kept
  // aside for the test keeps its frames.
  const pickedOthers = pickVideoFrames(others, frames);
  const othersExamples = pickedOthers.reduce((n, v) => n + exampleCount(v), 0);
  // Setting a video aside must leave something to train on, with the choice
  // of frames. Otherwise the video stays in training, and the service tests
  // the model on frames it sets aside itself.
  const holdOut = pick && othersExamples >= 2 ? pick : null;
  const withShapes = holdOut ? others : videos;
  const trainVideos = holdOut ? pickedOthers : pickVideoFrames(videos, frames);
  const trainExamples = trainVideos.reduce((n, v) => n + exampleCount(v), 0);
  const frameCount = (list: VideoFrames[]) => list.reduce((n, v) => n + v.framesByNumber.size, 0);
  return {
    videos,
    totalExamples: totalFrames,
    trainVideos,
    trainExamples,
    framesWithShapes: frameCount(withShapes),
    framesTaken: frameCount(trainVideos),
    sentExamples: Math.min(trainExamples, maxExamples),
    keepRatio: trainExamples > maxExamples ? maxExamples / trainExamples : 1,
    heldOut: holdOut
      ? {
          datasetName: holdOut.clip.datasetName,
          examples: exampleCount(videos[holdOut.evalIndex]!), // index from selectEvalClip
          clip: holdOut.clip,
        }
      : null,
  };
}

/** Evenly downsample frames so the total fits the budget. */
export function subsampleFrames<T extends { framesByNumber: VideoFrames['framesByNumber'] }>(
  video: T,
  keepRatio: number,
): T {
  if (keepRatio >= 1) return video;
  const frames = [...video.framesByNumber.keys()].sort((a, b) => a - b);
  const keepCount = Math.max(1, Math.round(frames.length * keepRatio));
  const step = frames.length / keepCount;
  const next: VideoFrames['framesByNumber'] = new Map();
  for (let i = 0; i < keepCount; i++) {
    const f = frames[Math.min(frames.length - 1, Math.floor(i * step))]!; // clamped index
    next.set(f, video.framesByNumber.get(f)!);
  }
  return { ...video, framesByNumber: next };
}

/** Wait for a `seeked` event (or reject after `timeoutMs`). */
function waitForSeek(video: HTMLVideoElement, timeoutMs = 6000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      video.removeEventListener('seeked', onSeeked);
      reject(new Error('Seek timeout'));
    }, timeoutMs);
    const onSeeked = () => {
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      resolve();
    };
    video.addEventListener('seeked', onSeeked);
  });
}

/**
 * Loads one dataset's video off-screen (hls.js, authenticated) and captures
 * each requested frame as a JPEG plus its rasterized mask. When `alive`
 * returns false, capture stops before the next frame. Cleans up the player
 * afterwards.
 */
export async function captureDatasetFrames(
  video: VideoFrames,
  onFrame?: () => void,
  alive?: () => boolean,
): Promise<{ images: string[]; masks: string[] }> {
  const images: string[] = [];
  const masks: string[] = [];
  const frames = [...video.framesByNumber.keys()].sort((a, b) => a - b);
  await captureOffscreen(
    video,
    frames,
    (f, img, scale, w, h) => {
      // One (image, mask) example per object: same frame image, one mask each.
      for (const groupPolygons of video.framesByNumber.get(f)!.values()) {
        images.push(img);
        masks.push(rasterizeMask(groupPolygons, scale, w, h));
        onFrame?.();
      }
    },
    alive,
  );
  return { images, masks };
}

/**
 * Captures a CT scan's slices for training as the editor shows them. Each
 * slice is drawn from the voxels with the display window last used on the
 * scan (or the scan's default window) and sized like the annotation space
 * (720 pixels high), so the scale passed to `take` maps the annotations onto
 * the slices as it does for a video's frames.
 */
async function captureScanSlices(
  datasetId: string,
  meta: ScanMeta,
  frames: number[],
  take: (frame: number, image: string, scale: number, w: number, h: number) => void,
  alive?: () => boolean,
): Promise<void> {
  const volume = await fetchScanVolume(datasetId, meta);
  const lut = windowLut(rememberedWindow(datasetId, meta.window));
  const [, ny, nx] = meta.shape;
  const canvas = document.createElement('canvas');
  canvas.width = nx;
  canvas.height = ny;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not get canvas context');
  const image = ctx.createImageData(nx, ny);
  // The annotation space, computed as the editor does (720 pixels high).
  const coordH = ANNOTATION_RENDITION_HEIGHT;
  const coordW = 2 * Math.floor((coordH * nx + ny) / (2 * ny));
  const fit = Math.min(1, FINETUNE_MAX_DIM / Math.max(coordW, coordH));
  const w = Math.round(coordW * fit);
  const h = Math.round(coordH * fit);
  for (const f of frames) {
    if (alive && !alive()) return;
    drawPlane(volume, 'axial', f, lut, image.data);
    ctx.putImageData(image, 0, 0);
    const picture = captureFrameAsBase64(
      canvas as unknown as HTMLVideoElement,
      FINETUNE_MAX_DIM,
      coordW,
      coordH,
    );
    take(f, picture, w / coordW, w, h);
  }
}

/**
 * Loads one dataset's video off-screen and passes each of `frames`, in order,
 * to `take` as a JPEG at most FINETUNE_MAX_DIM on its longest side, together
 * with the scale from video pixels to the picture and the picture's size.
 *
 * SAM2's capture (masks) and YOLO's (boxes) both use it, so both see the same
 * pictures. When `alive` returns false, capture stops before the next frame.
 * Cleans up the player afterwards. A CT scan's frames are its slices, drawn
 * from its voxels (captureScanSlices).
 *
 * The capture can go on while the page is hidden: a tiny clip is played when
 * Start is clicked (unlockPlayback), each video plays for a moment once loaded
 * (playOnce), and the time a video has to start loading counts only while the
 * page is on screen (onScreenTimer).
 */
export async function captureOffscreen(
  video: { datasetId: string; datasetName: string; fps: number },
  frames: number[],
  take: (frame: number, image: string, scale: number, w: number, h: number) => void,
  alive?: () => boolean,
): Promise<void> {
  const dataset = await fetchDataset(video.datasetId).catch(() => null);
  const scan = dataset ? readScanMeta(dataset) : null;
  if (dataset && scan) return captureScanSlices(dataset.id, scan, frames, take, alive);
  const el = document.createElement('video');
  el.muted = true;
  el.crossOrigin = 'anonymous';
  el.preload = 'auto';
  el.playsInline = true;
  el.style.cssText = OFFSCREEN_STYLE;
  document.body.appendChild(el);

  let hls: Hls | null = null;
  try {
    // A video element's own HLS playback cannot send the access token the
    // stream needs, so only hls.js can load it.
    if (!Hls.isSupported()) throw new Error(HLS_UNSUPPORTED);
    // Stored before loading starts, so that a failed load is cleaned up too.
    const player = new Hls({
      enableWorker: true,
      capLevelToPlayerSize: false,
      xhrSetup: authorizeHlsRequest,
    });
    hls = player;
    await new Promise<void>((resolve, reject) => {
      const cancelLimit = onScreenTimer(LOAD_LIMIT_SECONDS * 1000, () =>
        reject(new Error(`Could not load ${video.datasetName} in ${LOAD_LIMIT_SECONDS} seconds.`)),
      );
      // Pin to the ANNOTATION rendition (720p) so el.videoWidth (used for
      // scale, w and h below) matches the annotation coordinate space.
      // Adaptive switching would misalign frames with their rasterized masks.
      // On datasets that also stream a taller view-only rendition (1080p or
      // 2160p), pinning to the TOP one would capture training frames in the
      // wrong coordinate space, because stored polygons are in 720p space.
      player.on(Hls.Events.MANIFEST_PARSED, () =>
        pinHlsToRenditionHeight(player, ANNOTATION_RENDITION_HEIGHT),
      );
      el.addEventListener(
        'loadedmetadata',
        () => {
          cancelLimit();
          resolve();
        },
        { once: true },
      );
      player.on(Hls.Events.ERROR, (_e, data) => {
        if (data.fatal) {
          cancelLimit();
          reject(new Error(`Could not load ${video.datasetName}`));
        }
      });
      player.loadSource(hlsMasterUrl(video.datasetId));
      player.attachMedia(el);
    });
    await playOnce(el);

    const scale = Math.min(1, FINETUNE_MAX_DIM / Math.max(el.videoWidth, el.videoHeight));
    const w = Math.round(el.videoWidth * scale);
    const h = Math.round(el.videoHeight * scale);

    for (const f of frames) {
      if (alive && !alive()) return;
      el.currentTime = (f + 0.5) / video.fps;
      await waitForSeek(el);
      take(f, captureFrameAsBase64(el, FINETUNE_MAX_DIM), scale, w, h);
    }
  } finally {
    if (hls) hls.destroy();
    el.removeAttribute('src');
    el.load();
    el.remove();
  }
}
