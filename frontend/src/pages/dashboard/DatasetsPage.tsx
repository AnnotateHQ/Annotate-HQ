import { useState } from 'react';
import { Link, Navigate, useParams, useNavigate } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Clapperboard, Film, Scan, Search, ChevronRight, Trash2, Upload } from 'lucide-react';
import { deleteWorkspace } from '@/api/workspaces';
import { fetchDatasets } from '@/api/datasets';
import { useThumbnail } from '@/hooks/useThumbnail';
import { useToastStore } from '@/stores/toastStore';
import { useAuthStore } from '@/stores/authStore';
import { useUploadStore, type UploadInFlight } from '@/stores/uploadStore';
import { isAdminRole, isManagerRole } from '@/lib/roles';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import ResourceProblem from '@/components/ui/ResourceProblem';
import PageLoader from '@/components/ui/PageLoader';
import { useWorkspaceRoute } from '@/hooks/useWorkspaceRoute';
import WorkspaceKindBadge from '@/components/dashboard/WorkspaceKindBadge';
import MultiUploadDialog from '@/components/dashboard/MultiUploadDialog';
import WorkspaceClipsDialog from '@/components/dashboard/WorkspaceClipsDialog';
import WorkspaceActionsMenu from '@/components/dashboard/WorkspaceActionsMenu';
import { kindOf } from '@/lib/workspaceKind';
import { formatFps } from '@/lib/streamQuality';
import { readScanMeta, roundMm, seriesChoice } from '@/lib/scanSeries';
import type { Dataset } from '@/types';
import { extractErrorMessage } from '@/lib/apiErrors';
import { formatNumber } from '@/lib/formatNumber';
import { removeOnceUnused } from '@/lib/orgCache';
import { datasetsPollMs } from '@/lib/datasetPolling';

const STATUS_BADGE: Record<string, string> = {
  pending: 'badge-slate',
  uploading: 'badge-amber',
  processing: 'badge-sky',
  ready: 'badge-brand',
  error: 'badge-red',
};

function DatasetThumbnail({
  datasetId,
  name,
  isCt,
}: {
  datasetId: string;
  name: string;
  isCt: boolean;
}) {
  const src = useThumbnail(datasetId);
  const Placeholder = isCt ? Scan : Film;
  return (
    <div className="aspect-video bg-black">
      {src ? (
        <img src={src} alt={name} className="w-full h-full object-contain" loading="lazy" />
      ) : (
        <div className="w-full h-full flex items-center justify-center">
          <Placeholder size={32} className="text-slate-500" />
        </div>
      )}
    </div>
  );
}

/** The dataset's status from the server, or the upload progress while this
 *  tab is sending the video, or waiting to send it. */
function CardStatus({
  ds,
  upload,
  waiting,
  failed,
}: {
  ds: Dataset;
  upload?: UploadInFlight;
  waiting: boolean;
  /** This tab's last upload here failed (its reason is on the dataset's page). */
  failed: boolean;
}) {
  if (upload?.waiting || (waiting && !upload))
    return <span className="badge-slate">waiting to upload</span>;
  if (upload) return <span className="badge-amber">uploading {upload.progress}%</span>;
  if (failed) return <span className="badge-red">upload failed</span>;
  if (seriesChoice(ds)) return <span className="badge-amber">choose a series</span>;
  if (ds.made_from && ds.video_status === 'uploading')
    return <span className="badge-amber">joining clips</span>;
  // How far processing has gone, as on the dataset's page.
  if (ds.video_status === 'processing' && ds.processing_progress != null)
    return (
      <span className={STATUS_BADGE.processing}>
        processing {Math.round(ds.processing_progress * 100)}%
      </span>
    );
  return <span className={STATUS_BADGE[ds.video_status] ?? 'badge-slate'}>{ds.video_status}</span>;
}

/** The figures on a card: slices, spacing and modality for a CT; frames,
 *  frame rate and length for a video. A scan that has not been read yet shows
 *  dashes, never a video's frames and fps. */
function cardStats(ds: Dataset, isCt: boolean): [string, string][] {
  const scan = readScanMeta(ds);
  if (scan)
    return [
      [formatNumber(scan.shape[0]), 'Slices'],
      [`${roundMm(scan.spacing[2])} mm`, 'Spacing'],
      [scan.modality ?? '–', 'Modality'],
    ];
  if (isCt || ds.media_kind === 'ct')
    return [
      ['–', 'Slices'],
      ['–', 'Spacing'],
      ['–', 'Modality'],
    ];
  return [
    [ds.frame_count != null ? formatNumber(ds.frame_count) : '–', 'Frames'],
    [formatFps(ds.fps), 'FPS'],
    [ds.duration_seconds ? `${Math.round(ds.duration_seconds)}s` : '–', 'Duration'],
  ];
}

export default function DatasetsPage() {
  const { orgSlug, workspaceId } = useParams<{ orgSlug: string; workspaceId: string }>();
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);

  const navigate = useNavigate();
  const [showUpload, setShowUpload] = useState(false);
  const [showClips, setShowClips] = useState(false);
  const [showDeleteWorkspace, setShowDeleteWorkspace] = useState(false);
  const [search, setSearch] = useState('');

  // Checks that the workspace in the address exists, is open to this person,
  // and belongs to the organization in the address. A missing workspace shows a
  // problem page, not "No datasets yet" with an upload button.
  const route = useWorkspaceRoute(orgSlug, workspaceId);
  // Each dataset of a CT scans workspace has a scan; each dataset of a
  // video workspace has a video.
  const isCt = route.workspace?.kind === 'ct';
  const { workspace, org } = route;

  // Uploading makes datasets, a manager action (the API refuses it for
  // annotators), so the button is shown only to managers. Offering it to an
  // annotator would only produce a 403 once the files are chosen.
  const isSuperuser = useAuthStore((s) => s.user?.is_superuser ?? false);
  const canManage = isSuperuser || isManagerRole(org?.my_role);
  // Deleting the workspace needs a higher role than managing it: a manager
  // runs the work inside it, but ending the project is for the owner or an
  // admin. The API enforces the same rule; this check only hides the button
  // from people the API would refuse.
  const canDeleteWorkspace = isSuperuser || isAdminRole(org?.my_role);

  // Videos this tab is still sending. The server reports "pending" until it
  // has the whole file.
  const sending = useUploadStore((s) => s.sending);
  const queued = useUploadStore((s) => s.queued);
  const failed = useUploadStore((s) => s.failed);
  const { data: datasets = [], isLoading } = useQuery({
    queryKey: ['datasets', workspaceId],
    queryFn: () => fetchDatasets(workspaceId!),
    enabled: !!workspaceId,
    // Poll while a file here is on its way or being processed, so that a card
    // changes to "ready" without a reload.
    refetchInterval: (query) =>
      datasetsPollMs(query.state.data ?? [], (id) => useUploadStore.getState().sending[id] != null),
  });

  const deleteWorkspaceMutation = useMutation({
    mutationFn: (password: string) => deleteWorkspace(workspaceId!, password),
    onSuccess: () => {
      // The page we are standing on no longer exists. Its own cache entries are
      // removed, not invalidated: they would otherwise outlive the workspace, and
      // the Back button would serve them as a live-looking page whose every
      // action 404s. They go once this page has left, so they are not fetched
      // again first.
      removeOnceUnused(queryClient, { queryKey: ['workspace', workspaceId] });
      removeOnceUnused(queryClient, { queryKey: ['datasets', workspaceId] });
      void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      void queryClient.invalidateQueries({ queryKey: ['my-samples-enriched'] });
      setShowDeleteWorkspace(false);
      toast('success', 'Workspace deleted');
      void navigate(`/org/${orgSlug}`, { replace: true });
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to delete workspace'), { cause: err }),
  });

  const filtered = datasets.filter(
    (ds) => !search || ds.name.toLowerCase().includes(search.toLowerCase()),
  );

  if (route.redirectTo) return <Navigate to={route.redirectTo} replace />;
  if (route.problem)
    return (
      <ResourceProblem
        kind={route.problem.kind}
        error={route.problem.error}
        onRetry={route.problem.retry}
        back={
          route.problem.kind === 'workspace' && org
            ? { to: `/org/${orgSlug}`, label: `Back to ${org.name}` }
            : undefined
        }
      />
    );
  if (!route.ready || !workspace) return <PageLoader />;

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Truncated, with the whole name on hover, so that a long name
            without spaces does not run off the page. */}
        <div className="flex min-w-0 items-center gap-2.5">
          <h2 className="section-heading text-base truncate" title={workspace.name}>
            {workspace.name}
          </h2>
          <WorkspaceKindBadge kind={kindOf(workspace)} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canManage && (
            <>
              <WorkspaceActionsMenu
                actions={[
                  {
                    label: isCt ? 'Samples from slice marks' : 'Create clips',
                    icon: <Clapperboard size={14} />,
                    onSelect: () => setShowClips(true),
                  },
                ]}
              />
              <button onClick={() => setShowUpload(true)} className="btn-primary gap-1.5">
                <Upload size={14} /> {isCt ? 'Upload scans' : 'Upload videos'}
              </button>
            </>
          )}
        </div>
      </div>

      {/* Search */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 max-w-xs ml-auto">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            className="input pl-8 py-1"
            aria-label="Search datasets"
            placeholder="Search datasets…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {/* Card grid */}
      {isLoading ? (
        <p className="text-sm text-slate-400">Loading…</p>
      ) : filtered.length === 0 ? (
        <div className="page-section">
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <div className="w-16 h-16 rounded-2xl bg-slate-100 flex items-center justify-center mb-4">
              <Film size={28} className="text-slate-300" />
            </div>
            <p className="text-sm font-medium text-slate-500">
              {datasets.length === 0 ? 'No datasets yet' : 'No matching datasets'}
            </p>
            {datasets.length === 0 && !canManage && (
              <p className="text-xs text-slate-400 mt-1">
                Datasets appear here once an owner, admin or manager creates them.
              </p>
            )}
          </div>
        </div>
      ) : (
        <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-3">
          {filtered.map((ds) => (
            <Link
              key={ds.id}
              to={`/org/${orgSlug}/ws/${workspaceId}/ds/${ds.id}`}
              className="page-section min-w-0 hover:border-brand-300 hover:shadow-md transition-all group overflow-hidden"
            >
              {/* Thumbnail or placeholder */}
              {ds.video_status === 'ready' ? (
                <DatasetThumbnail datasetId={ds.id} name={ds.name} isCt={isCt} />
              ) : (
                <div className="aspect-video bg-slate-100 flex items-center justify-center">
                  {isCt ? (
                    <Scan size={32} className="text-slate-300" />
                  ) : (
                    <Film size={32} className="text-slate-300" />
                  )}
                </div>
              )}

              {/* Card header */}
              <div className="flex items-start gap-3 px-4 pt-3 pb-2">
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-slate-900 truncate">{ds.name}</div>
                  <div className="mono mt-0.5 truncate">{ds.id.slice(0, 8)}</div>
                </div>
                <ChevronRight
                  size={14}
                  className="text-slate-300 group-hover:text-brand-500 transition-colors mt-1"
                />
              </div>

              {/* Stats row */}
              <div className="grid grid-cols-3 gap-px bg-slate-100 mx-4 mb-3 rounded overflow-hidden text-center">
                {cardStats(ds, isCt).map(([value, name]) => (
                  <div key={name} className="bg-white py-2">
                    <div className="text-xs font-bold text-slate-900 tabular-nums">{value}</div>
                    <div className="text-[0.5625rem] text-slate-400 uppercase tracking-wider">
                      {name}
                    </div>
                  </div>
                ))}
              </div>

              {/* Footer */}
              <div className="flex items-center justify-between border-t border-slate-100 px-4 py-2">
                <CardStatus
                  ds={ds}
                  upload={sending[ds.id]}
                  waiting={!!queued[ds.id]}
                  failed={!!failed[ds.id] && ds.video_status === 'pending'}
                />
                {ds.width && ds.height && (
                  <span className="text-[0.625rem] font-mono text-slate-400">
                    {ds.width}×{ds.height}
                  </span>
                )}
              </div>
            </Link>
          ))}
        </div>
      )}

      {/* Deleting a workspace is rare and cannot be undone, so the button is
          at the bottom in small muted text rather than in the header beside
          the everyday buttons: reachable, but not inviting. It is for owners
          and admins only (the API enforces the same), and the dialog still
          asks for the typed name. */}
      {canDeleteWorkspace && (
        <div className="mt-10 pt-4 border-t border-slate-100 flex justify-end">
          <button
            onClick={() => setShowDeleteWorkspace(true)}
            // Without the name there is no type-to-confirm gate, so the
            // dialog must not be reachable before it has loaded.
            disabled={!workspace.name}
            className="inline-flex items-center gap-1 text-[0.6875rem] text-slate-400 hover:text-red-600 disabled:opacity-50 transition-colors"
            title="Delete this workspace and everything in it"
          >
            <Trash2 size={11} /> Delete this workspace
          </button>
        </div>
      )}

      {showUpload && (
        <MultiUploadDialog
          workspaceId={workspaceId!}
          kind={workspace.kind}
          existingNames={new Set(datasets.map((d) => d.name))}
          onClose={() => setShowUpload(false)}
          onCreated={() => {
            void queryClient.invalidateQueries({ queryKey: ['datasets', workspaceId] });
            void queryClient.invalidateQueries({ queryKey: ['my-samples-enriched'] });
          }}
        />
      )}

      {showClips && (
        <WorkspaceClipsDialog
          workspaceId={workspaceId!}
          scan={isCt}
          videoCount={datasets.filter((d) => d.video_status === 'ready').length}
          fps={Object.fromEntries(datasets.map((d) => [d.id, d.fps]))}
          onClose={() => setShowClips(false)}
        />
      )}

      <ConfirmDialog
        open={showDeleteWorkspace}
        onClose={() => setShowDeleteWorkspace(false)}
        onConfirm={(password) => deleteWorkspaceMutation.mutate(password)}
        title="Delete Workspace"
        // No dataset count: the list on this page is capped and can still be
        // loading, and a confirmation that says "removes 0 datasets" for a full
        // workspace is worse than one that gives no number at all.
        message={`Permanently delete "${workspace?.name ?? ''}"? Every dataset inside it is destroyed with it: ${isCt ? 'scans' : 'videos'}, samples, annotations, and any fine-tuned models trained here. This cannot be undone.`}
        // Typing the name is required because this deletes more in one action
        // than anything else in the app.
        confirmName={workspace?.name}
        confirmNoun="workspace"
        // The password is asked too: the server refuses a workspace delete
        // without it.
        askPassword
        confirmLabel="Delete workspace"
        danger
        loading={deleteWorkspaceMutation.isPending}
      />
    </div>
  );
}
