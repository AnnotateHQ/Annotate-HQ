import api from './client';
import type { Dataset, Sample, EnrichedSample } from '@/types';
import type { OverlapRule } from './finalSet';

/** Samples requested per page; the server allows up to 2,000. */
const SAMPLES_PAGE = 1000;

/** Every sample of a sample list, fetched page by page. The server returns at
 *  most one page per request, so a single request would miss the oldest
 *  samples of a long list. */
async function fetchAllPages<T extends { id: string }>(
  url: string,
  params: Record<string, string> = {},
): Promise<T[]> {
  const byId = new Map<string, T>();
  for (let skip = 0; ; skip += SAMPLES_PAGE) {
    const res = await api.get<T[]>(url, { params: { ...params, skip, limit: SAMPLES_PAGE } });
    // A sample created between two requests shifts the next page by one, so a
    // sample can appear on two pages; it is kept once. A sample deleted between
    // two requests shifts it the other way, and the sample moved onto the page
    // already fetched is missing until the next refetch: offset paging cannot
    // see either change, and it matters only for lists above one page.
    for (const item of res.data) if (!byId.has(item.id)) byId.set(item.id, item);
    if (res.data.length < SAMPLES_PAGE) break;
  }
  return [...byId.values()];
}

/** Every sample of the dataset that the user may see. */
export async function fetchSamples(datasetId: string): Promise<Sample[]> {
  return fetchAllPages<Sample>('/samples', { dataset_id: datasetId });
}

/** Every sample assigned to the user, with its dataset, workspace and
 *  organization. */
export async function fetchMyEnrichedSamples(): Promise<EnrichedSample[]> {
  return fetchAllPages<EnrichedSample>('/samples/mine/enriched');
}

export async function fetchSample(sampleId: string): Promise<Sample> {
  const res = await api.get<Sample>(`/samples/${sampleId}`);
  return res.data;
}

export async function createSample(
  datasetId: string,
  data: {
    name: string;
    sample_type?: string;
    start_frame?: number;
    end_frame?: number;
    sampling_mode?: 'random' | 'even' | 'fps';
    sampling_percent?: number;
    /** Target frames-per-second for mode 'fps' (true temporal spacing). */
    sampling_fps?: number;
    /** A sample made of clips: the first and last frame of each. */
    clips?: [number, number][];
    /** The event the clips were tagged with. */
    event?: string;
    /** For a sample of clips: the sample of the same video whose annotations
     *  inside the clips it starts with. */
    copy_from?: string;
  },
): Promise<Sample> {
  const res = await api.post<Sample>('/samples', data, {
    params: { dataset_id: datasetId },
  });
  return res.data;
}

/** A sample's roster, as the page last showed it. */
export interface AssignmentRoster {
  annotator_ids: string[];
  reviewer_ids: string[];
}

/**
 * Multi-rater: sets a sample's annotators, its reviewers, or both. A role left
 * out stays as it is, and `based_on` (the roster the page showed) lets the
 * server refuse with a 409 when someone has changed the roster since, so that
 * a page loaded earlier cannot undo a colleague's change.
 */
export async function setSampleAssignments(
  sampleId: string,
  data: Partial<AssignmentRoster> & { based_on?: AssignmentRoster },
): Promise<Sample> {
  const res = await api.put<Sample>(`/samples/${sampleId}/assignments`, data);
  return res.data;
}

export async function updateSampleStatus(
  sampleId: string,
  status: Sample['status'],
): Promise<Sample> {
  const res = await api.put<Sample>(`/samples/${sampleId}/status`, { status });
  return res.data;
}

export interface MyTime {
  seconds: number;
  last_frame: number;
}

/** The current user's accumulated active time on a sample (persists across sessions). */
export async function fetchMyTime(sampleId: string): Promise<MyTime> {
  const res = await api.get<MyTime>(`/samples/${sampleId}/my-time`);
  return res.data;
}

/** Deletes the sample with its annotations, verdicts and issues; the user
 *  confirms with their password. */
export async function deleteSample(sampleId: string, password: string): Promise<void> {
  await api.delete(`/samples/${sampleId}`, { data: { password } });
}

export async function updateSample(
  sampleId: string,
  data: {
    name?: string;
    start_frame?: number;
    end_frame?: number;
    /** This sample's own rule for its final set; null means the workspace's rule applies. */
    overlap_rule?: OverlapRule | null;
  },
): Promise<Sample> {
  const res = await api.patch<Sample>(`/samples/${sampleId}`, data);
  return res.data;
}

/** Server-side aggregate of the transition log: average hours per status. */
interface StateDurations {
  sample_count: number;
  avg_hours: Record<string, number>;
}

/** Per-(sample, user) active time. */
export interface TimeLog {
  sample_id: string;
  user_id: string;
  seconds: number;
  /** The frame they were last on. */
  last_frame?: number;
  /** When they last worked on the sample (ISO), null if never counted. */
  last_at?: string | null;
}

/** One person's annotations on one sample, the final set left out. */
export interface WorkRow {
  sample_id: string;
  user_id: string;
  annotations: number;
  /** When they last added or changed one (ISO). */
  last_at: string | null;
}

/** The data the statistics page computes from, for every dataset of the
 *  organization that the user may see. */
export interface OrganizationStatistics {
  datasets: Dataset[];
  samples: Sample[];
  /** By dataset id. */
  status_durations: Record<string, StateDurations>;
  time_logs: TimeLog[];
  /** By sample id: when the sample last changed status (absent: since it was created). */
  status_since?: Record<string, string>;
  work?: WorkRow[];
}

/** Fetches the statistics for the whole organization in one request.
 *  Requesting them dataset by dataset (three requests each) would exceed the
 *  user's rate limit with forty datasets. */
export async function fetchOrganizationStatistics(
  organizationId: string,
  workspaceId?: string,
): Promise<OrganizationStatistics> {
  const res = await api.get<OrganizationStatistics>('/samples/statistics', {
    params: { organization_id: organizationId, workspace_id: workspaceId },
  });
  return res.data;
}
