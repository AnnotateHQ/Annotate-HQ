import client from './client';

/** nginx waits 300 s for the API on these routes, and the browser waits as long. */
const SLOW_EXPORT_TIMEOUT_MS = 300_000;

/** What an export contains: each sample's final set (built by the overlap
 *  rule), or every annotator's layer (each annotation marked final or not). */
export type ExportContent = 'final' | 'all';

/** A failed file download has the server's JSON response as a Blob, in which
 *  the toast finds no message and shows only "status code 400". This parses
 *  the Blob back into JSON, so that the user sees the reason (its `detail`). */
async function readableErrors<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (err) {
    const response = (err as { response?: { data?: unknown } }).response;
    if (response?.data instanceof Blob) {
      try {
        response.data = JSON.parse(await response.data.text());
      } catch {
        // Not JSON: leave it as it is.
      }
    }
    throw err;
  }
}

/** Downloads a dataset's annotations as a ZIP of per-sample COCO files. */
/** The size a video's shapes are written at: the size they are stored at
 *  (720 pixels high), or the video's own size. */
export type ExportSize = 'stored' | 'native';

export async function downloadExport(
  datasetId: string,
  content: ExportContent = 'all',
  size: ExportSize = 'stored',
): Promise<Blob> {
  const { data } = await readableErrors(
    client.get<Blob>(`/exports/${datasetId}/download`, {
      responseType: 'blob',
      // A large dataset's ZIP takes longer than the default 30 s to build.
      timeout: SLOW_EXPORT_TIMEOUT_MS,
      // Cache-buster, so that a previously cached export is never served again.
      params: { content, ...(size === 'native' ? { size } : {}), _t: Date.now() },
    }),
  );
  return data;
}

/** A single sample's annotations as COCO (same format as one ZIP entry). */
export async function fetchSampleCoco(
  sampleId: string,
  content: ExportContent = 'all',
  size: ExportSize = 'stored',
): Promise<unknown> {
  const { data } = await client.get<unknown>(`/exports/sample/${sampleId}/coco`, {
    params: { content, ...(size === 'native' ? { size } : {}), _t: Date.now() },
  });
  return data;
}

/** A CT sample's shapes as a 3D mask: a zip of a NIfTI file, on the grid of
 *  the uploaded scan, and labels.json naming each value. */
export async function downloadSampleMask(
  sampleId: string,
  content: ExportContent = 'final',
): Promise<Blob> {
  const { data } = await readableErrors(
    client.get<Blob>(`/exports/sample/${sampleId}/nifti`, {
      params: { content, _t: Date.now() },
      responseType: 'blob',
      // The mask is built from every slice's shapes at request time.
      timeout: SLOW_EXPORT_TIMEOUT_MS,
    }),
  );
  return data;
}

/** An organization's exhaustive statistics as a ZIP of CSV tables. */
export async function downloadStatisticsExport(
  organizationId: string,
  workspaceId?: string,
): Promise<Blob> {
  const { data } = await readableErrors(
    client.get<Blob>('/exports/statistics', {
      responseType: 'blob',
      // The server computes the agreement of every sample that several people
      // annotated, one after another, which takes well over the default 30 s in
      // a busy organization.
      timeout: SLOW_EXPORT_TIMEOUT_MS,
      params: { organization_id: organizationId, workspace_id: workspaceId, _t: Date.now() },
    }),
  );
  return data;
}
