import { useCallback, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchSample } from '@/api/samples';
import { fetchDataset } from '@/api/datasets';
import { fetchLabels, type Label } from '@/api/labels';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { httpStatus } from '@/lib/apiErrors';
import { videoUnsettled } from './useVideoState';

/** The labels while they load: one array for every render, so the callbacks
 *  and effects that depend on the labels do not run again each time. */
const NO_LABELS: Label[] = [];

/** True when the sample request failed because the sample is gone (404) or
 *  the user no longer has access to it (403). */
function lostSample(error: unknown): boolean {
  const status = httpStatus(error);
  return status === 403 || status === 404;
}

/**
 * Fetches the sample open in the editor, its dataset and the workspace's
 * labels. Each is fetched again on window focus and at least every minute, so
 * a change made elsewhere (a role removed, a video replaced, a label deleted)
 * is noticed while the user keeps working in one window. The periodic
 * refetches stop once the sample is gone or access to it is refused.
 */
export function useSampleData(sampleId: string | undefined) {
  const {
    data: sample,
    isLoading: sampleLoading,
    error: sampleError,
    refetch: refetchSample,
    isFetching: sampleFetching,
    isFetchedAfterMount: sampleFresh,
  } = useQuery({
    queryKey: ['sample', sampleId],
    queryFn: () => fetchSample(sampleId!),
    enabled: !!sampleId,
    // The user's role and assignment can change while they are away, so the
    // sample is fetched again every time the editor opens, on window focus and
    // every minute.
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    staleTime: 0,
    refetchInterval: (query) => (lostSample(query.state.error) ? false : 60_000),
  });
  // A 404 on a refresh means the sample (or its dataset or organization) was
  // deleted while the page was open. The page keeps the unsaved work, shows a
  // notice, and saves nothing more.
  const sampleGone = !!sample && httpStatus(sampleError) === 404;
  // Once the sample is gone or refused, the periodic refreshes of its dataset
  // and labels stop too.
  const sampleLost = !!sample && lostSample(sampleError);

  const datasetId = sample?.dataset_id;
  const {
    data: dataset,
    isLoading: datasetLoading,
    error: datasetError,
    refetch: refetchDataset,
  } = useQuery({
    queryKey: ['dataset', datasetId],
    queryFn: () => fetchDataset(datasetId!),
    enabled: !!datasetId,
    // Every ten seconds while the video is being uploaded, processed or
    // re-timed (re-timing locks drawing, and a new video's picture should
    // appear soon after it is ready), or while there is no stream yet (so a
    // video uploaded in the meantime is picked up quickly). Otherwise every
    // minute, so a replaced video is noticed before more work is done on it.
    refetchInterval: (query) =>
      sampleLost ? false : videoUnsettled(query.state.data) ? 10_000 : 60_000,
    refetchOnWindowFocus: true,
  });

  // The browser tab's title, in the same format as other pages: the sample's
  // name, then its dataset's name.
  useDocumentTitle(sample ? [sample.name, dataset?.name].filter(Boolean).join(' - ') : null);

  const {
    data: labels = NO_LABELS,
    isError: labelsFailed,
    isSuccess: labelsLoaded,
    refetch: refetchLabels,
  } = useQuery({
    queryKey: ['labels', dataset?.workspace_id],
    queryFn: () => fetchLabels(dataset!.workspace_id),
    enabled: !!dataset?.workspace_id,
    // Every minute, like the sample, so a label deleted while the page is open
    // stops being offered and the user is warned about their shapes that use
    // it (useDeletedLabels).
    refetchInterval: sampleLost ? false : 60_000,
  });

  // When another request is refused (a dataset refresh, the time tracker's
  // flush, or a deleted dataset), the sample is fetched again at once. Its
  // response then shows whether access is gone, without waiting for the next
  // window focus or save.
  const checkAccess = useCallback(() => void refetchSample(), [refetchSample]);
  const datasetStatus = httpStatus(datasetError);
  const datasetRefused = datasetStatus === 403 || datasetStatus === 404;
  useEffect(() => {
    if (datasetRefused) checkAccess();
  }, [datasetRefused, checkAccess]);

  return {
    sample,
    sampleLoading,
    sampleError,
    refetchSample,
    sampleFetching,
    sampleFresh,
    sampleGone,
    checkAccess,
    datasetId,
    dataset,
    datasetLoading,
    datasetError,
    refetchDataset,
    labels,
    labelsFailed,
    labelsLoaded,
    refetchLabels,
  };
}
