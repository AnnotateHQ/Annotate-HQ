import type { Point } from '@/lib/geometry';

export type ToolId =
  | 'select'
  | 'ai_tools'
  /** CT scans only: paint or erase an object with a brush, on any of the
   *  three views. */
  | 'paint'
  | 'erase'
  | 'polygon'
  | 'rectangle'
  | 'point'
  | 'tag'
  | 'issue'
  | 'group'
  | 'slice'
  | 'mark_start'
  | 'mark_end';

export type WorkspaceMode = 'standard' | 'events' | 'text';
export type SidebarTab = 'objects' | 'labels' | 'issues' | 'final';
export type ColorByMode = 'label' | 'instance' | 'group' | 'annotator';

export interface EditorAnnotation {
  id: string;
  labelId: string;
  labelName: string;
  labelColor: string;
  frameNumber: number;
  type: 'polygon' | 'bounding_box' | 'point' | 'tag' | 'polyline' | 'mask' | 'text';
  // [x, y] pairs in the annotation coordinate space (tuple-typed: see Point).
  geometry: Point[];
  groupId?: number | null;
  instanceId?: number | null;
  frameStart?: number | null;
  frameEnd?: number | null;
  /** What was written, on a text annotation. */
  text?: string;
  trackId?: string | null;
  confidence?: number | null;
  source: 'manual' | 'sam2' | 'propagated' | 'detected' | 'segmented';
  createdById?: string | null;
  /** On a reviewer's own annotation: the annotation it corrects. Kept on every
   *  save, since a save sends the author's whole set. */
  adjudicatesId?: string | null;
  /** Whether the annotation is part of the sample's final set, built from the
   *  annotators' work. One reviewer or manager has the final set at a time,
   *  and their editor treats it as their own. */
  isFinal?: boolean;
  /** A final-set shape as it was built from the annotators' work (the server
   *  keeps where it came from). It counts as drawn in the final set whatever
   *  its source, also once a Track run has tied it to an object. */
  built?: boolean;
  /** The row's `updated_at` as the server last reported it (loaded, or
   *  returned by a save); null for one the server has never stored. Sent back
   *  on save so a copy older than the server's is refused, not saved over it. */
  serverUpdatedAt?: string | null;
  visible: boolean;
}

export interface HistoryEntry {
  annotations: EditorAnnotation[];
}
