import { useState } from 'react';
import { useParams, Link, Navigate, useLocation, useNavigate } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { BarChart3 } from 'lucide-react';
import { fetchDataset, deleteDataset } from '@/api/datasets';
import { EMPTY_FINAL_SET_QUESTION } from '@/api/finalSet';
import { fetchSamples } from '@/api/samples';
import { useThumbnail } from '@/hooks/useThumbnail';
import { pathWithSegment, useWorkspaceRoute } from '@/hooks/useWorkspaceRoute';
import { useSampleMutations } from '@/hooks/useSampleMutations';
import { useToastStore } from '@/stores/toastStore';
import { useAuthStore } from '@/stores/authStore';
import { shownUpload, useUploadStore } from '@/stores/uploadStore';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import ResourceProblem from '@/components/ui/ResourceProblem';
import PageLoader from '@/components/ui/PageLoader';
import CreateSampleDialog from '@/components/dashboard/CreateSampleDialog';
import DatasetHeader from '@/components/dashboard/DatasetHeader';
import SamplesTable from '@/components/dashboard/SamplesTable';
import VideoUploadPanel from '@/components/dashboard/VideoUploadPanel';
import SeriesChooser from '@/components/dashboard/SeriesChooser';
import StreamQualityDialog from '@/components/dashboard/StreamQualityDialog';
import { namingFor } from '@/lib/frameNaming';
import { finalTrackedNotAddedMessage } from '@/lib/trackingRun';
import { STATUS_ENTRIES } from '@/lib/status';
import { isManagerRole } from '@/lib/roles';
import { readScanMeta, seriesChoice } from '@/lib/scanSeries';
import { extractErrorMessage, isNotFoundError } from '@/lib/apiErrors';
import { forgetProcessingStart } from '@/lib/processingClock';
import type { Dataset } from '@/types';
import { formatNumber } from '@/lib/formatNumber';
import MadeFromClips from '@/components/dashboard/MadeFromClips';

/** What deleting a dataset removes, naming only what it has: a dataset whose file never
 *  arrived has no video or scan to remove. */
function deleteDatasetMessage(name: string, thing: string, hasFile: boolean, samples: number) {
  const count = `${samples} sample${samples === 1 ? '' : 's'}`;
  const removes = hasFile
    ? `This removes the ${thing} file, ${count}, and all their annotations from disk and the database.`
    : samples > 0
      ? `It has no ${thing} file yet. This removes its ${count} and all their annotations from the database.`
      : `It has no ${thing} file and no samples yet.`;
  return `Permanently delete "${name}"? ${removes} This cannot be undone.`;
}

export default function DatasetDetailPage() {
  const { orgSlug, workspaceId, datasetId } = useParams<{
    orgSlug: string;
    workspaceId: string;
    datasetId: string;
  }>();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToastStore((s) => s.add);

  const [showCreateSample, setShowCreateSample] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [showDeleteDataset, setShowDeleteDataset] = useState(false);
  const [showQuality, setShowQuality] = useState(false);
  // The video version for which the person clicked "Upload another file" in a
  // zip's series chooser. The chooser stays hidden for that version, and a new
  // upload shows it again.
  const [uploadInsteadOf, setUploadInsteadOf] = useState<string | null | undefined>(undefined);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renamingName, setRenamingName] = useState('');

  const location = useLocation();
  // Checks that the organization and workspace in the address exist, are open
  // to this person, and belong together.
  const route = useWorkspaceRoute(orgSlug, workspaceId);
  const org = route.org;

  const {
    data: dataset,
    dataUpdatedAt: datasetReadAt,
    error: datasetError,
    refetch: refetchDataset,
  } = useQuery({
    queryKey: ['dataset', datasetId],
    queryFn: () => fetchDataset(datasetId!),
    enabled: !!datasetId,
    // Always refetch on return so the processing or ready status is current.
    // Otherwise a stale cached "pending" looks as if the upload silently failed.
    refetchOnMount: 'always',
    refetchInterval: (query) => {
      const status = query.state.data?.video_status;
      if (status === 'uploading' || status === 'processing') return 3000;
      if (status === 'error') return 10000; // slow-poll so UI catches external fixes
      // A zip waiting for its series to be chosen: keep polling, since another
      // manager may choose, or the reply to this person's choice may have been
      // lost.
      if (query.state.data && seriesChoice(query.state.data)) return 10000;
      return false;
    },
  });

  const { data: samples = [], isLoading } = useQuery({
    queryKey: ['samples', datasetId],
    queryFn: () => fetchSamples(datasetId!),
    enabled: !!datasetId,
  });

  const members = org?.members ?? [];
  const isSuperuser = useAuthStore((s) => s.user?.is_superuser ?? false);

  const canManageAssignments = isSuperuser || isManagerRole(org?.my_role);

  const deleteDatasetMut = useMutation({
    mutationFn: (password: string) => deleteDataset(datasetId!, password),
    onSuccess: () => {
      const wsId = dataset?.workspace_id;
      if (wsId) {
        // Remove the dataset from the workspace's cached list before going back
        // to it. Otherwise its card would request the deleted dataset's
        // thumbnail once.
        queryClient.setQueryData<Dataset[]>(['datasets', wsId], (list) =>
          list?.filter((d) => d.id !== datasetId),
        );
        void queryClient.invalidateQueries({ queryKey: ['datasets', wsId] });
      }
      forgetProcessingStart(datasetId!);
      toast('success', 'Dataset deleted');
      void navigate(wsId ? `/org/${orgSlug}/ws/${wsId}` : `/org/${orgSlug}`);
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to delete dataset'), { cause: err }),
  });

  // For a CT, frames are called slices and counted from 1, as is usual in
  // radiology (see lib/frameNaming); numbers typed in are converted back to the
  // frames they name. The workspace's kind is checked too, because a dataset in
  // a CT workspace that has no scan yet still reports video as its media kind.
  const isScan = dataset?.media_kind === 'ct' || route.workspace?.kind === 'ct';
  const naming = namingFor(isScan ? 'ct' : 'video');

  const {
    refreshSamples,
    changeRoster,
    changeStatus,
    statusMut,
    trackedApprove,
    setTrackedApprove,
    emptyApprove,
    setEmptyApprove,
    deleteMut,
    renameMut,
  } = useSampleMutations({
    datasetId,
    samples,
    onDeleteEnded: () => setDeletingId(null),
    onRenamed: () => setRenamingId(null),
  });

  const videoStatus = dataset?.video_status ?? 'pending';
  // True while this tab is sending the file. Until the upload ends, the server
  // (and any copy of the dataset read before then) still reports "pending".
  const sendingHere = useUploadStore((s) =>
    datasetId ? shownUpload(s, datasetId, datasetReadAt) != null : false,
  );

  // Stats
  const statusCounts = {
    pending: samples.filter((s) => s.status === 'pending').length,
    in_progress: samples.filter((s) => s.status === 'in_progress').length,
    completed: samples.filter((s) => s.status === 'completed').length,
    review: samples.filter((s) => s.status === 'review').length,
    approved: samples.filter((s) => s.status === 'approved').length,
  };

  const deletingSample = samples.find((s) => s.id === deletingId);
  const thumbSrc = useThumbnail(datasetId, videoStatus === 'ready');

  // A missing, inaccessible or malformed dataset shows a problem page instead
  // of an empty header over a working upload zone. A failed background refresh
  // keeps the page, unless it reports that the dataset is gone.
  if (datasetError && (!dataset || isNotFoundError(datasetError)))
    return (
      <ResourceProblem
        kind="dataset"
        error={datasetError}
        onRetry={() => void refetchDataset()}
        back={
          route.ready && route.workspace
            ? { to: `/org/${orgSlug}/ws/${workspaceId}`, label: `Back to ${route.workspace.name}` }
            : undefined
        }
      />
    );
  // The dataset lives in another workspace than the address says: go there,
  // so the breadcrumb and the sidebar show where it really is.
  if (dataset && dataset.workspace_id !== workspaceId)
    return <Navigate to={pathWithSegment(location, 4, dataset.workspace_id)} replace />;
  if (route.redirectTo) return <Navigate to={route.redirectTo} replace />;
  if (route.problem)
    return (
      <ResourceProblem
        kind={route.problem.kind}
        error={route.problem.error}
        onRetry={route.problem.retry}
      />
    );
  if (!route.ready || !dataset) return <PageLoader />;
  const scan = videoStatus === 'ready' ? readScanMeta(dataset) : null;
  const choice = seriesChoice(dataset);
  const showChooser = choice !== null && uploadInsteadOf !== dataset.video_version;

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <DatasetHeader
        dataset={dataset}
        thumbSrc={thumbSrc}
        statusLabel={sendingHere ? 'uploading' : choice ? 'choose a series' : videoStatus}
        videoStatus={videoStatus}
        scan={scan}
        hasSamples={samples.length > 0}
        canManage={canManageAssignments}
        naming={naming}
        onQuality={() => setShowQuality(true)}
        onDelete={() => setShowDeleteDataset(true)}
      />

      {/* ═══ UPLOAD / PROCESSING / ERROR STATES ═══ */}
      {showChooser && (
        <SeriesChooser
          datasetId={datasetId!}
          choice={choice}
          canChoose={canManageAssignments}
          onChosen={() => {
            refreshSamples();
            void queryClient.invalidateQueries({ queryKey: ['datasets'] });
          }}
          onUploadAnother={() => setUploadInsteadOf(dataset.video_version)}
        />
      )}
      {!showChooser && (
        <VideoUploadPanel
          datasetId={datasetId!}
          videoStatus={videoStatus}
          videoError={dataset.video_error}
          videoErrorRetryable={dataset.video_error_retryable}
          videoWarning={dataset.video_warning}
          processingProgress={dataset.processing_progress}
          processingIdleSeconds={dataset.processing_idle_seconds}
          statusReadAt={datasetReadAt}
          canReset={canManageAssignments}
          scan={dataset.media_kind === 'ct'}
          workspaceKind={route.workspace?.kind}
          madeFromClips={dataset.made_from != null}
          onChange={() => {
            refreshSamples();
            // Refresh the workspace's dataset cards too. Otherwise an upload
            // that ends after the workspace page was left would leave its card
            // showing "pending" there.
            void queryClient.invalidateQueries({ queryKey: ['datasets'] });
          }}
        />
      )}
      {dataset.made_from && (
        <MadeFromClips madeFrom={dataset.made_from} orgSlug={orgSlug!} workspaceId={workspaceId!} />
      )}
      {dataset.stream_quality && (
        <StreamQualityDialog
          open={showQuality}
          onClose={() => setShowQuality(false)}
          datasetId={datasetId!}
          currentQuality={dataset.stream_quality}
          sourceHeight={dataset.height}
          sourceWidth={dataset.width}
          streamFps={dataset.fps}
          sourceFps={dataset.source_fps}
          onChanged={refreshSamples}
        />
      )}

      {/* ═══ SAMPLE SUMMARY ═══ */}
      {samples.length > 0 && (
        <div className="page-section px-5 py-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {STATUS_ENTRIES.map((s) => (
              <div key={s.key} className="text-center">
                <div className={`text-sm font-bold tabular-nums ${s.text}`}>
                  {formatNumber(statusCounts[s.key])}
                </div>
                <div className="text-[0.5625rem] font-semibold uppercase tracking-wider text-slate-400">
                  {s.label}
                </div>
              </div>
            ))}
            <div className="flex-1 ml-2 min-w-[8rem]">
              <div className="h-2 rounded-full bg-slate-100 overflow-hidden flex">
                {/* Same order as the labels above so the bar reads left-to-right identically */}
                {STATUS_ENTRIES.map((s) =>
                  statusCounts[s.key] > 0 ? (
                    <div
                      key={s.key}
                      className={`h-full ${s.bar}`}
                      title={`${s.label}: ${formatNumber(statusCounts[s.key])}`}
                      style={{ width: `${(statusCounts[s.key] / samples.length) * 100}%` }}
                    />
                  ) : null,
                )}
              </div>
            </div>
            <Link
              to={`/org/${orgSlug}/ws/${workspaceId}/insights`}
              className="flex items-center gap-1 text-xs text-brand-600 hover:text-brand-800 font-medium transition-colors flex-shrink-0"
              title="Workspace statistics"
            >
              <BarChart3 size={13} /> Details
            </Link>
          </div>
        </div>
      )}

      {/* ═══ SAMPLES ═══ */}
      <SamplesTable
        slices={dataset.media_kind === 'ct'}
        fps={dataset.fps}
        samples={samples}
        members={members}
        canManageAssignments={canManageAssignments}
        isLoading={isLoading}
        videoStatus={videoStatus}
        statusPending={statusMut.isPending}
        onNewSample={() => setShowCreateSample(true)}
        onOpen={(id) => void navigate(`/editor/${id}`)}
        onAssign={changeRoster}
        onStatus={(sampleId, status) => void changeStatus(sampleId, status)}
        onDelete={(id) => setDeletingId(id)}
        rename={{
          id: renamingId,
          name: renamingName,
          onStart: (id, name) => {
            setRenamingId(id);
            setRenamingName(name);
          },
          onChange: setRenamingName,
          onCancel: () => setRenamingId(null),
          onSubmit: (sampleId, name) => renameMut.mutate({ sampleId, name }),
        }}
      />

      <CreateSampleDialog
        open={showCreateSample}
        onClose={() => setShowCreateSample(false)}
        dataset={dataset}
        samples={samples}
        isScan={isScan}
        naming={naming}
        refreshSamples={refreshSamples}
      />

      {/* ── Delete Confirm ── */}
      <ConfirmDialog
        // The dialog closes when the sample leaves the list (deleted elsewhere).
        // Without the sample's name there would be nothing to type, and the
        // typed-name check would no longer protect the delete.
        open={!!deletingSample}
        onClose={() => setDeletingId(null)}
        onConfirm={(password) => {
          if (deletingId) deleteMut.mutate({ id: deletingId, password });
        }}
        title="Delete Sample"
        message={`Delete "${deletingSample?.name ?? ''}"? Its annotations, review verdicts and issues are deleted with it. This cannot be undone.`}
        confirmLabel="Delete"
        danger
        // A sample has every annotator's work on it, so deleting it asks for
        // the typed name, as for a dataset or a workspace, not just a click.
        confirmName={deletingSample?.name}
        confirmNoun="sample"
        askPassword
        loading={deleteMut.isPending}
      />

      <ConfirmDialog
        open={showDeleteDataset}
        onClose={() => setShowDeleteDataset(false)}
        onConfirm={(password) => deleteDatasetMut.mutate(password)}
        title="Delete Dataset"
        message={deleteDatasetMessage(
          dataset.name,
          naming.thing,
          // The server reports pending until it has the whole file.
          dataset.video_status !== 'pending',
          samples.length,
        )}
        confirmLabel="Delete dataset"
        danger
        // Typing the name is required because this action can erase someone's
        // entire annotation work, and a single click is too easy.
        confirmName={dataset.name}
        confirmNoun="dataset"
        // The server also asks for the person's own password, so that a
        // borrowed session is not enough to erase a dataset.
        askPassword
        loading={deleteDatasetMut.isPending}
      />

      <ConfirmDialog
        open={trackedApprove !== null}
        onClose={() => setTrackedApprove(null)}
        onConfirm={() => {
          if (trackedApprove) void changeStatus(trackedApprove.id, 'approved', true);
          setTrackedApprove(null);
        }}
        title="Tracked shapes not added yet"
        message={finalTrackedNotAddedMessage(trackedApprove?.count ?? 0, naming)}
        confirmLabel="Approve anyway"
      />

      <ConfirmDialog
        open={emptyApprove !== null}
        onClose={() => setEmptyApprove(null)}
        onConfirm={() => {
          if (emptyApprove) statusMut.mutate({ sampleId: emptyApprove, status: 'approved' });
          setEmptyApprove(null);
        }}
        title="Approve with an empty final set?"
        message={EMPTY_FINAL_SET_QUESTION}
        confirmLabel="Approve anyway"
      />
    </div>
  );
}
