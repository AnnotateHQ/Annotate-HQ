import api from './client';
import { API_BASE_URL } from './base';
import type { StreamQuality } from '../types';

export type { StreamQuality };

export async function uploadVideo(
  datasetId: string,
  file: File,
  streamQuality: StreamQuality = '720p',
  onProgress?: (pct: number) => void,
  /** Frame rate to stream at; omit to keep the source rate. */
  targetFps?: number | null,
  /** Stops the upload (the server keeps nothing of a file cut short). */
  signal?: AbortSignal,
  /** Keep the video's sound, at the file's frame rate or a lower one. */
  keepSound = true,
): Promise<void> {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('stream_quality', streamQuality);
  if (targetFps != null) formData.append('target_fps', String(targetFps));
  formData.append('keep_sound', keepSound ? 'true' : 'false');
  await api.post(`/media/${datasetId}/upload`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 0, // no timeout for large uploads
    signal,
    onUploadProgress: (e) => {
      if (onProgress && e.total) {
        onProgress(Math.round((e.loaded * 100) / e.total));
      }
    },
  });
}

/** Reruns HLS processing on the stored source. Passing `streamQuality` changes
 *  the dataset's streaming ceiling without a new upload. */
export async function reprocessVideo(
  datasetId: string,
  streamQuality?: StreamQuality,
  /** Pass `undefined` to leave the frame rate alone; `null` restores the
   *  source rate; a number re-times the stream to it. */
  targetFps?: number | null,
): Promise<void> {
  const body: { stream_quality?: StreamQuality; target_fps?: number | null } = {};
  if (streamQuality) body.stream_quality = streamQuality;
  if (targetFps !== undefined) body.target_fps = targetFps;
  await api.post(`/media/${datasetId}/reprocess`, body);
}

export async function resetVideoStatus(datasetId: string): Promise<{ detail: string }> {
  // The backend restores `ready` when the streams on disk are intact, and falls
  // back to `pending` only when nothing can be served. The detail tells which
  // happened, and the caller shows it as is.
  const { data } = await api.post<{ detail: string }>(`/media/${datasetId}/reset-status`);
  return data;
}

/** The sound of a video, played by the editor beside the pictures. Fetched
 *  whole with the session's token: an audio element cannot send it. */
export async function fetchVideoSound(datasetId: string, signal?: AbortSignal): Promise<Blob> {
  const { data } = await api.get<Blob>(`/media/${datasetId}/sound`, {
    responseType: 'blob',
    timeout: 0,
    signal,
  });
  return data;
}

export function hlsMasterUrl(datasetId: string): string {
  return `${API_BASE_URL}/media/${datasetId}/hls/master.m3u8`;
}

/** Fetches the thumbnail as a blob with the authenticated client and returns
 *  an object URL for it. */
export async function fetchThumbnailBlob(datasetId: string): Promise<string> {
  const res = await api.get<Blob>(`/media/${datasetId}/thumbnail`, {
    responseType: 'blob',
  });
  return URL.createObjectURL(res.data);
}

/** For a zip of several DICOM series: reads one of them (`seriesUid`), or
 *  every one, each into a dataset of its own (`each`; this dataset gets the
 *  first). Returns the ids of the datasets that will contain them, this one
 *  first. */
export async function chooseScanSeries(
  datasetId: string,
  choice: { seriesUid: string } | { each: true },
): Promise<string[]> {
  const body = 'each' in choice ? { each: true } : { series_uid: choice.seriesUid };
  const { data } = await api.post<{ datasets: string[] }>(`/media/${datasetId}/scan/series`, body);
  return data.datasets;
}
