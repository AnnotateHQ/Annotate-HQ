import type { BaseSize } from './ai';

export interface User {
  id: string;
  email: string;
  full_name: string;
  is_active: boolean;
  is_superuser: boolean;
  created_at: string;
}

export interface TokenResponse {
  /** The refresh token is not here: it travels in an HttpOnly cookie. */
  access_token: string;
  token_type: string;
}

/** A member's role in an organization, highest first. */
export type OrgRole = 'owner' | 'admin' | 'manager' | 'annotator';

export interface Organization {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  logo_url: string | null;
  created_at: string;
  my_role: OrgRole;
  /** How many of its workspaces are of each kind (only in the list of the
   *  user's organizations). */
  workspace_kinds?: Partial<Record<WorkspaceKind, number>>;
}

/** What a workspace is for: video or CT scans. */
export type WorkspaceKind = 'video' | 'ct';

export interface OrganizationMember {
  id: string;
  user_id: string;
  role: OrgRole;
  full_name: string | null;
  email: string | null;
}

export interface OrganizationDetail extends Omit<Organization, 'my_role'> {
  /** Null for a platform admin reading an organization they are not in. */
  my_role: Organization['my_role'] | null;
  members: OrganizationMember[];
}

export interface Workspace {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
  description: string | null;
  color: string | null;
  // Base SAM2 checkpoint for this workspace's AI tools: "large" (default) or
  // "small" (faster, CPU-friendly).
  default_base_model: BaseSize;
  /** How review builds a sample's final set (a sample can override it). */
  overlap_rule: 'majority' | 'intersection' | 'union';
  /** Video or CT scans: its datasets accept only that kind of file. */
  kind: WorkspaceKind;
  created_at: string;
}

/** One clip of a video made of clips: its video and frames there, and its first
 *  frame and number of frames in the video made. */
interface MadeFromPart {
  dataset_id: string;
  dataset_name: string;
  first: number;
  last: number;
  at: number;
  frames: number;
  /** One frame in this many of the clip is in the video made; absent for every frame. */
  step?: number;
  /** The samples of the video the clip comes from (recorded since December 2026). */
  samples?: { id: string; name: string }[];
}

export interface MadeFrom {
  event: string;
  fps: number;
  width: number;
  height: number;
  parts: MadeFromPart[];
}

export interface Dataset {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  video_filename: string | null;
  duration_seconds: number | null;
  fps: number | null;
  frame_count: number | null;
  width: number | null;
  height: number | null;
  video_status: 'pending' | 'uploading' | 'processing' | 'ready' | 'error';
  video_error: string | null;
  /** False when reading the file again cannot help (too many slices, a skewed
   *  grid, not a scan, unreadable), and Reprocess is then not offered. True
   *  for any other error. */
  video_error_retryable: boolean;
  video_warning: string | null;
  /** 0..1 while the transcode runs; null before it starts and after it finishes. */
  processing_progress: number | null;
  /** Seconds since the video's processing job last updated the row, while it
   *  waits or runs (null otherwise). A running job updates it every 15 s. */
  processing_idle_seconds: number | null;
  // Streaming ceiling chosen at upload; 720p is the base ladder (and always
  // the annotation coordinate space regardless of this value).
  stream_quality: StreamQuality;
  /** The uploaded file's own frame rate; `fps` is what the stream runs at. */
  source_fps: number | null;
  /** The rate the user asked for, null when keeping the source rate. */
  target_fps: number | null;
  /** Whether the video has sound, played in the editor beside the pictures. */
  has_sound: boolean;
  /** The sound was to be kept, as chosen at upload. */
  keep_sound: boolean;
  /** An identifier of the stored upload: new for every upload, unchanged when
   *  the streaming quality changes. Set only in the single-dataset response;
   *  null in lists. */
  video_version: string | null;
  /** Whether there is a stream to play right now, whatever the status. A
   *  reprocess keeps the current stream until the new one replaces it; a new
   *  upload removes it at once. */
  has_stream: boolean;
  /** A video, or a CT scan whose axial slices are its frames. */
  media_kind: 'video' | 'ct';
  /** For a CT dataset: the scan's description once it has been read (what the
   *  viewer needs besides the voxels); for a zip of several series, the series
   *  to choose from; while the chosen series is being read, its id. See
   *  lib/scanSeries. */
  scan_meta?: ScanMeta | ScanSeriesChoice | { series_uid: string } | null;
  /** A video made of clips of other videos of the workspace: each clip, where it
   *  comes from and where it is in this video. */
  made_from?: MadeFrom | null;
  created_at: string;
}

/** A window: the range of values shown, from black to white. */
export interface ScanWindow {
  center: number;
  width: number;
}

/** A CT scan's description (backend scan_service.write_volume). The voxels
 *  are int16, z then y then x, reoriented to LPI: x towards the patient's left, y
 *  towards the back, z towards the feet (slice 0 the highest, as a PACS orders them). */
export interface ScanMeta {
  version: number;
  /** [slices, rows, columns] */
  shape: [number, number, number];
  /** [x, y, z] in mm */
  spacing: [number, number, number];
  origin: [number, number, number];
  orientation: 'LPI';
  /** Direction cosines of the stored grid (z towards the feet). */
  direction: number[];
  /** The values are Hounsfield units (a CT). */
  hounsfield: boolean;
  modality: string | null;
  description: string | null;
  window: ScanWindow;
  presets: (ScanWindow & { name: string })[];
  /** The lowest and highest value in the scan. */
  range: [number, number];
  notes: string[];
  /** The series of the zip it was read from, when one was chosen. */
  series_uid?: string;
  /** Present when the values did not fit whole numbers and were stored
   *  scaled: the real value is stored * slope + intercept. The voxels,
   *  window, presets and range stay in stored units. */
  scale?: { slope: number; intercept: number };
}

/** One DICOM series of an uploaded zip (backend scan_service.list_series). */
export interface ScanSeries {
  uid: string;
  number: number | null;
  description: string | null;
  modality: string | null;
  images: number;
  /** 'single' for a series of one image. */
  plane: 'axial' | 'coronal' | 'sagittal' | 'single' | 'unknown';
  /** Slice thickness in mm. */
  thickness: number | null;
  rows: number | null;
  columns: number | null;
}

/** A zip of several series, waiting for one to be chosen. */
export interface ScanSeriesChoice {
  choose_series: ScanSeries[];
  /** The axial series with the most images. */
  suggested: string | null;
}

/** Streaming ceiling for a dataset's HLS ladder. 720p is the base (and the
 *  annotation space); 1080p/2160p add one view-only high rung for 4K sources. */
export type StreamQuality = '720p' | '1080p' | '2160p';

interface SampleAssignmentEntry {
  user_id: string;
  role: 'annotator' | 'reviewer';
  /** When this annotator marked their own work complete (null: not yet). */
  completed_at?: string | null;
}

/**
 * A sampled sample's frame set, as written by the backend sampler. Every field
 * is optional because this is JSONB: which of `fps` / `percent` is present
 * depends on the sampling mode that produced the set.
 */
interface SampleKeyframes {
  /** The sampled frame numbers, ascending. */
  frames?: number[];
  /** A sample made of clips: the first and last frame of each, in order. */
  clips?: [number, number][];
  /** The event those clips were tagged with. */
  event?: string;
  mode?: 'random' | 'even' | 'fps' | 'stride';
  /** For mode 'fps', the target frames per second of video; for mode 'stride'
   *  (a sample at a reduced frame rate), the frame rate kept. */
  fps?: number;
  /** For a sample at a reduced frame rate: it keeps one frame in every `stride`. */
  stride?: number;
  /** Percent of frames kept, for modes 'random' and 'even'. */
  percent?: number;
}

export interface Sample {
  id: string;
  dataset_id: string;
  name: string;
  sample_type: 'full_video' | 'frame_range' | 'keyframes' | 'clips' | 'reduced_fps';
  start_frame: number;
  end_frame: number | null;
  keyframes: SampleKeyframes | null;
  status: 'pending' | 'in_progress' | 'completed' | 'review' | 'approved';
  assigned_to_id: string | null;
  reviewer_id: string | null;
  time_spent_seconds: number;
  last_frame: number;
  annotation_counts: Record<string, number>;
  issue_count: number;
  assignments: SampleAssignmentEntry[];
  created_at: string;
  /** Set while the sample is In Progress after a reviewer's Request Changes
   *  (its latest status change was from review to in_progress): when, and by
   *  whom (`by_name` is null once the reviewer's account is deleted). */
  sent_back: { at: string; by_name: string | null } | null;
}

interface SampleParticipant {
  user_id: string;
  full_name: string;
  role: 'annotator' | 'reviewer';
}

export interface EnrichedSample extends Sample {
  dataset_name: string;
  workspace_id: string;
  workspace_name: string;
  workspace_kind?: WorkspaceKind;
  organization_id: string;
  organization_slug: string;
  participants: SampleParticipant[];
  my_roles: ('annotator' | 'reviewer')[];
}

export interface ReviewComment {
  id: string;
  review_id: string;
  /** Null once the author's account has been deleted. */
  user_id: string | null;
  user_name: string | null;
  text: string;
  created_at: string;
}

export interface Review {
  id: string;
  sample_id: string;
  frame_number: number | null;
  region: Record<string, unknown> | null;
  /** Null once the author's account has been deleted. */
  created_by_id: string | null;
  created_by_name: string | null;
  resolved: boolean;
  resolved_by_id: string | null;
  comments: ReviewComment[];
  created_at: string;
}
