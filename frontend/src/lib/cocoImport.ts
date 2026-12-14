import type { Point } from '@/lib/geometry';
import type { Label } from '@/api/labels';
import type { EditorAnnotation } from '@/stores/editor/types';
import { MAX_ANNOTATIONS_PER_PERSON, MAX_TEXT_LENGTH } from './saveLimits';
import { clipHolding, type Clip } from './sampleClips';
import { frameNaming, isScanNow } from './frameNaming';
import { toPayload } from './saveChanges';
import { formatNumber } from './formatNumber';
import { newId } from './newId';
import { sampledTagStretches } from '@/stores/editor/annotationStore';

/**
 * Reads annotation files back in: COCO as this platform writes it, plus the
 * older custom-JSON export.
 *
 * The functions are deliberately pure (no network, no store), so they can be
 * tested thoroughly. Reading is where an export and import round trip can lose
 * data. For example, an event tag has a frame and a label but no geometry, so a
 * reader that required geometry would drop every event tag in the file.
 */

const VALID_TYPES = new Set<string>([
  'polygon',
  'bounding_box',
  'point',
  'polyline',
  'mask',
  'tag',
  'text',
]);
const VALID_SOURCES = new Set<string>(['manual', 'sam2', 'propagated', 'detected', 'segmented']);

// An import that exceeds what one person may have on a sample could not be
// saved. The limit is defined in saveLimits, so it changes in one place,
// together with the server's.

/** Why one person's annotations on a sample could not be saved (there are more
 *  than the per-person limit), as a short phrase, or null when they fit. */
export function saveLimitProblem(annotations: readonly { type: string }[]): string | null {
  if (annotations.length <= MAX_ANNOTATIONS_PER_PERSON) return null;
  return (
    `${formatNumber(annotations.length)} annotations, more than the ` +
    `${formatNumber(MAX_ANNOTATIONS_PER_PERSON)} one person may have on a sample, ` +
    `${isScanNow() ? 'slice marks' : 'event tags'} included`
  );
}

/** Vertices one annotation may have (backend schemas/annotation.py
 *  MAX_GEOMETRY_POINTS). */
export const MAX_POINTS_PER_ANNOTATION = 6000;
/** The largest coordinate, either sign (backend schemas/common.py
 *  Coordinate). */
const MAX_COORDINATE = 1_000_000;

// ── Narrowing helpers for untrusted JSON ──
// Imports are user-supplied files: every field is `unknown` until a runtime
// check proves it. These helpers let the parsers below avoid type casts and
// return a result for any input instead of throwing.
type RawRecord = Record<string, unknown>;

function asRecords(v: unknown): RawRecord[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is RawRecord => typeof x === 'object' && x !== null);
}

function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// The largest value of the server's columns for frame numbers, groups and
// instances (32-bit signed integers).
const MAX_INT32 = 2_147_483_647;

/**
 * A whole number from 0 to the largest value the server stores, or null.
 *
 * Frame numbers, groups and instances are all of this kind. A value such as
 * 2.5 or 1e12 accepted here would import without complaint and then make every
 * later save of the sample fail, so it is refused at import.
 */
function asIndex(v: unknown): number | null {
  const n = asNumber(v);
  return n !== null && Number.isInteger(n) && n >= 0 && n <= MAX_INT32 ? n : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A track id the server accepts (a UUID), or null, in which case the shape is
 *  still imported, without a track. */
function asTrackId(v: unknown): string | null {
  return typeof v === 'string' && UUID_RE.test(v) ? v : null;
}

/**
 * A coordinate has to be a FINITE number. `1e999` in a file parses to
 * Infinity, which is a number as far as `typeof` goes. It would import without
 * complaint, draw nothing, and be refused by the server at the next save.
 * Refusing it here reports the problem while the user is still dealing with
 * the file.
 */
function isFiniteNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

/** A coordinate the server accepts: finite and within MAX_COORDINATE. A larger
 *  value such as 1e200 would import and then make every save fail. */
function isCoordinate(n: unknown): n is number {
  return isFiniteNumber(n) && Math.abs(n) <= MAX_COORDINATE;
}

function isPointList(v: unknown): v is Point[] {
  return (
    Array.isArray(v) &&
    v.every((pt) => Array.isArray(pt) && pt.length === 2 && pt.every(isCoordinate))
  );
}

function sourceOf(v: unknown): EditorAnnotation['source'] {
  return typeof v === 'string' && VALID_SOURCES.has(v)
    ? (v as EditorAnnotation['source'])
    : 'manual';
}

/** A model's score as the server stores it (0 to 1), or null. */
function asScore(v: unknown): number | null {
  const n = asNumber(v);
  return n !== null && n >= 0 && n <= 1 ? n : null;
}

/** [x0, y0, x1, y1, ...] as points, when every number is a coordinate and
 *  there are at least `minPoints` of them. */
function pointsOf(flat: unknown, minPoints: number): Point[] | null {
  if (!Array.isArray(flat) || flat.length < minPoints * 2 || !flat.every(isCoordinate)) {
    return null;
  }
  const out: Point[] = [];
  // i + 1 < length guards both reads.
  for (let i = 0; i + 1 < flat.length; i += 2) out.push([flat[i]!, flat[i + 1]!]);
  return out;
}

/** A COCO bbox [x, y, w, h] as the editor's four corners. The export writes
 *  the width as far edge minus near edge. The far edge read here is x + w, and
 *  exporting again computes (x + w) - x, which gives back exactly the same
 *  width (the round-trip test checks it). */
function boxCorners(bbox: unknown): Point[] | null {
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(isCoordinate)) return null;
  const [x, y, w, h] = bbox as [number, number, number, number];
  return [
    [x, y],
    [x + w, y],
    [x + w, y + h],
    [x, y + h],
  ];
}

/** The geometry of an annotation whose type the file declares, read from the
 *  field where the export writes that type's geometry, or null when missing. */
function declaredGeometry(type: EditorAnnotation['type'], a: RawRecord): Point[] | null {
  const seg: unknown = Array.isArray(a.segmentation) ? a.segmentation[0] : null;
  switch (type) {
    case 'polygon':
    case 'mask':
      return pointsOf(seg, 3);
    case 'polyline':
      // Two points are enough for a line.
      return pointsOf(seg, 2);
    case 'point': {
      const kp = a.keypoints;
      return Array.isArray(kp) && isCoordinate(kp[0]) && isCoordinate(kp[1])
        ? [[kp[0], kp[1]]]
        : null;
    }
    case 'bounding_box':
      return boxCorners(a.bbox);
    case 'tag':
    case 'text':
      return [];
  }
}

/**
 * Annotations a reader left out for a specific reason (other than being
 * unreadable), so the import summary can report them. cocoToAnnotations and
 * jsonToAnnotations fill it in when one is passed.
 */
export interface ImportSkips {
  /** Annotations on an image the file does not list, so there is no frame to
   *  put them on. */
  notPlaced: number;
  /** Annotations of a type their label does not allow, described as "a polygon
   *  on the event label Running": the file's type and the workspace's label
   *  disagree. */
  kindConflicts: string[];
  /** Names of labels the workspace does not have, from a custom-JSON file.
   *  Such annotations would load but make every save fail. */
  unknownLabels: string[];
  /** COCO category names that match no label of the workspace, one entry per
   *  annotation (for example "car" when the label is "Car", or "Car " with a
   *  trailing space). The summary uses them to explain why nothing loaded,
   *  rather than only "No annotation in the file could be loaded". */
  unknownCategories: string[];
  /** Not left out, but reported: images with no frame_number (a file from
   *  another tool) whose frame was read from the file name, with the first
   *  one as an example. */
  framesFromNames: { count: number; example: { name: string; frame: number } | null };
  /** Images with no frame_number and no number in their file name. Their
   *  annotations go on frame 0, and the summary reports it. */
  noFrame: number;
  /** Not left out, but reported: outlines given in several parts (a COCO
   *  segmentation that lists more than one polygon), of which only the first
   *  part was loaded. */
  firstPartOnly: number;
  /** Not left out, but reported: masks stored as RLE, which were loaded as
   *  their bounding boxes. */
  boxesForMasks: number;
  /** Not left out, but reported: tags of a file made on sampled frames (such
   *  as 1 fps), loaded over the frames each stands for. How many the file
   *  had, and how many they became. */
  sampledTags: { before: number; after: number } | null;
}

export function emptySkips(): ImportSkips {
  return {
    notPlaced: 0,
    kindConflicts: [],
    unknownLabels: [],
    unknownCategories: [],
    framesFromNames: { count: 0, example: null },
    noFrame: 0,
    firstPartOnly: 0,
    boxesForMasks: 0,
    sampledTags: null,
  };
}

/** Whether a COCO segmentation lists more than one polygon with points. */
function severalParts(seg: unknown): boolean {
  return Array.isArray(seg) && seg.filter((p) => Array.isArray(p) && p.length > 0).length > 1;
}

/** Whether a COCO segmentation is an RLE mask ({ size, counts }) rather than polygons. */
function isRle(seg: unknown): boolean {
  return typeof seg === 'object' && seg !== null && !Array.isArray(seg) && 'counts' in seg;
}

/** The frame number in an image's file name (frame_000010.jpg, 000012.png,
 *  clip/img_45.jpg), taken from its last run of digits, or null. */
function frameInFileName(name: unknown): number | null {
  if (typeof name !== 'string') return null;
  const base = (name.split(/[/\\]/).pop() ?? '').replace(/\.[^.]*$/, '');
  const digits = base.match(/(\d+)\D*$/);
  return digits ? asIndex(Number(digits[1])) : null;
}

const TYPE_NAME: Record<EditorAnnotation['type'], string> = {
  polygon: 'a polygon',
  bounding_box: 'a box',
  point: 'a point',
  polyline: 'a line',
  mask: 'a mask',
  tag: 'an event tag',
  text: 'a text',
};

/** An annotation type in a message: a slice mark on a CT scan. */
function typeName(type: EditorAnnotation['type']): string {
  return type === 'tag' && isScanNow() ? 'a slice mark' : TYPE_NAME[type];
}

/** A label kind in a message: slice mark on a CT scan. */
function kindName(kind: string): string {
  return kind === 'event' && isScanNow() ? 'slice mark' : kind;
}

/** A record inside a record, or {} when it is not one. */
function recordIn(v: unknown): RawRecord {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as RawRecord) : {};
}

type Row = [number, number, number];

function isRow(v: unknown): v is Row {
  return Array.isArray(v) && v.length === 3 && v.every(isFiniteNumber);
}

/**
 * How to convert a CT file in the scan file's own grid back to the editor's
 * coordinates. Such a file (info.scan.coordinates "file", schema 2) uses the
 * uploaded file's slices and voxels, like its 3D mask, so that it lines up
 * with the scan in a radiology tool. The editor shows the slices head first,
 * often mirrored relative to the file.
 */
interface FromFileGrid {
  /** Maps (x, y, 1) on the file's slice to the editor's (x, y). */
  xy: [Row, Row];
  /** The editor's frame is times * (the file's slice) + plus. */
  times: number;
  plus: number;
  /** The picture the editor's coordinates are in. */
  width: number;
  height: number;
}

/** Reads the conversion from the scan file's grid to the editor's. Returns
 *  null for a file already in the editor's coordinates (a video, an older CT
 *  file, or a scan taken in sagittal or coronal slices), and 'unreadable' for
 *  a file that declares the file's grid but does not give the conversion. */
function fromFileGrid(data: RawRecord): FromFileGrid | 'unreadable' | null {
  const scan = recordIn(recordIn(data.info).scan);
  if (scan.coordinates !== 'file') return null;
  const editor = recordIn(scan.editor);
  const rows: unknown[] = Array.isArray(editor.xy_from_file) ? editor.xy_from_file : [];
  const [first, second, ...more] = rows;
  const frame = recordIn(editor.frame_from_file);
  const times = asNumber(frame.times);
  const plus = asNumber(frame.plus);
  const width = asNumber(editor.width);
  const height = asNumber(editor.height);
  if (!isRow(first) || !isRow(second) || more.length > 0) return 'unreadable';
  if (times === null || plus === null || width === null || height === null) return 'unreadable';
  return { xy: [first, second], times, plus, width, height };
}

function toEditorPoint(g: FromFileGrid, [x, y]: Point): Point {
  const [a, b] = g.xy;
  return [a[0] * x + a[1] * y + a[2], b[0] * x + b[1] * y + b[2]];
}

/** The editor's frame for a slice of the file, or null when the slice number
 *  is not valid. */
function toEditorFrame(g: FromFileGrid, slice: unknown): number | null {
  const n = asIndex(slice);
  return n === null ? null : asIndex(Math.round(g.times * n + g.plus));
}

/** Converts a shape's points from the file's grid to the editor's. A box is
 *  rebuilt so that its first corner is still the top left, because a mirrored
 *  grid swaps its sides. */
function toEditorGeometry(
  g: FromFileGrid,
  type: EditorAnnotation['type'],
  geometry: Point[],
): Point[] {
  const moved = geometry.map((p) => toEditorPoint(g, p));
  if (type !== 'bounding_box' || moved.length === 0) return moved;
  const xs = moved.map((p) => p[0]);
  const ys = moved.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ];
}

/** COCO (one sample) -> editor annotations.
 *
 *  Categories map to labels by name. With `byNumber` (a file from this
 *  workspace, whose category ids are its labels' own numbers), they map by
 *  the label's number first, so a label renamed since the export still gets
 *  its annotations. Exported for tests, because this is where a round trip
 *  can lose data. */
/** The sampled frames of the sample a file was made from (info.sample: a
 *  reduced frame rate, or a share of the frames), in the editor's numbers,
 *  with that sample's last frame and its clips. Null for every frame. */
function sampledFramesOf(
  data: RawRecord,
  grid: FromFileGrid | null,
): { frames: number[]; last: number; clips: Clip[] | null } | null {
  const sample = recordIn(recordIn(data.info).sample);
  if (!Array.isArray(sample.frames)) return null;
  const at = (v: unknown) => (grid ? toEditorFrame(grid, v) : asIndex(v));
  const known = (f: number | null): f is number => f !== null;
  const frames = sample.frames
    .map(at)
    .filter(known)
    .sort((a, b) => a - b);
  if (frames.length === 0) return null;
  const clips = Array.isArray(sample.clips)
    ? sample.clips
        .map((c): Clip | null => {
          const ends = Array.isArray(c) ? c.map(at).filter(known) : [];
          return ends.length === 2 ? [Math.min(...ends), Math.max(...ends)] : null;
        })
        .filter((c): c is Clip => c !== null)
    : null;
  const ends = [at(sample.first_frame), at(sample.last_frame)].filter(known);
  return { frames, last: Math.max(frames[frames.length - 1]!, ...ends), clips };
}

/**
 * The tags of a file made on sampled frames, as the sample they are loaded
 * into has them.
 *
 * On sampled frames (a sample at 1 fps keeps one frame in 30), an event is
 * tagged on each frame it is seen on, and a sampled frame stands for the
 * video up to the next one. Loaded as they are into a sample of every frame,
 * an event of five minutes would be 300 tags of one frame, a second apart.
 * So each layer's tags of a label are joined into the stretches they stand
 * for (sampledTagStretches), cut at the file sample's clips. A sample of
 * every frame gets one tag over each stretch, cut at its own frames and
 * clips; a sample of other sampled frames, one tag on each of its frames in
 * the stretch. A stretch with no frame of the sample is kept whole, to be
 * reported as outside it.
 */
function overTheirStretches(
  anns: EditorAnnotation[],
  layers: string[],
  from: { frames: number[]; last: number; clips: Clip[] | null },
  here: FrameWindow,
): { anns: EditorAnnotation[]; layers: string[]; before: number; after: number } {
  const out: EditorAnnotation[] = [];
  const outLayers: string[] = [];
  const groups = new Map<string, { layer: string; tags: EditorAnnotation[] }>();
  anns.forEach((a, i) => {
    const layer = layers[i]!;
    if (a.type !== 'tag') {
      out.push(a);
      outLayers.push(layer);
      return;
    }
    const key = `${layer}\u0001${a.labelId}`;
    const group = groups.get(key) ?? { layer, tags: [] };
    group.tags.push(a);
    groups.set(key, group);
  });
  const kept = here.kept ? [...here.kept].sort((a, b) => a - b) : null;
  let before = 0;
  const start = out.length;
  for (const { layer, tags } of groups.values()) {
    before += tags.length;
    const sorted = [...tags].sort((x, y) => x.frameNumber - y.frameNumber);
    const stretches = sampledTagStretches(tags, from.frames, from.last).flatMap(([a, b]): Clip[] =>
      from.clips
        ? from.clips
            .map(([c, d]): Clip => [Math.max(a, c), Math.min(b, d)])
            .filter(([x, y]) => x <= y)
        : [[a, b]],
    );
    for (const [a, b] of stretches) {
      const first = sorted.find((t) => t.frameNumber >= a && t.frameNumber <= b) ?? sorted[0]!;
      const lo = Math.max(a, here.first);
      const hi = Math.min(b, here.last);
      const pieces: Clip[] = kept
        ? kept.filter((f) => f >= lo && f <= hi).map((f): Clip => [f, f])
        : (here.clips ?? [[lo, hi] as Clip])
            .map(([c, d]): Clip => [Math.max(lo, c), Math.min(hi, d)])
            .filter(([x, y]) => x <= y);
      for (const [s, e] of pieces.length ? pieces : [[a, b] as Clip]) {
        out.push({
          ...first,
          id: newId(),
          frameNumber: s,
          frameStart: e > s ? s : null,
          frameEnd: e > s ? e : null,
        });
        outLayers.push(layer);
      }
    }
  }
  return { anns: out, layers: outLayers, before, after: out.length - start };
}

export function cocoToAnnotations(
  data: RawRecord,
  labels: Label[],
  skips: ImportSkips = emptySkips(),
  byNumber = false,
  /** The frames of the sample the file is loaded into: tags made on other
   *  sampled frames are loaded over the frames they stand for. */
  here: FrameWindow | null = null,
): EditorAnnotation[] {
  const grid = fromFileGrid(data);
  // The file declares the file's grid but not the conversion. Every shape
  // would land in the wrong place, so none is loaded (each counts as
  // unreadable).
  if (grid === 'unreadable') return [];
  const frameByImage = new Map<number, number>();
  const imageListed = new Set<number>();
  for (const im of asRecords(data.images)) {
    const id = asNumber(im.id);
    if (id === null) continue;
    imageListed.add(id);
    // A frame number the server cannot store counts as missing, and the
    // image's shapes are skipped.
    let frame: number | null;
    if (grid) {
      // Convert the file's slice to the editor's frame. Without frame_number,
      // use editor_slice, the editor's slice counted from 1.
      const shown = asNumber(im.editor_slice);
      frame =
        im.frame_number !== undefined
          ? toEditorFrame(grid, im.frame_number)
          : shown !== null
            ? asIndex(shown - 1)
            : null;
    } else if (im.frame_number !== undefined) frame = asIndex(im.frame_number);
    else {
      // No frame number at all (a file from another tool): use the number in
      // the file name, or else frame 0. Both cases are reported.
      frame = frameInFileName(im.file_name);
      if (frame !== null) {
        skips.framesFromNames.count += 1;
        skips.framesFromNames.example ??= { name: String(im.file_name), frame };
      } else {
        frame = 0;
        skips.noFrame += 1;
      }
    }
    if (frame !== null) frameByImage.set(id, frame);
  }
  const nameByCat = new Map<number, string>();
  const eventCats = new Set<number>();
  const freeCats = new Set<number>();
  const flagged = marksFreeText(data);
  for (const c of asRecords(data.categories)) {
    const id = asNumber(c.id);
    if (id !== null && typeof c.name === 'string') nameByCat.set(id, c.name);
    // Older exports, which have no annotation_type, mark events only here.
    if (id !== null && c.supercategory === 'event') eventCats.add(id);
    if (id !== null && isFreeTextCategory(c, flagged)) freeCats.add(id);
  }
  const labelByName = new Map(labels.map((l) => [l.name, l]));
  // A file from another workspace uses that workspace's label numbers, so it
  // is matched by name only.
  const labelByNumber = new Map(
    byNumber ? labels.flatMap((l) => (l.category_id != null ? [[l.category_id, l]] : [])) : [],
  );
  // Free-text annotations go to this workspace's free-text label, whatever
  // either label is called.
  const freeLabel = labels.find((l) => l.free_text);

  const out: EditorAnnotation[] = [];
  // The layer each annotation comes from, kept in step with `out`.
  const layers: string[] = [];
  for (const a of asRecords(data.annotations)) {
    const catId = asNumber(a.category_id);
    const labelName = catId !== null ? nameByCat.get(catId) : undefined;
    const label =
      catId !== null && freeCats.has(catId) && freeLabel
        ? freeLabel
        : ((catId !== null ? labelByNumber.get(catId) : undefined) ??
          (labelName ? labelByName.get(labelName) : undefined));
    // A category that matches no current label is skipped, and its name is
    // reported.
    if (!label) {
      const id = a.category_id;
      const idText =
        typeof id === 'string' || typeof id === 'number'
          ? String(id)
          : id === undefined || id === null
            ? '(none)'
            : JSON.stringify(id);
      skips.unknownCategories.push(labelName !== undefined ? labelName : `category ${idText}`);
      continue;
    }

    let type: EditorAnnotation['type'];
    let geometry: Point[];
    const seg: unknown = Array.isArray(a.segmentation) ? a.segmentation[0] : null;
    // The annotation type declared in the file, when present (this platform's
    // export always writes it). Guessing the type from the geometry is
    // unreliable: a 3-point polyline would come back as a closed polygon, a
    // 2-point one as a box, and a mask as a polygon.
    const declared =
      typeof a.annotation_type === 'string' && VALID_TYPES.has(a.annotation_type)
        ? (a.annotation_type as EditorAnnotation['type'])
        : null;
    // Whether the annotation is an event or a shape is decided by the type
    // declared in the file and by the workspace's label. The category's
    // "event" marker is used only for an older file that declares no type, on
    // a label whose kind is not known. When the declared type and the label
    // disagree, the annotation is left out and reported, because either choice
    // would change what it is.
    const words = typeof a.text === 'string' ? a.text.trim() : '';
    if (declared !== null && (declared === 'text') !== (label.label_type === 'text')) {
      skips.kindConflicts.push(
        `${typeName(declared)} on the ${kindName(label.label_type)} label "${label.name}"`,
      );
      continue;
    }
    const declaredEvent = declared === null ? null : declared === 'tag';
    const labelEvent =
      label.label_type === 'event' ? true : label.label_type === 'shape' ? false : null;
    if (declaredEvent !== null && labelEvent !== null && declaredEvent !== labelEvent) {
      skips.kindConflicts.push(
        `${typeName(declared!)} on the ${kindName(labelEvent ? 'event' : 'shape')} label "${label.name}"`,
      );
      continue;
    }
    const isEvent = declaredEvent ?? labelEvent ?? (catId !== null && eventCats.has(catId));
    // An event tag has a frame and a label but no geometry, so it must be
    // recognised before the geometry branches below, which would otherwise
    // reject it as shapeless and drop it silently.
    if (isEvent && declared !== 'text') {
      type = 'tag';
      geometry = [];
    } else if (declared) {
      // Use the geometry of the declared type, or skip the annotation.
      // Guessing another type from other fields (every shape has a bbox)
      // would change its type.
      const g = declaredGeometry(declared, a);
      if (!g) continue;
      type = declared;
      geometry = g;
    } else if (pointsOf(seg, 3)) {
      type = 'polygon';
      geometry = pointsOf(seg, 3)!;
    } else if (
      Array.isArray(a.keypoints) &&
      isCoordinate(a.keypoints[0]) &&
      isCoordinate(a.keypoints[1])
    ) {
      type = 'point';
      geometry = [[a.keypoints[0], a.keypoints[1]]];
    } else if (boxCorners(a.bbox)) {
      type = 'bounding_box';
      geometry = boxCorners(a.bbox)!;
    } else {
      continue;
    }
    // A type guessed from the geometry (in a file that declares none) can
    // still conflict with the label: a shape on a text label, or a text on a
    // label of another kind. The server would refuse it, and with it the
    // whole save.
    if ((type === 'text') !== (label.label_type === 'text')) {
      skips.kindConflicts.push(
        `${typeName(type)} on the ${kindName(label.label_type)} label "${label.name}"`,
      );
      continue;
    }

    const imageId = asNumber(a.image_id);
    // There is no frame to put the shape on when its image is not listed in
    // the file (counted and reported) or is listed with an unusable frame
    // number (skipped). A shape with no image_id at all goes on frame 0.
    if (imageId !== null && !imageListed.has(imageId)) {
      skips.notPlaced += 1;
      continue;
    }
    if (imageId !== null && !frameByImage.has(imageId)) continue;
    // A tag's span (the export writes it for a tag covering several frames).
    const spanned = type === 'tag' || type === 'text';
    const frameOf = (v: unknown) => (grid ? toEditorFrame(grid, v) : asIndex(v));
    const start = spanned ? frameOf(a.frame_start) : null;
    const end = spanned ? frameOf(a.frame_end) : null;
    const span =
      start !== null && end !== null
        ? { frameStart: Math.min(start, end), frameEnd: Math.max(start, end) }
        : {};
    if (
      (type === 'polygon' || type === 'mask' || type === 'polyline') &&
      severalParts(a.segmentation)
    ) {
      skips.firstPartOnly += 1;
    }
    if (type === 'bounding_box' && declared === null && isRle(a.segmentation)) {
      skips.boxesForMasks += 1;
    }
    out.push({
      id: newId(),
      labelId: label.id,
      labelName: label.name,
      labelColor: label.color,
      frameNumber: (imageId !== null ? frameByImage.get(imageId) : undefined) ?? 0,
      type,
      geometry: grid ? toEditorGeometry(grid, type, geometry) : geometry,
      // Words on a text, or on a shape ("left hand"); an event has none.
      ...(type !== 'tag' && words ? { text: words } : {}),
      ...span,
      groupId: asIndex(a.group_id),
      instanceId: asIndex(a.instance_id),
      trackId: asTrackId(a.track_id),
      // The model's score (from SAM2 or a propagation).
      confidence: asScore(a.score),
      source: sourceOf(a.source),
      visible: true,
      // Marked as part of the final set by an export of every layer. What
      // that means depends on who loads the file (see ImportExportMenu).
      ...(a.final === true ? { isFinal: true } : {}),
    });
    layers.push(
      `${a.final === true ? 'final' : 'layer'}\u0000${typeof a.created_by === 'string' ? a.created_by : ''}`,
    );
  }
  const sampled = here ? sampledFramesOf(data, grid) : null;
  const sameFrames =
    sampled != null &&
    here?.kept != null &&
    here.kept.size === sampled.frames.length &&
    sampled.frames.every((f) => here.kept!.has(f));
  if (here && sampled && !sameFrames) {
    const spread = overTheirStretches(out, layers, sampled, here);
    if (spread.before > 0) skips.sampledTags = { before: spread.before, after: spread.after };
    return apartByLayer(spread.anns, spread.layers);
  }
  return apartByLayer(out, layers);
}

/**
 * Keeps the objects of different layers apart in a file of several people's
 * layers (an export of every layer, including the final set).
 *
 * Each person numbers their own groups and instances, so the same number in
 * two layers means two different objects. Loaded as they are, two people's
 * Graspers would merge into one object, and a point and a tag of different
 * labels into one group, which the final set and the agreement figures would
 * then treat as one drawing. Each layer (the person named in created_by, or
 * the final set) keeps its own numbers, and a group or instance number that
 * another layer already uses is replaced by a new one above the file's
 * highest. A file with only one layer is returned unchanged.
 */
function apartByLayer(anns: EditorAnnotation[], layers: string[]): EditorAnnotation[] {
  if (new Set(layers).size < 2) return anns;
  let topGroup = anns.reduce((m, a) => Math.max(m, a.groupId ?? 0), 0);
  const topInstance = new Map<string, number>();
  for (const a of anns) {
    if (a.instanceId != null) {
      topInstance.set(a.labelId, Math.max(topInstance.get(a.labelId) ?? 0, a.instanceId));
    }
  }
  // Which layer first used each number from the file, and the number that
  // each layer's original number was changed to.
  const groupLayer = new Map<number, string>();
  const groups = new Map<string, number>();
  const instanceLayer = new Map<string, string>();
  const instances = new Map<string, number>();
  return anns.map((a, i) => {
    const layer = layers[i]!;
    let groupId = a.groupId ?? null;
    if (groupId !== null) {
      const key = `${layer}\u0000${groupId}`;
      let n = groups.get(key);
      if (n === undefined) {
        const taken = groupLayer.get(groupId);
        if (taken === undefined) groupLayer.set(groupId, layer);
        n = taken === undefined ? groupId : ++topGroup;
        groups.set(key, n);
      }
      groupId = n;
    }
    let instanceId = a.instanceId ?? null;
    if (instanceId !== null) {
      const own = `${a.labelId}\u0000${instanceId}`;
      const key = `${layer}\u0000${own}`;
      let n = instances.get(key);
      if (n === undefined) {
        const taken = instanceLayer.get(own);
        if (taken === undefined) instanceLayer.set(own, layer);
        if (taken === undefined) n = instanceId;
        else {
          n = (topInstance.get(a.labelId) ?? 0) + 1;
          topInstance.set(a.labelId, n);
        }
        instances.set(key, n);
      }
      instanceId = n;
    }
    return groupId === (a.groupId ?? null) && instanceId === (a.instanceId ?? null)
      ? a
      : { ...a, groupId, instanceId };
  });
}

/**
 * For backward compatibility: the older custom-JSON export -> editor
 * annotations. When the workspace's labels are given, an annotation whose
 * label is not among them is left out and named in `skips`, because loading it
 * would make every save fail.
 */
export function jsonToAnnotations(
  data: RawRecord,
  labels?: Label[],
  skips: ImportSkips = emptySkips(),
): EditorAnnotation[] {
  const labelById = labels ? new Map(labels.map((l) => [l.id, l])) : null;
  const out: EditorAnnotation[] = [];
  for (const a of asRecords(data.annotations)) {
    const frameNumber = asIndex(a.frameNumber);
    if (
      typeof a.labelId !== 'string' ||
      frameNumber === null ||
      typeof a.type !== 'string' ||
      !VALID_TYPES.has(a.type) ||
      !isPointList(a.geometry)
    ) {
      continue;
    }
    const label = labelById?.get(a.labelId);
    if (labelById && !label) {
      const named = typeof a.labelName === 'string' && a.labelName.trim() ? a.labelName : a.labelId;
      skips.unknownLabels.push(named.slice(0, 100));
      continue;
    }
    // A text belongs only under a text label, and only texts go under one.
    // Otherwise the server refuses the whole save.
    if (label?.label_type && (a.type === 'text') !== (label.label_type === 'text')) {
      skips.kindConflicts.push(
        `${typeName(a.type as EditorAnnotation['type'])} on the ${kindName(label.label_type)} label "${label.name}"`,
      );
      continue;
    }
    out.push({
      id: newId(),
      labelId: a.labelId,
      // Use the workspace's own name and colour when it has the label, because
      // the file's may predate a rename.
      labelName: label?.name ?? (typeof a.labelName === 'string' ? a.labelName.slice(0, 100) : ''),
      labelColor: label?.color ?? (typeof a.labelColor === 'string' ? a.labelColor : '#888888'),
      frameNumber,
      // Proven by the VALID_TYPES membership check above.
      type: a.type as EditorAnnotation['type'],
      geometry: a.geometry,
      groupId: asIndex(a.groupId),
      instanceId: asIndex(a.instanceId),
      trackId: asTrackId(a.trackId),
      confidence: asScore(a.confidence),
      source: sourceOf(a.source),
      visible: true,
    });
  }
  return out;
}

/** The key by which the server (annotation_service._same_tag) treats two event
 *  tags or texts as the same: type, label, frames, words and layer, but not
 *  group or instance numbers. Null for any other type of annotation. */
function tagIdentity(a: EditorAnnotation): string | null {
  if (a.type !== 'tag' && a.type !== 'text') return null;
  const { geometry } = toPayload(a, '');
  return JSON.stringify([
    a.type,
    a.labelId,
    a.frameNumber,
    geometry,
    a.adjudicatesId ?? null,
    a.isFinal ?? false,
  ]);
}

/**
 * The file's annotations that `layer` (the person's own annotations on the
 * sample) does not already have. The server stores an event tag or text that
 * is identical to one in the layer as that same annotation, so adding it would
 * only show it twice until the save.
 */
export function notAlreadyHeld(
  imported: EditorAnnotation[],
  layer: EditorAnnotation[],
): EditorAnnotation[] {
  const held = new Set(layer.map(tagIdentity).filter((k) => k !== null));
  return imported.filter((a) => {
    const key = tagIdentity(a);
    return key === null || !held.has(key);
  });
}

/**
 * Renumbers a file's annotations so they can be added beside `existing`.
 *
 * Each group in the file becomes a new group above every existing one, and
 * each instance of a label a new instance above that label's highest. Without
 * this, the file's group 3 would join the group 3 already drawn, and
 * propagation, fine-tuning and "delete this group" would treat the two as one
 * object. Annotations that share a group in the file still share one.
 */
export function withFreshIdentities(
  imported: EditorAnnotation[],
  existing: EditorAnnotation[],
): EditorAnnotation[] {
  let nextGroup = existing.reduce((m, a) => Math.max(m, a.groupId ?? 0), 0) + 1;
  const topInstance = new Map<string, number>();
  for (const a of existing) {
    if (a.instanceId != null) {
      topInstance.set(a.labelId, Math.max(topInstance.get(a.labelId) ?? 0, a.instanceId));
    }
  }
  const groups = new Map<number, number>();
  const instances = new Map<string, number>();
  return imported.map((a) => {
    let groupId = a.groupId ?? null;
    if (groupId !== null) {
      if (!groups.has(groupId)) groups.set(groupId, nextGroup++);
      groupId = groups.get(groupId)!;
    }
    let instanceId = a.instanceId ?? null;
    if (instanceId !== null) {
      const key = `${a.labelId}\u0000${instanceId}`;
      if (!instances.has(key)) {
        const fresh = (topInstance.get(a.labelId) ?? 0) + 1;
        topInstance.set(a.labelId, fresh);
        instances.set(key, fresh);
      }
      instanceId = instances.get(key)!;
    }
    return { ...a, groupId, instanceId };
  });
}

/** The sample's frames, first to last, which are the frames where the editor
 *  can show an annotation. `wholeVideo` is true when they cover the whole
 *  video. */
export interface FrameWindow {
  first: number;
  last: number;
  wholeVideo: boolean;
  /** On a sample made of clips, the frame ranges actually in the sample. */
  clips?: Clip[] | null;
  /** On a sample at a reduced frame rate, the frames it keeps, which are the
   *  only ones the editor can reach. */
  kept?: ReadonlySet<number> | null;
}

/** A file's annotations, sorted into those a save would accept and those it
 *  would not. */
export interface ImportCheck {
  /** Can be loaded, reached and saved. */
  ok: EditorAnnotation[];
  /** More vertices than one shape may have (MAX_POINTS_PER_ANNOTATION). */
  tooManyPoints: EditorAnnotation[];
  /** Text longer than allowed (MAX_TEXT_LENGTH). The server would refuse the
   *  whole save without saying which annotation caused it. */
  tooLongText: EditorAnnotation[];
  /** On a frame outside the sample's frames, or a tag whose span reaches
   *  outside them. The server would store them, but nobody could ever reach
   *  them in the editor. */
  outOfWindow: EditorAnnotation[];
}

/**
 * Sorts what was read from a file into what can be loaded and what cannot.
 *
 * Taking everything would let in annotations the server always refuses (such
 * as a polygon of 7,000 points), leaving the person with work they can neither
 * save nor easily find. When `window` is null, the video's length is not known
 * and frames are not checked.
 */
export function checkImport(anns: EditorAnnotation[], window: FrameWindow | null): ImportCheck {
  const out: ImportCheck = { ok: [], tooManyPoints: [], tooLongText: [], outOfWindow: [] };
  for (const a of anns) {
    if (a.geometry.length > MAX_POINTS_PER_ANNOTATION) out.tooManyPoints.push(a);
    // By character, as the server counts: an emoji is one.
    else if (a.text && [...a.text].length > MAX_TEXT_LENGTH) out.tooLongText.push(a);
    else if (window && framesOutside(a, window).length > 0) out.outOfWindow.push(a);
    else out.ok.push(a);
  }
  return out;
}

/** Frame numbers formatted for a sentence: sorted, with consecutive runs joined
 *  ("3, 10 to 14, 900"), and after `max` items, a count of the rest. */
export function describeFrames(
  frames: number[],
  max = 5,
  show: (frame: number) => number = frameNaming().show,
): string {
  const sorted = [...new Set(frames)].sort((x, y) => x - y);
  const runs: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j += 1;
    runs.push(i === j ? `${show(sorted[i]!)}` : `${show(sorted[i]!)} to ${show(sorted[j]!)}`);
    i = j + 1;
  }
  if (runs.length <= max) return runs.join(', ');
  return `${runs.slice(0, max).join(', ')} and ${runs.length - max} more`;
}

/** The frames of an annotation (its own frame and a tag's span ends) that fall
 *  outside the window.
 *
 *  On a sample made of clips, a frame outside the clip of the annotation's own
 *  frame also counts, because a tag across two clips would cover the gap
 *  between them. On a sample at a reduced frame rate, the annotation's own
 *  frame counts when the sample does not keep it: a shape stored there could
 *  never be reached, because stepping with D stops at the kept frame before
 *  it. A span may end between kept frames, since the server accepts that (a
 *  span from 42 to 50 is fine on a 10 fps sample that keeps frames 0, 3, 6 ...). */
function framesOutside(a: EditorAnnotation, window: FrameWindow): number[] {
  const own = window.clips ? clipHolding(window.clips, a.frameNumber) : null;
  return [a.frameNumber, a.frameStart, a.frameEnd].filter(
    (f): f is number =>
      f != null &&
      (f < window.first ||
        f > window.last ||
        (window.clips != null && (!own || f < own[0] || f > own[1])) ||
        (window.kept != null && f === a.frameNumber && !window.kept.has(f))),
  );
}

/** A picture size in pixels. */
export interface Size {
  width: number;
  height: number;
}

/** The video or scan open in the editor: its dataset, and the picture size
 *  annotations are drawn in (the viewport's videoSize). */
export interface ImportTarget {
  datasetId: string;
  width: number;
  height: number;
  /** The video's own size, when known. Shapes are stored at 720 pixels high,
   *  so a 1080p video's shapes are at 1280×720. */
  native?: Size | null;
  /** Whether a file at another size with the same proportions is scaled
   *  (videos), rather than refused (CT scans). */
  mayScale?: boolean;
}

/** Why a COCO file belongs to a different video or scan from the one open:
 *  its pictures are a different size, so its coordinates would be in the wrong
 *  place ("size"), or they are the same size but from another dataset
 *  ("dataset"). Or its pictures are another size with the same proportions,
 *  and its coordinates are scaled to fit ("scaled"). */
export type OtherSource =
  | {
      kind: 'size' | 'dataset';
      /** The dataset the file names, if it names one. */
      name: string | null;
    }
  | {
      kind: 'scaled';
      name: string | null;
      /** The size of the file's pictures. */
      from: Size;
      /** The file is at the video's own size (a file made on the original
       *  video, or exported at its size), so nothing about it is unusual. */
      own: boolean;
      /** The file names another dataset. */
      otherDataset: boolean;
    };

/** Two sizes the same within 2 px: older exports rounded the width
 *  differently. */
function sameSize(a: Size, b: Size): boolean {
  return Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
}

/** The size of the file's pictures when they all have one, for scaling: null
 *  when they have several, or the proportions are not those of `here` (within
 *  1%). The video's own size always counts as the same proportions. */
function scalableSize(sizes: Size[], here: ImportTarget): { from: Size; own: boolean } | null {
  const from = sizes[0];
  if (!from || from.width <= 0 || from.height <= 0) return null;
  if (!sizes.every((s) => sameSize(s, from))) return null;
  const own = !!here.native && sameSize(from, here.native);
  const ratio = here.width / from.width / (here.height / from.height);
  return own || Math.abs(ratio - 1) <= 0.01 ? { from, own } : null;
}

/**
 * Checks whether a COCO file was made for another video or scan, and returns
 * why (or null when it was not). Loading such a file without a warning would
 * put its outlines in the wrong place, possibly off the picture.
 *
 * The check uses what every export writes: info.dataset, and each image's
 * width and height (the size of the picture the coordinates are in). For a CT
 * file in the scan file's grid, those are the file's dimensions, and the
 * editor's picture size is in the file's scan block. A file from this dataset
 * is accepted as it is, and so is a file that gives neither, as an older or
 * hand-made file may. With mayScale, a file whose pictures are another size
 * with the same proportions is scaled, whichever dataset it is from.
 */
export function otherSource(data: RawRecord, here: ImportTarget | null): OtherSource | null {
  if (!here) return null;
  const ds = fileDataset(data);
  const sameDataset = ds.id === here.datasetId;
  const name = typeof ds.name === 'string' && ds.name.trim() ? ds.name.trim() : null;
  const grid = fromFileGrid(data);
  const pictures = grid && grid !== 'unreadable' ? [grid] : asRecords(data.images);
  if (here.width > 0 && here.height > 0) {
    const sizes = pictures.flatMap((im) => {
      const width = asNumber(im.width);
      const height = asNumber(im.height);
      return width !== null && height !== null ? [{ width, height }] : [];
    });
    if (sizes.some((s) => !sameSize(s, here))) {
      const scale = here.mayScale && grid === null ? scalableSize(sizes, here) : null;
      if (scale) {
        return {
          kind: 'scaled',
          name,
          ...scale,
          otherDataset: !sameDataset && typeof ds.id === 'string',
        };
      }
      if (!sameDataset) return { kind: 'size', name };
    }
  }
  if (sameDataset) return null;
  return typeof ds.id === 'string' ? { kind: 'dataset', name } : null;
}

/** The annotations of a file whose pictures are `from`, moved to pictures of
 *  size `to`: each x is multiplied by to.width / from.width, each y by
 *  to.height / from.height. */
export function scaleAnnotations(
  anns: EditorAnnotation[],
  from: Size,
  to: Size,
): EditorAnnotation[] {
  const sx = to.width / from.width;
  const sy = to.height / from.height;
  return anns.map((a) =>
    a.geometry.length === 0
      ? a
      : { ...a, geometry: a.geometry.map(([x, y]): Point => [x * sx, y * sy]) },
  );
}

/** A picture size for a sentence: "1920×1080". */
export function sizeText(size: Size): string {
  return `${Math.round(size.width)}×${Math.round(size.height)}`;
}

/** The open video or scan's frames: the video's frame rate (null when not
 *  known) and how many frames, or slices, it has (null when not known). */
export interface TargetFrames {
  fps: number | null;
  frameCount: number | null;
}

/** A frame rate for a sentence: "25", "29.97". */
function fpsText(fps: number): string {
  return formatNumber(Math.round(fps * 100) / 100);
}

/**
 * Why a file's frame numbers are not those of the open video or scan, or
 * null when they are, or when the file does not say.
 *
 * A file this platform wrote gives its video's frame rate and frame count
 * (info.video), or its scan's slice count (info.scan). Frame N is the same
 * picture here only when both match: at another frame rate it is another
 * moment, and in a video of another length, another picture. A file that
 * gives neither is checked by its frames only (framesPastTheEnd).
 */
export function otherFrames(data: RawRecord, here: TargetFrames): string | null {
  const f = frameNaming();
  const info = recordIn(data.info);
  let fileFps: number | null = null;
  let fileCount: number | null;
  if (f.thing === 'scan') {
    const scan = recordIn(info.scan);
    // A file on the scan file's grid gives the editor's slice count apart.
    fileCount = asNumber(
      scan.coordinates === 'file' ? recordIn(scan.editor).slices : scan.slice_count,
    );
  } else {
    const video = recordIn(info.video);
    fileFps = asNumber(video.fps);
    fileCount = asNumber(video.frame_count);
  }
  const wrong = `its annotations would be on the wrong ${f.words}.`;
  if (fileFps && here.fps && Math.abs(fileFps - here.fps) > 0.01) {
    return (
      `This file is for a ${f.thing} at ${fpsText(fileFps)} fps, and this ${f.thing} is at ` +
      `${fpsText(here.fps)} fps: ${wrong}`
    );
  }
  if (fileCount && here.frameCount && fileCount !== here.frameCount) {
    return (
      `This file is for a ${f.thing} of ${formatNumber(fileCount)} ${f.words}, and this ` +
      `${f.thing} has ${formatNumber(here.frameCount)}: ${wrong}`
    );
  }
  return null;
}

/** The frames of the annotations that are past the end of a video or scan of
 *  `frameCount` frames: their own frames, and the ends of their spans. */
export function framesPastTheEnd(anns: readonly EditorAnnotation[], frameCount: number): number[] {
  return anns.flatMap((a) =>
    [a.frameNumber, a.frameStart, a.frameEnd].filter(
      (f): f is number => f != null && f >= frameCount,
    ),
  );
}

/** Why a file with annotations past the end of the video or scan is refused. */
export function pastTheEndReason(frames: number[], frameCount: number): string {
  const f = frameNaming();
  return (
    `This file has annotations past the end of this ${f.thing} (its last ${f.word} is ` +
    `${f.show(frameCount - 1)}): on ${f.words} ${describeFrames(frames)}. Its ${f.word} ` +
    `numbers are not those of this ${f.thing}.`
  );
}

/** The dataset a COCO file names as its source (info.dataset), unchecked. */
function fileDataset(data: RawRecord): RawRecord {
  const info = typeof data.info === 'object' && data.info !== null ? (data.info as RawRecord) : {};
  return typeof info.dataset === 'object' && info.dataset !== null
    ? (info.dataset as RawRecord)
    : {};
}

/** The id of the dataset a COCO file was made from, if the file gives one. */
export function fileDatasetId(data: RawRecord): string | null {
  const id = fileDataset(data).id;
  return typeof id === 'string' && id ? id : null;
}

/** Whether the file marks which category is Free text (current exports do). */
function marksFreeText(data: Record<string, unknown>): boolean {
  return asRecords(data.categories).some((c) => c.free_text === true);
}

/** Whether a COCO category is a workspace's Free text label. In a file that
 *  marks Free text, only the marked category counts, because Free text may
 *  have been renamed and a text label may now have that name. In an older
 *  file without the mark, the text category named "Free text" counts. */
function isFreeTextCategory(c: Record<string, unknown>, flagged: boolean): boolean {
  return flagged ? c.free_text === true : c.supercategory === 'text' && c.name === 'Free text';
}

/** Whether a COCO file contains Free text annotations. The workspace may not
 *  have its Free text label yet, because the label is created the first time
 *  someone there opens Text mode. */
export function holdsFreeText(data: Record<string, unknown>): boolean {
  const flagged = marksFreeText(data);
  return asRecords(data.categories).some((c) => isFreeTextCategory(c, flagged));
}

/** One sentence per kind of annotation left out, saying how many and why. */
export function leftOutReasons(check: ImportCheck, window: FrameWindow | null): string[] {
  const reasons: string[] = [];
  const n = (count: number, one: string, many: string) =>
    `${formatNumber(count)} ${count === 1 ? one : many}`;
  if (check.outOfWindow.length > 0 && window) {
    const frames = describeFrames(check.outOfWindow.flatMap((a) => framesOutside(a, window)));
    const f = frameNaming();
    const where = window.clips
      ? f.thing === 'scan'
        ? "outside this sample's slice ranges"
        : "outside this sample's clips"
      : window.kept
        ? 'this sample leaves out at its reduced frame rate'
        : window.wholeVideo
          ? `past the end of the ${f.thing} (its last ${f.word} is ${f.show(window.last)})`
          : `outside this sample's ${f.words} (${f.show(window.first)} to ${f.show(window.last)})`;
    reasons.push(
      `${n(check.outOfWindow.length, 'annotation is', 'annotations are')} on ${f.words} ${where}: ` +
        `${frames}.`,
    );
  }
  if (check.tooManyPoints.length > 0) {
    reasons.push(
      `${n(check.tooManyPoints.length, 'shape has', 'shapes have')} more than ` +
        `${formatNumber(MAX_POINTS_PER_ANNOTATION)} points, the most one shape may have.`,
    );
  }
  if (check.tooLongText.length > 0) {
    const frames = describeFrames(check.tooLongText.map((a) => a.frameNumber));
    reasons.push(
      `${n(check.tooLongText.length, 'annotation has', 'annotations have')} text longer than ` +
        `${formatNumber(MAX_TEXT_LENGTH)} characters, the most one may have: ` +
        `on ${frameNaming().words} ${frames}.`,
    );
  }
  return reasons;
}
