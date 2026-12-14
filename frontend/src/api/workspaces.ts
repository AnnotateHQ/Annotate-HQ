import api from './client';
import type { Workspace, WorkspaceKind } from '@/types';
import type { BaseSize } from '@/types/ai';
import type { SampleLayer, TrainingSource } from './aiTraining';
import type { OverlapRule } from './finalSet';
import type { Clip } from '@/lib/sampleClips';

export async function fetchWorkspaces(organizationId: string): Promise<Workspace[]> {
  const res = await api.get<Workspace[]>('/workspaces', {
    params: { organization_id: organizationId },
  });
  return res.data;
}

export async function fetchWorkspace(workspaceId: string): Promise<Workspace> {
  const res = await api.get<Workspace>(`/workspaces/${workspaceId}`);
  return res.data;
}

export async function createWorkspace(
  organizationId: string,
  data: {
    name: string;
    slug: string;
    description?: string;
    color?: string;
    kind?: WorkspaceKind;
  },
): Promise<Workspace> {
  const res = await api.post<Workspace>('/workspaces', data, {
    params: { organization_id: organizationId },
  });
  return res.data;
}

/** Deletes a workspace and everything in it (organization owner or admin only). */
export async function deleteWorkspace(workspaceId: string, password: string): Promise<void> {
  await api.delete(`/workspaces/${workspaceId}`, { data: { password } });
}

export async function updateWorkspace(
  workspaceId: string,
  data: {
    name?: string;
    description?: string;
    color?: string;
    default_base_model?: BaseSize;
    overlap_rule?: 'majority' | 'intersection' | 'union';
    kind?: WorkspaceKind;
  },
): Promise<Workspace> {
  const res = await api.patch<Workspace>(`/workspaces/${workspaceId}`, data);
  return res.data;
}

/** An event's clips in one video of a workspace, counted. */
interface EventVideoClips {
  dataset_id: string;
  dataset_name: string;
  clips: number;
  frames: number;
  /** More clips than one sample takes: Create leaves this video out. */
  too_many: boolean;
}

/** An event's clips in one sample, from the layer chosen for it. */
export interface EventSampleClips {
  sample_id: string;
  sample_name: string;
  dataset_id: string;
  dataset_name: string;
  /** First and last frame of each clip, inclusive. */
  clips: Clip[];
  frames: number;
  layer: SampleLayer;
  /** How many annotators a 'rule' layer combined, and by which rule. */
  layers: number | null;
  rule: OverlapRule | null;
  note: string | null;
  /** The rate it was annotated at: "30 fps" (every frame of a video at that rate), "1 fps",
   *  "10% at random"; of a scan, "every slice". */
  rate: string;
  /** On sampled frames: a reduced rate, or a share of the frames. */
  sampled?: boolean;
  /** Why it has no clips in this layer, for a sample with tags of the event. */
  no_clips?: string | null;
}

/** Someone who tagged an event, with how many of their own tags it has. */
interface EventTagger {
  id: string;
  name: string;
  tags: number;
}

/** An event tagged in a workspace, its clips in each sample from the chosen
 *  layer, and who tagged it. */
export interface EventClips {
  label_id: string;
  name: string;
  samples: EventSampleClips[];
  people: EventTagger[];
}

/** Which tags the clips come from: a layer, as for a fine-tune, and samples. */
export interface ClipsChoice {
  source: TrainingSource;
  /** Whose layer, for 'person'. */
  personId: string;
  sampleIds: string[];
}

interface EventClipsCreated {
  samples: (EventVideoClips & { sample_id: string })[];
  /** Videos with more clips than one sample takes. */
  left_out: EventVideoClips[];
}

export async function fetchEventClips(
  workspaceId: string,
  source: TrainingSource,
  personId: string,
  /** Only this sample, and the events tagged in it. */
  sampleId?: string,
): Promise<EventClips[]> {
  const res = await api.get<EventClips[]>(`/workspaces/${workspaceId}/event-clips`, {
    params: {
      source,
      ...(source === 'person' && personId ? { person_id: personId } : {}),
      ...(sampleId ? { sample_id: sampleId } : {}),
    },
  });
  return res.data;
}

function chosen(choice: ClipsChoice) {
  return {
    source: choice.source,
    person_id: choice.source === 'person' ? choice.personId || null : null,
    sample_ids: choice.sampleIds,
  };
}

/** Makes one sample of an event's clips in each video where the chosen
 *  samples and layer have some. */
export async function createEventClips(
  workspaceId: string,
  labelId: string,
  name: string,
  choice: ClipsChoice,
): Promise<EventClipsCreated> {
  const res = await api.post<EventClipsCreated>(`/workspaces/${workspaceId}/event-clips`, {
    label_id: labelId,
    name,
    ...chosen(choice),
  });
  return res.data;
}

interface JoinedClipsCreated {
  dataset_id: string;
  name: string;
  videos: number;
  clips: number;
  /** Frames of the video made, at its rate. */
  frames: number;
  fps: number;
}

/** A new dataset whose video is an event's clips in the chosen samples and
 *  layer, joined. Its video is made by the server after this returns. */
export async function joinEventClips(
  workspaceId: string,
  labelId: string,
  name: string,
  choice: ClipsChoice,
): Promise<JoinedClipsCreated> {
  const res = await api.post<JoinedClipsCreated>(`/workspaces/${workspaceId}/event-clips/dataset`, {
    label_id: labelId,
    name,
    ...chosen(choice),
  });
  return res.data;
}
