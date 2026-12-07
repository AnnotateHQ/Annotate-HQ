/* AI / SAM2 types */

import type { GpuUse } from '../lib/gpuUse';

/** The model a SAM2 fine-tune starts from: SAM2 large or small, or MedSAM2
 *  (SAM2 tiny retrained on medical images, for research use only), which the
 *  AI service offers only when its research models are enabled. */
export type FinetuneSize = 'small' | 'large' | 'medsam2';
/** The SAM2 variant of a model: one that can be fine-tuned from, or SAM2.1
 *  Tiny or Base+, which are only available as uploaded files. */
export type Sam2Size = FinetuneSize | 'tiny' | 'base_plus';

/** The built-in models AI Segment, Propagate and Track can use: plain SAM2 Large or Small, or
 *  SurgiSAM2, a SAM2 trained for surgical anatomy. */
export type BaseSize = 'large' | 'small' | 'surgisam2';

export interface PointPrompt {
  x: number;
  y: number;
  label: 0 | 1; // 1 = foreground, 0 = background
}

export interface SegmentResponse {
  success: boolean;
  score: number;
  polygon?: number[][];
  polygons?: number[][][];
  mask_base64?: string;
  session_id?: string;
  predictor_index?: number;
  cached?: boolean;
  compute_time_ms?: number;
  device?: string;
  error?: string;
}

export interface AIStatus {
  available: boolean;
  model_loaded?: boolean;
  /** The result of the AI service's check of its model file at start-up. */
  checkpoint?: 'starting' | 'ready' | 'failed' | null;
  model_config?: string;
  device?: string;
  /** The models a SAM2 fine-tune may start from (MedSAM2 only when the
   *  service has research models enabled). */
  finetune_sizes?: FinetuneSize[];
  /** The SAM2 variants an uploaded model file may be (empty or missing when
   *  the service does not accept uploads). */
  upload_sizes?: Sam2Size[];
  error?: string;
}

export interface SystemStats {
  device: string;
  model_loaded: boolean;
  video_model_loaded: boolean;
  cpu?: { percent: number; cores: number; threads: number };
  ram?: {
    used_gb: number;
    total_gb: number;
    percent: number;
    /** Free RAM, and whether the service accepts more work right now. On a
     *  CPU-only machine, memory is what decides whether the service answers
     *  "busy, retry". */
    free_gb?: number | null;
    headroom_ok?: boolean;
    error?: string;
  };
  gpu?: { name: string; id?: number; error?: string };
  vram?: {
    used_gb: number;
    reserved_gb?: number;
    total_gb: number;
    /** Null when the GPU did not answer the query. */
    free_gb?: number | null;
    percent: number;
    min_free_guard_mb?: number;
    headroom_ok?: boolean;
    error?: string;
  };
  predictor_pool?: {
    active_sessions: number; // image (click-to-segment) sessions
    active_video_sessions?: number; // active propagation sessions
    pool_size?: number;
    max_predictors?: number; // the most image predictors the pool keeps (superusers only)
    session_ttl_seconds?: number; // a session auto-releases after this much idle time
    idle_seconds?: number; // seconds since the last AI request
  };
  propagation?: {
    active: boolean; // a propagation is currently running on the GPU
    progress: number; // 0 to 100, percent of frames done
    queued: number; // propagations waiting behind the running one
  };
  /** A model (SAM2 or a detector) is training, which makes AI Segment,
   *  Propagate and Track slower for everyone until it ends. */
  training?: boolean;
  /** What the GPU is doing for the whole platform, shown to everyone. */
  gpu_use?: GpuUse;
}

export interface VideoInitResponse {
  success: boolean;
  session_id: string;
  num_frames: number;
  frame_size: [number, number];
  /** True when the session is running on the label's fine-tuned model (vs base SAM2). */
  finetuned?: boolean;
  error?: string;
}

export interface VideoPromptResponse {
  success: boolean;
  object_id: number;
  frame_idx: number;
  polygon?: number[][];
  polygons?: number[][][];
  mask_base64?: string;
  error?: string;
}

interface FrameResult {
  polygon?: number[][];
  polygons?: number[][][];
  mask_base64?: string;
}

export interface VideoPropagateResponse {
  success: boolean;
  results: Record<string, Record<string, FrameResult>>;
  num_frames: number;
  /** By object, the frames (as numbered in the video) where one of the shapes
   *  sent in `pick_up` was taken as the object, and the index of that shape
   *  among the ones sent for the frame. */
  picked?: Record<string, Record<string, number>>;
  error?: string;
}

/** A shape the person drew on another frame, which a propagation takes as the
 *  object when it reaches it on the object (see propagateVideo). */
export interface PickUpShape {
  object_id: number;
  /** The frame's index in the session's frames. */
  frame_idx: number;
  /** An outline: PNG mask, base64, at the size the frames were sent at. */
  mask?: string;
  /** A box, [x1, y1, x2, y2] at the size the frames were sent at, given to SAM2 as a box prompt. */
  box?: [number, number, number, number];
}
