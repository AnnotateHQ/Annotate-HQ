/**
 * Which of the frames with shapes a training run or an export takes: all of
 * them, one in N of each video's (from the first), or N of them at random
 * among all the videos'. Shapes propagated over a video are nearly alike from
 * one frame to the next, so a share of the frames often trains as well.
 *
 * The training forms pick the frames here; an export sends the choice to the
 * server (services/training_export_service), which takes one in N the same
 * way, and N at random as many but not the same ones.
 */
export type FramePick =
  { kind: 'all' } | { kind: 'step'; n: number } | { kind: 'random'; n: number };

export const ALL_FRAMES: FramePick = { kind: 'all' };

/** The largest N for each kind (the export's limits, see the service). */
export const FRAME_PICK_MAX = { step: 100_000, random: 20_000 } as const;

/** The N a kind starts with when it is chosen. */
export const FRAME_PICK_START = { step: 10, random: 100 } as const;

/** Whether the N typed can be used: a whole number from 1 to the kind's largest. */
export function framePickValid(pick: FramePick): boolean {
  if (pick.kind === 'all') return true;
  return Number.isInteger(pick.n) && pick.n >= 1 && pick.n <= FRAME_PICK_MAX[pick.kind];
}

/** What the export's request says for a choice. */
export function framePickRequest(pick: FramePick): {
  frame_step: number;
  random_frames: number | null;
} {
  if (pick.kind === 'step') return { frame_step: pick.n, random_frames: null };
  if (pick.kind === 'random') return { frame_step: 1, random_frames: pick.n };
  return { frame_step: 1, random_frames: null };
}

interface WithFrames {
  datasetId: string;
  framesByNumber: Map<number, unknown>;
}

/** A small, fast generator of numbers from 0 to 1, from a 32-bit seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A 32-bit hash of a text (FNV-1a). */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function keepFrames<T extends WithFrames>(video: T, frames: number[]): T {
  return {
    ...video,
    framesByNumber: new Map(frames.map((f) => [f, video.framesByNumber.get(f)])),
  };
}

/** How many frames a choice takes from videos with these numbers of frames. */
export function pickedFromSizes(sizes: number[], pick: FramePick): number {
  const total = sizes.reduce((n, size) => n + size, 0);
  if (pick.kind === 'all' || !framePickValid(pick)) return total;
  if (pick.kind === 'random') return Math.min(pick.n, total);
  return sizes.reduce((n, size) => n + Math.ceil(size / pick.n), 0);
}

/** How many frames pickVideoFrames takes, without listing them: a form
 *  counts them as N is typed, over up to millions of frames. */
export function pickedFrameCount(videos: WithFrames[], pick: FramePick): number {
  return pickedFromSizes(
    videos.map((v) => v.framesByNumber.size),
    pick,
  );
}

/** The samples with a frame among the videos' (the frames a run trains on),
 *  for the list of samples a model was trained on. */
export function samplesWithFramesIn<T extends WithFrames>(samples: T[], videos: WithFrames[]): T[] {
  const taken = new Map(videos.map((v) => [v.datasetId, v.framesByNumber]));
  return samples.filter((s) => {
    const frames = taken.get(s.datasetId);
    return !!frames && [...s.framesByNumber.keys()].some((f) => frames.has(f));
  });
}

/**
 * The videos with only the frames the choice takes; a video left with none
 * is left out. An N that cannot be used (framePickValid) takes all the
 * frames: the forms do not start until it is fixed.
 *
 * At random, the choice depends only on which frames there are, so the form's
 * counts and the run that follows take the same frames.
 */
export function pickVideoFrames<T extends WithFrames>(videos: T[], pick: FramePick): T[] {
  if (pick.kind === 'all' || !framePickValid(pick)) return videos;
  const sorted = (v: T) => [...v.framesByNumber.keys()].sort((a, b) => a - b);
  if (pick.kind === 'step') {
    return videos
      .map((v) =>
        keepFrames(
          v,
          sorted(v).filter((_, i) => i % pick.n === 0),
        ),
      )
      .filter((v) => v.framesByNumber.size > 0);
  }
  const every = videos
    .flatMap((v) => sorted(v).map((f) => `${v.datasetId}:${f}`))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (every.length <= pick.n) return videos;
  const random = mulberry32(hash(every.join('\n')));
  // The first n places of a shuffle (Fisher-Yates), so each frame has the
  // same chance.
  for (let i = 0; i < pick.n; i++) {
    const j = i + Math.floor(random() * (every.length - i));
    [every[i], every[j]] = [every[j]!, every[i]!]; // both indexes are inside the list
  }
  const chosen = new Set(every.slice(0, pick.n));
  return videos
    .map((v) =>
      keepFrames(
        v,
        sorted(v).filter((f) => chosen.has(`${v.datasetId}:${f}`)),
      ),
    )
    .filter((v) => v.framesByNumber.size > 0);
}
