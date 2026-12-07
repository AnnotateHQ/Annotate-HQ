/**
 * How frames are named in the UI. A video has frames, counted from 0 as
 * stored. A CT scan has slices, counted from 1 as radiology does ("image 1 of
 * 120", starting from the highest slice). The stored frame number stays the
 * same: only the number shown is one more, and a typed number is converted
 * back the same way. The container is named too: the video, or the scan.
 */
import { useScanStore } from '../stores/editor/scanStore';
import { useWorkspaceKindStore } from '../stores/workspaceKindStore';
import type { WorkspaceKind } from '../types';
import { formatNumber } from './formatNumber';

export interface FrameNaming {
  word: 'frame' | 'slice';
  Word: 'Frame' | 'Slice';
  words: 'frames' | 'slices';
  Words: 'Frames' | 'Slices';
  /** What contains them. */
  thing: 'video' | 'scan';
  Thing: 'Video' | 'Scan';
  /** The number shown for a stored frame. */
  show: (frame: number) => number;
  /** The stored frame for a number typed. */
  read: (shown: number) => number;
  /** "12 frames", "1 slice". */
  count: (n: number) => string;
  /** "frames 0 to 99", "slices 1 to 100" (takes stored frame numbers). */
  span: (from: number, to: number) => string;
}

function naming(scan: boolean): FrameNaming {
  const word = scan ? 'slice' : 'frame';
  const words = scan ? 'slices' : 'frames';
  const show = scan ? (f: number) => f + 1 : (f: number) => f;
  return {
    word,
    Word: scan ? 'Slice' : 'Frame',
    words,
    Words: scan ? 'Slices' : 'Frames',
    thing: scan ? 'scan' : 'video',
    Thing: scan ? 'Scan' : 'Video',
    show,
    read: scan ? (n) => n - 1 : (n) => n,
    count: (n) => `${formatNumber(n)} ${n === 1 ? word : words}`,
    span: (from, to) => `${words} ${show(from)} to ${show(to)}`,
  };
}

const FRAMES = naming(false);
const SLICES = naming(true);

/** The naming for a dataset of this kind (outside the editor). */
export function namingFor(kind: WorkspaceKind | null | undefined): FrameNaming {
  return kind === 'ct' ? SLICES : FRAMES;
}

/** The naming for the dataset open in the editor. It switches to slices as
 *  soon as the page knows the dataset is a CT scan (scanStore.isScan), whether
 *  or not its voxels have loaded. Outside the editor, it follows the kind of
 *  the open workspace (for its models and its training). */
export function useFrameNaming(): FrameNaming {
  const scan = useScanStore((s) => s.isScan || s.datasetId !== null);
  const ctWorkspace = useWorkspaceKindStore((s) => s.kind === 'ct');
  return scan || ctWorkspace ? SLICES : FRAMES;
}

/** The same, outside React. */
export function frameNaming(): FrameNaming {
  const s = useScanStore.getState();
  const ctWorkspace = useWorkspaceKindStore.getState().kind === 'ct';
  return s.isScan || s.datasetId !== null || ctWorkspace ? SLICES : FRAMES;
}

/** Whether the editor shows a CT scan (slices), outside React. */
export function isScanNow(): boolean {
  return frameNaming().word === 'slice';
}

/** The toast after a range is tagged: "Tagged 5 frames (10–14)", or for a
 *  scan, "Tagged 5 slices (11–15)". */
export function taggedText(count: number, from: number, to: number): string {
  const n = frameNaming();
  return `Tagged ${n.count(count)} (${n.show(from)}\u2013${n.show(to)})`;
}

/** "frame 12", or for a scan "slice 13" (takes a stored frame number). */
export function frameName(frame: number): string {
  const n = frameNaming();
  return `${n.word} ${formatNumber(n.show(frame))}`;
}

/** "frame 3" or "frames 3 to 9", or for a scan "slice 4" or "slices 4 to 10". */
export function stretchName(from: number, to: number): string {
  return from === to ? frameName(from) : frameNaming().span(from, to);
}
