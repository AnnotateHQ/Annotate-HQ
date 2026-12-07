import client from './client';

export interface InsightLabel {
  id: string;
  name: string;
  color: string;
}

export interface InsightEvent {
  label_id: string;
  /** Frames, first and last included (on a CT scan, slices counted from 0). */
  start: number;
  end: number;
}

/** A stretch of frames on which an object is drawn, frame after frame with shapes. */
type InsightStretch = InsightEvent;

/** A text written on a frame or a stretch of frames. */
export interface InsightText extends InsightEvent {
  /** Empty when the label is noted on its own. */
  text: string;
}

interface ShapeStats {
  objects: number;
  /** Frames on which the label is drawn. */
  frames: number;
  samples: number;
  most_on_a_frame: number;
  /** Objects under 32 x 32 pixels. */
  small: number;
  /** Objects with an area (points and lines have none). */
  with_area: number;
  /** Sizes as shares of the image (0 to 1). */
  sizes: { p10: number; p25: number; median: number; p75: number; p90: number } | null;
  /** How many objects cover each cell of the image, rows of columns. */
  grid: number[][] | null;
  /** CT scans: per row (a level of the scan, head first) and column, how many
   *  slices at that level the label's boxes cover, seen from the front
   *  (coronal) and from the side (sagittal). */
  side: { coronal: number[][]; sagittal: number[][] } | null;
  /** Per other shape label: the frames on which both are drawn. */
  together: Record<string, number>;
}

export interface InsightSample {
  sample_id: string;
  sample_name: string;
  dataset_id: string;
  dataset_name: string;
  fps: number;
  /** The sample's frames, first and last included. */
  start: number;
  end: number;
  /** Its type: full_video, frame_range, keyframes, reduced_fps or clips. */
  kind: string;
  /** A sample of clips: each clip's first and last frame. */
  clips: [number, number][] | null;
  /** A sampled sample: how many frames it keeps, and at what rate when sampled by fps. */
  kept_frames: number | null;
  kept_fps: number | null;
  /** Where its annotations were read from: its final set, or its one annotator's work. */
  /** Its final set, its one annotator's work, or what its annotators agree on. */
  layer: 'final' | 'one' | 'agreed';
  events: InsightEvent[];
  /** Frames with at least one shape. */
  shape_frames: number;
  objects: number;
  object_stretches: InsightStretch[];
  texts: InsightText[];
}

export interface Insights {
  event_labels: InsightLabel[];
  shape_labels: InsightLabel[];
  text_labels: (InsightLabel & { free_text: boolean })[];
  samples: InsightSample[];
  /** Per event label: the frames with shapes inside its events, and on how
   *  many of them each shape label appears. */
  presence: Record<string, { frames: number; by_label: Record<string, number> }>;
  /** Per shape label: counts, sizes, where on the image, and which come together. */
  shapes: Record<string, ShapeStats>;
  /** The image size the "where" grids are drawn in. */
  image: { width: number; height: number };
  /** CT scans: the most common scan's size in mm, and how many slices of the
   *  samples read fall in each row of the coronal and sagittal grids. */
  scan: { width_mm: number; depth_mm: number; height_mm: number; slices: number[] } | null;
  /** True when there were more texts than the page is sent. */
  texts_cut: boolean;
  /** Samples left out, with the reason. */
  notes: { sample: string; video: string; note: string }[];
}

/** The insights of the workspace, or of one of its datasets. */
export async function fetchInsights(workspaceId: string, datasetId?: string): Promise<Insights> {
  const { data } = await client.get<Insights>('/insights', {
    params: { workspace_id: workspaceId, ...(datasetId ? { dataset_id: datasetId } : {}) },
    // A large workspace has many annotations to read and combine: the server
    // may spend up to 540 seconds combining, and the proxy waits 600.
    timeout: 600_000,
  });
  return data;
}
