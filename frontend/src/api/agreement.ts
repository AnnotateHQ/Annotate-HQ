import api from './client';

interface AgreementAnnotator {
  id: string;
  full_name: string;
  annotation_count: number;
}

/** A stretch of frames, first and last included. */
export type FrameRange = [number, number];

export interface AgreementResult {
  annotator_count: number;
  annotators: AgreementAnnotator[];
  frame_count: number;
  tag_agreement: {
    /** The events figure: the share (0..1) of tagged frames on which every
     *  annotator chose the same events, no event being a choice too. */
    same_events: number | null;
    /** The frames on which anyone tagged an event, and how many of them have
     *  the same events from everyone. Null when the tags were not compared. */
    tagged_frames: number | null;
    same_events_frames: number | null;
    /** The same share on the frames two annotators or more tagged, comparing
     *  those who tagged, and how many such frames there are. */
    same_events_shared: number | null;
    shared_tagged_frames: number | null;
    same_events_shared_frames: number | null;
    cohens_kappa: number | null;
    fleiss_kappa: number | null;
    /** Gwet's AC1: chance-corrected like kappa, but robust to skewed category
     *  prevalence (it avoids the "high agreement, near-zero kappa" paradox). */
    gwet_ac1: number | null;
    /** Why the tag scores are missing (for example, more to compare than the
     *  server allows). */
    not_computed?: string;
  };
  spatial_agreement: {
    /** The mean IoU over the frames on which two annotators or more drew. */
    mean_iou: number | null;
    /** The mean IoU with the frames drawn by one annotator only counted as 0. */
    mean_iou_all: number | null;
    per_frame: Record<string, number>;
    /** How the shapes were compared: by their outlines, or, when a sample has
     *  more outlines than the server compares in the time allowed, by the
     *  boxes around them (an approximation). */
    method?: 'outline' | 'box';
    /** Why the shape score is missing. */
    not_computed?: string;
    /** Frames on which two annotators or more drew shapes: the IoU's frames. */
    frames_compared: number;
    /** Frames on which one annotator only drew shapes. They are not in the IoU. */
    frames_one_annotator: number;
    /** With three annotators or more, compared frames on which some of them
     *  drew nothing; the IoU compares those who drew. */
    frames_some_empty: number;
    /** The same frames as ranges, for the strip. Empty in the bulk figures. */
    one_annotator_ranges: FrameRange[];
    some_empty_ranges: FrameRange[];
  };
  per_frame_agreement: Record<string, number>;
  /** Shapes and events combined into one number. Kept for the API and the
   *  statistics export; the editor and the Statistics page show the two kinds
   *  apart. */
  overall_agreement: number | null;
}

export interface SampleAssignment {
  id: string;
  sample_id: string;
  user_id: string;
  user_name: string;
  role: 'annotator' | 'reviewer';
  created_at: string;
}

export async function getAgreement(sampleId: string, frame?: number): Promise<AgreementResult> {
  const params: Record<string, string> = {};
  if (frame !== undefined) params.frame_number = String(frame);
  const { data } = await api.get<AgreementResult>(`/agreement/${sampleId}`, {
    params,
    // A heavily annotated sample takes seconds to compare, and the server has
    // no limit below the proxy's 600 s.
    timeout: SLOW_REQUEST_TIMEOUT_MS,
  });
  return data;
}

export async function getAnnotators(
  sampleId: string,
): Promise<{ id: string; full_name: string }[]> {
  const { data } = await api.get<{ id: string; full_name: string }[]>(
    `/agreement/${sampleId}/annotators`,
  );
  return data;
}

export async function listAssignments(sampleId: string): Promise<SampleAssignment[]> {
  const { data } = await api.get<SampleAssignment[]>(`/agreement/${sampleId}/assignments`);
  return data;
}

// The server accepts up to 100 samples per request and computes them one after
// another, seconds each for heavily annotated samples, so a full chunk can
// exceed the client's default 30 s timeout. The timeout below is as long as
// nginx waits. Smaller chunks are not used
// because every request counts against the user's limit of 120 requests a
// minute, and four times as many requests would get a large organization's page
// refused part way through.
const BULK_AGREEMENT_CHUNK = 100;
const SLOW_REQUEST_TIMEOUT_MS = 600_000;

export async function getBulkAgreement(
  sampleIds: string[],
): Promise<Record<string, AgreementResult>> {
  // The backend caps each request; chunk large orgs and merge the results.
  const results: Record<string, AgreementResult> = {};
  for (let i = 0; i < sampleIds.length; i += BULK_AGREEMENT_CHUNK) {
    const chunk = sampleIds.slice(i, i + BULK_AGREEMENT_CHUNK);
    const { data } = await api.post<Record<string, AgreementResult>>('/agreement/bulk', chunk, {
      timeout: SLOW_REQUEST_TIMEOUT_MS,
    });
    Object.assign(results, data);
  }
  return results;
}
