import api from './client';
import { errorCode, httpStatus } from '@/lib/apiErrors';
import { ErrorCode } from '@/lib/errorCodes';

export interface AnnotationPayload {
  /**
   * The annotation's id as the editor knows it. For one the server already
   * has, the server updates that row in place, which keeps the reviewer's
   * verdicts and corrections attached to it. For a new one the id is a local
   * placeholder: the server does not recognise it and stores a new row.
   */
  id?: string;
  sample_id: string;
  label_id: string;
  frame_number: number;
  annotation_type: 'polygon' | 'bounding_box' | 'point' | 'polyline' | 'mask' | 'tag' | 'text';
  geometry: Record<string, unknown>;
  track_id?: string;
  confidence?: number;
  source?: 'manual' | 'sam2' | 'propagated' | 'detected' | 'segmented';
  attributes?: Record<string, unknown>;
  group_id?: number;
  instance_id?: number;
  /** On a reviewer's own annotation: the annotation it corrects. */
  adjudicates_id?: string | null;
  /** Part of the sample's final set (only reviewers and managers may set it). */
  is_final?: boolean;
  /** On a save: the row's `updated_at` as this editor last saw it. The
   *  server refuses the save (409) when the row has changed since. */
  base_updated_at?: string;
}

export interface AnnotationResponse extends AnnotationPayload {
  id: string;
  created_by_id?: string | null;
  created_at: string;
  updated_at: string;
}

export async function listAnnotations(
  sampleId: string,
  frame?: number,
): Promise<AnnotationResponse[]> {
  const params: Record<string, string> = { sample_id: sampleId };
  if (frame !== undefined) params.frame_number = String(frame);
  const { data } = await api.get<AnnotationResponse[]>('/annotations', { params });
  return data;
}

/**
 * Saves the caller's annotations for a sample. Entries whose id the server
 * knows are updated in place, and the rest are created. Of the caller's
 * annotations missing from the list, only those in `knownIds` are deleted: the
 * ids this editor loaded or got back from its last save. An annotation saved
 * in the meantime from another tab or device is not this editor's to delete.
 *
 * With `changesOnly` (the editor's save), the list contains only what was
 * added or changed, and every row it does not name stays as it is.
 */
export async function saveAllAnnotations(
  sampleId: string,
  annotations: AnnotationPayload[],
  knownIds: string[],
  options: { force?: boolean; knownVersions?: Record<string, string>; changesOnly?: boolean } = {},
): Promise<AnnotationResponse[]> {
  const body = JSON.stringify({
    annotations,
    known_ids: knownIds,
    // The version last seen of each known id this save may delete. Deleting
    // one that was changed elsewhere since is refused, as an edit of it would be.
    ...(options.knownVersions ? { known_versions: options.knownVersions } : {}),
    ...(options.force ? { force: true } : {}),
    ...(options.changesOnly ? { changes_only: true } : {}),
  });
  const { data } = await api.put<AnnotationResponse[]>(`/annotations/save/${sampleId}`, body, {
    headers: { 'Content-Type': 'application/json' },
    // The usual 30 s, plus a second for every 250 KB: a large import (the
    // server accepts up to 48 MB) needs minutes on an ordinary 2 Mbit/s upload,
    // while a stalled small save still fails fast. A body over 1 MB may also
    // wait up to 30 s for its turn on the server.
    timeout:
      30_000 + Math.ceil(body.length / 250_000) * 1_000 + (body.length > 1_000_000 ? 30_000 : 0),
    // Already a JSON string: axios would parse it again only to check it.
    transformRequest: [(data: string) => data],
  });
  return data;
}

/** Whether a failed save was refused because this editor's copy is older
 *  than the server's (another tab or device saved meanwhile). */
export function isStaleSave(err: unknown): boolean {
  return httpStatus(err) === 409 && errorCode(err) === ErrorCode.STALE_SAVE;
}
