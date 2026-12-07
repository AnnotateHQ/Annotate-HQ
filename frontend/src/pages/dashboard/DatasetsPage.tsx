import { useId, useState } from 'react';
import { Link, Navigate, useParams, useNavigate } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Film,
  Scan,
  Plus,
  Tag,
  Search,
  ChevronRight,
  Trash2,
  SlidersHorizontal,
} from 'lucide-react';
import { deleteWorkspace } from '@/api/workspaces';
import { fetchDatasets, createDataset } from '@/api/datasets';
import { useThumbnail } from '@/hooks/useThumbnail';
import { useToastStore } from '@/stores/toastStore';
import { useAuthStore } from '@/stores/authStore';
import { useUploadStore, type UploadInFlight } from '@/stores/uploadStore';
import { isAdminRole, isManagerRole } from '@/lib/roles';
import Modal from '@/components/ui/Modal';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import ResourceProblem from '@/components/ui/ResourceProblem';
import PageLoader from '@/components/ui/PageLoader';
import { useWorkspaceRoute } from '@/hooks/useWorkspaceRoute';
import WorkspaceKindBadge from '@/components/dashboard/WorkspaceKindBadge';
import { kindOf } from '@/lib/workspaceKind';
import { isBlankName } from '@/lib/names';
import { MAX_LENGTH } from '@/lib/fieldChecks';
import { formatFps } from '@/lib/streamQuality';
import { readScanMeta, roundMm, seriesChoice } from '@/lib/scanSeries';
import type { Dataset } from '@/types';
import { extractErrorMessage } from '@/lib/apiErrors';
import { useMutateOnce } from '@/hooks/useMutateOnce';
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
 *  tab is sending the video. */
function CardStatus({ ds, upload }: { ds: Dataset; upload?: UploadInFlight }) {
  if (upload) return <span className="badge-amber">uploading {upload.progress}%</span>;
  if (seriesChoice(ds)) return <span className="badge-amber">choose a series</span>;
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
  const [showCreate, setShowCreate] = useState(false);
  const [showDeleteWorkspace, setShowDeleteWorkspace] = useState(false);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [search, setSearch] = useState('');
  const formId = useId();

  // Checks that the workspace in the address exists, is open to this person,
  // and belongs to the organization in the address. A missing workspace shows a
  // problem page, not "No datasets yet" with a New dataset button.
  const route = useWorkspaceRoute(orgSlug, workspaceId);
  // Each dataset of a CT scans workspace has a scan; each dataset of a
  // video workspace has a video.
  const isCt = route.workspace?.kind === 'ct';
  const { workspace, org } = route;

  // Creating a dataset is a manager action (the API refuses it for annotators),
  // so the button is shown only to managers. Offering it to an annotator would
  // only produce a 403 after they have filled in the form.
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
  const { data: datasets = [], isLoading } = useQuery({
    queryKey: ['datasets', workspaceId],
    queryFn: () => fetchDatasets(workspaceId!),
    enabled: !!workspaceId,
    // Poll while a file here is on its way or being processed, so that a card
    // changes to "ready" without a reload.
    refetchInterval: (query) =>
      datasetsPollMs(query.state.data ?? [], (id) => useUploadStore.getState().sending[id] != null),
  });

  const createMutation = useMutation({
    mutationFn: () =>
      createDataset(workspaceId!, { name: name.trim(), description: desc || undefined }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['datasets', workspaceId] });
      // The Assignments page names each sample's dataset, so refetch it.
      void queryClient.invalidateQueries({ queryKey: ['my-samples-enriched'] });
      setShowCreate(false);
      setName('');
      setDesc('');
      toast('success', 'Dataset created');
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to create dataset'), { cause: err }),
  });
  const createOnce = useMutateOnce(createMutation);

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
          <Link
            to={`/org/${orgSlug}/ws/${workspaceId}/labels`}
            className="inline-flex items-center gap-1.5 rounded-md border border-purple-300 bg-purple-50 px-3 py-1.5 text-xs font-semibold text-purple-700 shadow-sm hover:bg-purple-100 hover:border-purple-400 transition-colors"
          >
            <Tag size={14} /> Labels
          </Link>
          <Link
            to={`/org/${orgSlug}/ws/${workspaceId}/models`}
            className="inline-flex items-center gap-1.5 rounded-md border border-purple-300 bg-purple-50 px-3 py-1.5 text-xs font-semibold text-purple-700 shadow-sm hover:bg-purple-100 hover:border-purple-400 transition-colors"
          >
            <SlidersHorizontal size={14} /> Models
          </Link>
          {canManage && (
            <button onClick={() => setShowCreate(true)} className="btn-primary gap-1.5">
              <Plus size={14} /> New dataset
            </button>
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
            {datasets.length === 0 && (
              <p className="text-xs text-slate-400 mt-1">
                {canManage
                  ? `Create a dataset and upload a ${isCt ? 'CT scan' : 'video'} to get started`
                  : 'Datasets appear here once an owner, admin or manager creates them.'}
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
                <CardStatus ds={ds} upload={sending[ds.id]} />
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

      {/* Create modal */}
      <Modal
        open={showCreate}
        onClose={() => setShowCreate(false)}
        title="New Dataset"
        onSubmit={() => !isBlankName(name) && !createMutation.isPending && createOnce()}
        footer={
          <>
            <button className="btn-secondary" onClick={() => setShowCreate(false)}>
              Cancel
            </button>
            <button
              className="btn-primary"
              disabled={isBlankName(name) || createMutation.isPending}
              onClick={() => createOnce()}
            >
              {createMutation.isPending ? 'Creating…' : 'Create dataset'}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-name`}>
              Dataset name
            </label>
            <input
              id={`${formId}-name`}
              className="input"
              value={name}
              maxLength={MAX_LENGTH.datasetName}
              onChange={(e) => setName(e.target.value)}
              placeholder={isCt ? 'e.g. Abdomen CT 012' : 'e.g. Cholecystectomy Phase 1'}
              autoFocus
            />
          </div>
          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-description`}>
              Description (optional)
            </label>
            <input
              id={`${formId}-description`}
              className="input"
              value={desc}
              maxLength={MAX_LENGTH.datasetDescription}
              onChange={(e) => setDesc(e.target.value)}
              placeholder="Short description…"
            />
          </div>
          <p className="text-xs text-slate-500">
            {isCt ? 'One scan per dataset.' : 'One video per dataset.'}
          </p>
        </div>
      </Modal>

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
