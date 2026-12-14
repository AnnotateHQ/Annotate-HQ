/**
 * The numbers the Insights page shows, worked out from each sample's events,
 * objects and texts (api/insights): how long each event lasts, which event
 * follows which, the share of each event's frames on which each object
 * appears, which objects are drawn together, and the texts found by a search.
 * Pure, so the page only draws.
 */
import type { InsightLabel, Insights, InsightSample, InsightText } from '../api/insights';
import { formatNumber } from './formatNumber';
import { clipsSummary, framesInClips } from './sampleClips';
import { formatFps } from './streamQuality';

/** What kind of sample it is, in the words of the dataset page: "3 clips, 1,250
 *  frames", "Sampled, 1 fps", "2 clips, 90 frames · Sampled, 1 fps", "Frames 100
 *  to 900", "Full video". */
export function sampleKindText(s: InsightSample, scan: boolean): string {
  const sampled = (): string =>
    s.kept_fps != null && !scan
      ? `Sampled, ${formatFps(s.kept_fps)} fps`
      : `Sampled, ${formatNumber(s.kept_frames ?? 0)} ${scan ? 'slices' : 'frames'}`;
  const isSampled = s.kind === 'keyframes' || s.kind === 'reduced_fps';
  if (s.clips) {
    const summary = clipsSummary(s.clips, scan);
    return isSampled ? `${summary} · ${sampled()}` : summary;
  }
  if (isSampled) return sampled();
  if (s.kind === 'frame_range') {
    return scan ? `Slices ${s.start + 1} to ${s.end + 1}` : `Frames ${s.start} to ${s.end}`;
  }
  return scan ? 'Whole scan' : 'Full video';
}

/** The frames a sample covers: its clips' frames for a sample of clips, else its range. */
export function sampleFrames(s: InsightSample): number {
  return s.clips ? framesInClips(s.clips) : s.end - s.start + 1;
}

export interface DurationStats {
  label: InsightLabel;
  /** Each occurrence's length in seconds, with where it is. */
  occurrences: { seconds: number; sample: InsightSample; start: number; end: number }[];
  median: number;
  min: number;
  max: number;
  /** In how many samples it occurs. */
  samples: number;
}

/** The median of numbers (the mean of the two middle ones for an even count). */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** An event's length in seconds: its frames, first and last included, at the video's rate. */
function eventSeconds(start: number, end: number, fps: number): number {
  return (end - start + 1) / (fps > 0 ? fps : 25);
}

/** How long each event label lasts, over every occurrence, in label order.
 *  Labels that never occur are left out. */
export function durations(data: Insights): DurationStats[] {
  const out: DurationStats[] = [];
  for (const label of data.event_labels) {
    const occurrences = data.samples.flatMap((s) =>
      s.events
        .filter((e) => e.label_id === label.id)
        .map((e) => ({
          seconds: eventSeconds(e.start, e.end, s.fps),
          sample: s,
          start: e.start,
          end: e.end,
        })),
    );
    if (occurrences.length === 0) continue;
    const secs = occurrences.map((o) => o.seconds);
    out.push({
      label,
      occurrences,
      median: median(secs),
      min: Math.min(...secs),
      max: Math.max(...secs),
      samples: new Set(occurrences.map((o) => o.sample.sample_id)).size,
    });
  }
  return out;
}

/**
 * Which event follows which: for each sample, its events in order of start,
 * and each change from one label to another counted once (A then B). An event
 * of the same label right after another (A then A) is not a change. Returns
 * counts[from][to].
 */
export function transitions(data: Insights): Record<string, Record<string, number>> {
  const counts: Record<string, Record<string, number>> = {};
  for (const s of data.samples) {
    const ordered = [...s.events].sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < ordered.length; i++) {
      const from = ordered[i - 1]!.label_id;
      const to = ordered[i]!.label_id;
      if (from === to) continue;
      counts[from] ??= {};
      counts[from][to] = (counts[from][to] ?? 0) + 1;
    }
  }
  return counts;
}

/** The share (0 to 1) of an event label's frames with shapes on which a shape
 *  label appears, or null when the event has no frames with shapes. */
export function presenceShare(data: Insights, eventId: string, shapeId: string): number | null {
  const p = data.presence[eventId];
  if (!p || p.frames === 0) return null;
  return (p.by_label[shapeId] ?? 0) / p.frames;
}

/** A length of time people read: "45 s", "4 min 12 s", "1 h 05 min". */
export function formatSeconds(seconds: number): string {
  // A text or an object on a few frames lasts a fraction of a second.
  if (seconds > 0 && seconds < 0.5) return 'under 1 s';
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r ? `${m} min ${r} s` : `${m} min`;
  }
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return `${h} h ${String(m).padStart(2, '0')} min`;
}

/** An event's length on the durations chart: tenths of a second under 10 s,
 *  hundredths under 0.1 s, so short events and the scale's marks are told
 *  apart; formatSeconds above. */
export function formatDuration(seconds: number): string {
  if (seconds <= 0 || seconds >= 10) return formatSeconds(seconds);
  return `${seconds.toFixed(seconds < 0.1 ? 2 : 1)} s`;
}

const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * A text cell a spreadsheet shows as written. Excel or LibreOffice evaluates a
 * cell starting with "=", "+", "-" or "@" as a formula; an apostrophe in front
 * stops that. In a language whose list separator is ";", the cell is also split
 * at each ";", so the same goes after a ";". Same rule as the server's exports.
 */
function spreadsheetSafe(text: string): string {
  const t = text.replace(/;(?=\s*[=+\-@\t\r])/g, ";'");
  return FORMULA_START.test(t) || FORMULA_START.test(t.trimStart()) ? `'${t}` : t;
}

/** A CSV text from rows, quoting what needs it. Numbers are written as they are. */
export function toCsv(rows: (string | number)[][]): string {
  const cell = (v: string | number) => {
    const t = typeof v === 'number' ? String(v) : spreadsheetSafe(v);
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  return rows.map((r) => r.map(cell).join(',')).join('\n') + '\n';
}

/** A stretch's columns: frames from 0 and seconds on a video, slices from 1
 *  and their number on a CT scan, as the page shows them. */
function stretchHead(scan: boolean): string[] {
  return scan ? ['first_slice', 'last_slice', 'slices'] : ['first_frame', 'last_frame', 'seconds'];
}
function stretchCells(start: number, end: number, fps: number, scan: boolean): (string | number)[] {
  return scan
    ? [start + 1, end + 1, end - start + 1]
    : [start, end, eventSeconds(start, end, fps).toFixed(2)];
}

/** Every event occurrence, one row each: what a script reads to redo the analysis. */
export function eventsCsv(data: Insights, scan = false): string {
  const names = new Map(data.event_labels.map((l) => [l.id, l.name]));
  const rows: (string | number)[][] = [
    [
      scan ? 'scan' : 'video',
      'sample',
      scan ? 'slice_mark' : 'event',
      ...stretchHead(scan),
      'layer',
    ],
  ];
  for (const s of data.samples) {
    for (const e of s.events) {
      rows.push([
        s.dataset_name,
        s.sample_name,
        names.get(e.label_id) ?? e.label_id,
        ...stretchCells(e.start, e.end, s.fps, scan),
        s.layer,
      ]);
    }
  }
  return toCsv(rows);
}

/** The share of each event's frames on which each object appears. */
export function presenceCsv(data: Insights, scan = false): string {
  const rows: (string | number)[][] = [
    [
      scan ? 'slice_mark' : 'event',
      scan ? 'slices_with_shapes' : 'frames_with_shapes',
      ...data.shape_labels.map((l) => l.name),
    ],
  ];
  for (const ev of data.event_labels) {
    const p = data.presence[ev.id];
    if (!p) continue;
    rows.push([
      ev.name,
      p.frames,
      ...data.shape_labels.map((l) =>
        p.frames ? ((p.by_label[l.id] ?? 0) / p.frames).toFixed(4) : '',
      ),
    ]);
  }
  return toCsv(rows);
}

/** A colour of the blue ramp for a share from 0 to 1 (light for little,
 *  dark for much), and the ink that reads on it. */
export function rampColor(share: number): { fill: string; ink: string } {
  const steps = [
    '#f1f6fd',
    '#cde2fb',
    '#9ec5f4',
    '#6da7ec',
    '#3987e5',
    '#256abf',
    '#184f95',
    '#0d366b',
  ];
  const i = Math.min(steps.length - 1, Math.max(0, Math.round(share * (steps.length - 1))));
  return { fill: steps[i]!, ink: i >= 4 ? '#ffffff' : '#1e293b' };
}

/** The share (0 to 1) of the frames with object A on which object B is drawn too,
 *  or null when A is never drawn. */
export function togetherShare(data: Insights, a: string, b: string): number | null {
  const st = data.shapes[a];
  if (!st || st.frames === 0) return null;
  return (st.together[b] ?? 0) / st.frames;
}

/** A share people read: "25%", "1.5%", "0.04%". Only none is 0% and only all is 100%: a share
 *  just under all reads "99.9%". */
export function formatShare(share: number): string {
  const pct = share * 100;
  if (pct > 99 && pct < 100) return `${Math.min(99.9, Math.round(pct * 10) / 10)}%`;
  if (pct >= 10 || pct === 0) return `${Math.round(pct)}%`;
  if (pct >= 1) return `${pct.toFixed(1)}%`;
  return `${pct.toPrecision(1)}%`;
}

/** Frames covered by stretches, a frame inside several counted once. */
export function framesCovered(stretches: { start: number; end: number }[]): number {
  const s = [...stretches].sort((a, b) => a.start - b.start);
  let total = 0;
  let upTo = -Infinity;
  for (const { start, end } of s) {
    const from = Math.max(start, upTo + 1);
    if (end >= from) total += end - from + 1;
    upTo = Math.max(upTo, end);
  }
  return total;
}

export interface TextLabelStats {
  label: InsightLabel;
  texts: number;
  samples: number;
  /** Seconds covered (on a CT scan, with fps 1, slices). */
  seconds: number;
  /** The share of the samples' time it covers. */
  share: number;
}

/** For each text label in use: its texts, samples and the time it covers. */
export function textLabelStats(data: Insights): TextLabelStats[] {
  const total = data.samples.reduce((n, s) => n + sampleFrames(s) / (s.fps > 0 ? s.fps : 25), 0);
  const out: TextLabelStats[] = [];
  for (const label of data.text_labels) {
    let texts = 0;
    let samples = 0;
    let seconds = 0;
    for (const s of data.samples) {
      const mine = s.texts.filter((t) => t.label_id === label.id);
      if (mine.length === 0) continue;
      texts += mine.length;
      samples += 1;
      seconds += framesCovered(mine) / (s.fps > 0 ? s.fps : 25);
    }
    if (texts === 0) continue;
    out.push({ label, texts, samples, seconds, share: total > 0 ? seconds / total : 0 });
  }
  return out;
}

export interface TextHit {
  sample: InsightSample;
  text: InsightText;
}

/** The texts with every word of the search in them (any case), in order of
 *  video, sample and frame. An empty search finds every text with words. */
export function findTexts(data: Insights, search: string): TextHit[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const hits: TextHit[] = [];
  for (const s of data.samples) {
    for (const t of s.texts) {
      const low = t.text.toLowerCase();
      if (!t.text.trim()) continue;
      if (words.every((w) => low.includes(w))) hits.push({ sample: s, text: t });
    }
  }
  return hits;
}

/** The texts written most often, the same words in any case counted together. */
export function commonTexts(data: Insights, limit = 12): { text: string; count: number }[] {
  const counts = new Map<string, { text: string; count: number }>();
  for (const s of data.samples) {
    for (const t of s.texts) {
      const clean = t.text.trim().replace(/\s+/g, ' ');
      if (!clean) continue;
      const key = clean.toLowerCase();
      const c = counts.get(key);
      if (c) c.count += 1;
      else counts.set(key, { text: clean, count: 1 });
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, limit);
}

/** Each shape label's counts and sizes, one row each. */
export function objectsCsv(data: Insights, scan = false): string {
  const rows: (string | number)[][] = [
    [
      'object',
      'objects',
      scan ? 'slices' : 'frames',
      'samples',
      scan ? 'most_on_a_slice' : 'most_on_a_frame',
      'small_under_32x32',
      'size_p10',
      'size_median',
      'size_p90',
    ],
  ];
  for (const l of data.shape_labels) {
    const st = data.shapes[l.id];
    if (!st) continue;
    const z = st.sizes;
    rows.push([
      l.name,
      st.objects,
      st.frames,
      st.samples,
      st.most_on_a_frame,
      st.small,
      z ? z.p10.toFixed(6) : '',
      z ? z.median.toFixed(6) : '',
      z ? z.p90.toFixed(6) : '',
    ]);
  }
  return toCsv(rows);
}

/** Every stretch on which an object is drawn, one row each. */
export function objectStretchesCsv(data: Insights, scan = false): string {
  const names = new Map(data.shape_labels.map((l) => [l.id, l.name]));
  const rows: (string | number)[][] = [
    [scan ? 'scan' : 'video', 'sample', 'object', ...stretchHead(scan), 'layer'],
  ];
  for (const s of data.samples) {
    for (const o of s.object_stretches) {
      rows.push([
        s.dataset_name,
        s.sample_name,
        names.get(o.label_id) ?? o.label_id,
        ...stretchCells(o.start, o.end, s.fps, scan),
        s.layer,
      ]);
    }
  }
  return toCsv(rows);
}

/** Every text, one row each. */
export function textsCsv(data: Insights, scan = false): string {
  const names = new Map(data.text_labels.map((l) => [l.id, l.name]));
  const rows: (string | number)[][] = [
    [
      scan ? 'scan' : 'video',
      'sample',
      'label',
      ...(scan ? ['first_slice', 'last_slice'] : ['first_frame', 'last_frame']),
      'text',
      'layer',
    ],
  ];
  for (const s of data.samples) {
    for (const t of s.texts) {
      rows.push([
        s.dataset_name,
        s.sample_name,
        names.get(t.label_id) ?? t.label_id,
        scan ? t.start + 1 : t.start,
        scan ? t.end + 1 : t.end,
        t.text,
        s.layer,
      ]);
    }
  }
  return toCsv(rows);
}
