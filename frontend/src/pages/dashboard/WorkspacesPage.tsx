import { useId, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Layers, Plus, ArrowLeft, ChevronRight, Palette } from 'lucide-react';
import { fetchOrganization } from '@/api/organizations';
import { fetchWorkspaces, createWorkspace } from '@/api/workspaces';
import { useToastStore } from '@/stores/toastStore';
import Modal from '@/components/ui/Modal';
import ResourceProblem from '@/components/ui/ResourceProblem';
import PageLoader from '@/components/ui/PageLoader';
import { ORG_ROLE_CARDS } from '@/lib/roles';
import { isBlankName } from '@/lib/names';
import { slugify, slugProblem, MAX_LENGTH } from '@/lib/fieldChecks';
import { KIND_ICONS, KIND_NAMES, kindOf } from '@/lib/workspaceKind';
import WorkspaceKindBadge from '@/components/dashboard/WorkspaceKindBadge';
import type { WorkspaceKind } from '@/types';
import { extractErrorMessage, isNotFoundError } from '@/lib/apiErrors';
import { useMutateOnce } from '@/hooks/useMutateOnce';

const PRESET_COLORS = [
  '#059669',
  '#0891b2',
  '#2563eb',
  '#7c3aed',
  '#db2777',
  '#ea580c',
  '#ca8a04',
  '#64748b',
  '#dc2626',
  '#16a34a',
];

export default function WorkspacesPage() {
  const { orgSlug } = useParams<{ orgSlug: string }>();
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [color, setColor] = useState(PRESET_COLORS[0]);
  const formId = useId();
  // What the new workspace is for (video or CT scans). It is always
  // asked, never assumed, because a workspace is one kind or the other.
  const [kind, setKind] = useState<WorkspaceKind | null>(null);

  const {
    data: org,
    isLoading: orgLoading,
    error: orgError,
    refetch: refetchOrg,
  } = useQuery({
    queryKey: ['organization', orgSlug],
    queryFn: () => fetchOrganization(orgSlug!),
    enabled: !!orgSlug,
  });

  const { data: workspaces = [], isLoading } = useQuery({
    queryKey: ['workspaces', org?.id],
    queryFn: () => fetchWorkspaces(org!.id),
    enabled: !!org?.id,
  });

  const createMutation = useMutation({
    mutationFn: () => createWorkspace(org!.id, { name: name.trim(), slug, color, kind: kind! }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['workspaces', org?.id] });
      setShowCreate(false);
      setName('');
      setSlug('');
      setColor(PRESET_COLORS[0]);
      setKind(null);
      toast('success', 'Workspace created');
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to create workspace'), { cause: err }),
  });
  const createOnce = useMutateOnce(createMutation);

  function handleNameChange(value: string) {
    setName(value);
    setSlug(slugify(value));
  }
  // Shown under the field, since the server's refusal only quotes its raw
  // pattern.
  const slugIssue = slugProblem(slug);
  const canCreate =
    !!kind &&
    !isBlankName(name) &&
    !!slug.trim() &&
    slugIssue === null &&
    !createMutation.isPending;

  if (orgLoading) return <PageLoader />;
  // A missing, inaccessible or malformed organization shows a problem page,
  // not "No workspaces yet" as if the organization existed and were empty.
  if (!org || isNotFoundError(orgError))
    return (
      <ResourceProblem kind="organization" error={orgError} onRetry={() => void refetchOrg()} />
    );

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <Link
        to="/"
        className="inline-flex items-center gap-1 text-xs font-medium text-slate-400 hover:text-slate-600 transition-colors"
      >
        <ArrowLeft size={12} /> Organizations
      </Link>

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <h2 className="section-heading text-base truncate" title={org.name}>
              {org.name}
            </h2>
            {org?.my_role &&
              (() => {
                const rc = ORG_ROLE_CARDS[org.my_role];
                const RoleIcon = rc.icon;
                return (
                  <span
                    className={`inline-flex items-center gap-1 text-[0.625rem] font-medium px-2 py-0.5 rounded-full border ${rc.classes}`}
                    title={rc.desc}
                  >
                    <RoleIcon size={10} />
                    {rc.label}
                  </span>
                );
              })()}
          </div>
        </div>
        {org?.my_role && org.my_role !== 'annotator' && (
          <button onClick={() => setShowCreate(true)} className="btn-primary gap-1.5">
            <Plus size={14} /> New workspace
          </button>
        )}
      </div>

      {isLoading ? (
        <p className="text-sm text-slate-400">Loading…</p>
      ) : workspaces.length === 0 ? (
        <div className="text-center py-20">
          <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100">
            <Layers size={24} className="text-slate-400" />
          </div>
          <p className="text-sm font-medium text-slate-700">No workspaces yet</p>
          <p className="text-xs text-slate-400 mt-1">
            {/* As with the New workspace button, only those who may create a
                workspace are told to. */}
            {org?.my_role && org.my_role !== 'annotator'
              ? 'Create a workspace for videos or for CT scans, then add its datasets and labels.'
              : 'Workspaces appear here once an owner, admin or manager creates them.'}
          </p>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {workspaces.map((ws) => {
            const KindIcon = KIND_ICONS[kindOf(ws)];
            return (
              <Link
                key={ws.id}
                to={`/org/${orgSlug}/ws/${ws.id}`}
                className="page-section flex min-w-0 items-center gap-4 px-5 py-4 hover:border-brand-300 hover:shadow-md transition-all group"
              >
                <div
                  className="flex h-10 w-10 items-center justify-center rounded-lg flex-shrink-0"
                  style={{ backgroundColor: ws.color ?? '#059669' }}
                >
                  <KindIcon size={18} className="text-white" />
                </div>
                <div className="flex-1 min-w-0">
                  {/* In a narrow card the badge goes under the name rather
                      than squeezing it to a letter. */}
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="max-w-full text-sm font-semibold text-slate-900 truncate">
                      {ws.name}
                    </span>
                    <WorkspaceKindBadge kind={kindOf(ws)} />
                  </div>
                  <div className="mono mt-0.5 truncate" title={ws.description ?? ws.slug}>
                    {ws.description ?? ws.slug}
                  </div>
                </div>
                <ChevronRight
                  size={15}
                  className="text-slate-300 group-hover:text-brand-500 transition-colors flex-shrink-0"
                />
              </Link>
            );
          })}
        </div>
      )}

      {/* Create Modal */}
      <Modal
        open={showCreate}
        onClose={() => {
          setShowCreate(false);
          setName('');
          setSlug('');
          setKind(null);
        }}
        title="New workspace"
        width="max-w-md"
        onSubmit={() => canCreate && createOnce()}
        footer={
          <>
            <button
              className="btn-secondary"
              onClick={() => {
                setShowCreate(false);
                setName('');
                setSlug('');
                setKind(null);
              }}
            >
              Cancel
            </button>
            <button
              className="btn-primary"
              disabled={!canCreate}
              title={kind ? undefined : 'Choose what the workspace is for first'}
              onClick={() => createOnce()}
            >
              {createMutation.isPending ? 'Creating…' : 'Create'}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          {/* First, what it is for: it cannot change once it has datasets. */}
          <fieldset className="field-stack">
            <legend className="field-label">What is this workspace for?</legend>
            <div className="grid grid-cols-2 gap-2" role="radiogroup">
              {(
                [
                  ['video', 'Videos (MP4, MOV, MKV, AVI, WebM)'],
                  ['ct', 'DICOM or NIfTI scans'],
                ] as const
              ).map(([k, what]) => {
                const KindIcon = KIND_ICONS[k];
                const on = kind === k;
                return (
                  <button
                    key={k}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => setKind(k)}
                    className={`flex flex-col items-start gap-1 rounded-lg border-2 px-3 py-2.5 text-left transition-colors ${
                      on
                        ? 'border-brand-600 bg-brand-50'
                        : 'border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                      <KindIcon size={15} />
                      {KIND_NAMES[k]}
                    </span>
                    <span className="text-xs text-slate-500">{what}</span>
                  </button>
                );
              })}
            </div>
            <p className="text-[0.6875rem] text-slate-500">
              {/* Says why Create is disabled while no kind is chosen. */}
              {kind ? '' : 'Choose one to create the workspace. '}It cannot be changed once the
              workspace has a dataset.
            </p>
          </fieldset>
          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-name`}>
              Workspace name
            </label>
            <input
              id={`${formId}-name`}
              className="input"
              value={name}
              maxLength={MAX_LENGTH.workspaceName}
              onChange={(e) => handleNameChange(e.target.value)}
              placeholder={kind === 'ct' ? 'e.g. Abdominal CT' : 'e.g. Cholecystectomy Study'}
            />
          </div>
          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-slug`}>
              Slug
            </label>
            <input
              id={`${formId}-slug`}
              className="input"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder={kind === 'ct' ? 'abdominal-ct' : 'cholecystectomy-study'}
              aria-invalid={slugIssue !== null}
              aria-describedby={slugIssue ? `${formId}-slug-problem` : undefined}
            />
            {slugIssue && (
              <p id={`${formId}-slug-problem`} className="text-[0.625rem] text-red-500">
                {slugIssue}
              </p>
            )}
          </div>
          <div className="field-stack">
            <label className="field-label flex items-center gap-1">
              <Palette size={10} /> Color
            </label>
            <div className="flex items-center gap-2 flex-wrap">
              {PRESET_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setColor(c)}
                  aria-label={`Color ${c}`}
                  className={`w-7 h-7 rounded-lg border-2 transition-all ${
                    color === c
                      ? 'border-slate-900 scale-110 shadow-sm'
                      : 'border-transparent hover:scale-105'
                  }`}
                  style={{ backgroundColor: c }}
                />
              ))}
            </div>
          </div>
        </div>
      </Modal>
    </div>
  );
}
