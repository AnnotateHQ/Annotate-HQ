import { useId, useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Building2, Plus, ChevronRight, Calendar } from 'lucide-react';
import { fetchOrganizations, createOrganization } from '@/api/organizations';
import { useToastStore } from '@/stores/toastStore';
import Modal from '@/components/ui/Modal';
import { ORG_ROLE_CARDS } from '@/lib/roles';
import { isBlankName } from '@/lib/names';
import { useAuthStore } from '@/stores/authStore';
import { KIND_WORDS } from '@/lib/workspaceKind';
import { slugify, slugProblem, MAX_LENGTH } from '@/lib/fieldChecks';
import { extractErrorMessage } from '@/lib/apiErrors';
import { useMutateOnce } from '@/hooks/useMutateOnce';

export default function OrganizationsPage() {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const formId = useId();
  const myEmail = useAuthStore((s) => s.user?.email);
  const isSuperuser = useAuthStore((s) => !!s.user?.is_superuser);

  const {
    data: orgs = [],
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['organizations'],
    queryFn: () => fetchOrganizations(),
    retry: 1,
    // Someone added to an organization while this page is open sees it when
    // they come back to the browser tab, without a reload.
    staleTime: 5_000,
    refetchOnWindowFocus: 'always',
    // Also poll every 25 s while there are none, so the empty state's "it
    // appears here once you are added" comes true without a reload.
    refetchInterval: (query) => (query.state.data?.length === 0 ? 25_000 : false),
  });
  const noOrganization = !isLoading && !error && orgs.length === 0;

  const createMutation = useMutation({
    mutationFn: () => createOrganization({ name: name.trim(), slug }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['organizations'] });
      setShowCreate(false);
      setName('');
      setSlug('');
      toast('success', 'Organization created');
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to create organization'), { cause: err }),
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
    !isBlankName(name) && !!slug.trim() && slugIssue === null && !createMutation.isPending;

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h2 className="section-heading text-base">Organizations</h2>
        {/* Without an organization, creating one is the second thing to
            offer, below how to join the team's (see the empty state). */}
        {!noOrganization && (
          <button onClick={() => setShowCreate(true)} className="btn-primary gap-1.5">
            <Plus size={14} /> New organization
          </button>
        )}
      </div>

      {error ? (
        <div className="rounded-lg border border-red-200 bg-red-50 px-5 py-4">
          <p className="text-sm font-medium text-red-700">Failed to load organizations</p>
          <p className="mt-1 text-xs text-red-600">{extractErrorMessage(error)}</p>
          <button onClick={() => void refetch()} className="mt-3 text-xs text-red-600 underline">
            Retry
          </button>
        </div>
      ) : isLoading ? (
        <p className="text-sm text-slate-400">Loading…</p>
      ) : orgs.length === 0 && isSuperuser ? (
        // The platform administrator of a fresh install: there is nobody to
        // ask, so the organization is theirs to create.
        <div className="text-center py-16">
          <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100">
            <Building2 size={24} className="text-slate-400" />
          </div>
          <p className="text-sm font-medium text-slate-700">You are not in an organization yet</p>
          <p className="mx-auto mt-1 max-w-sm text-xs text-slate-500">
            As the platform administrator, create your team&apos;s organization, then add its
            members on its Settings page.
          </p>
          <button onClick={() => setShowCreate(true)} className="btn-primary mt-5 gap-1.5">
            <Plus size={14} /> Create an organization
          </button>
        </div>
      ) : orgs.length === 0 ? (
        // Most people with no organization are new to a team that already
        // has one, so the page first explains how to be added. Offering
        // "Create one" first would lead a new annotator to make an empty
        // organization of their own instead.
        <div className="text-center py-16">
          <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100">
            <Building2 size={24} className="text-slate-400" />
          </div>
          <p className="text-sm font-medium text-slate-700">You are not in an organization yet</p>
          <p className="mx-auto mt-1 max-w-sm text-xs text-slate-500">
            To work with your team, ask one of its managers to add you to its organization. They
            need the email you sign in with
            {myEmail ? (
              <>
                : <span className="font-medium text-slate-700 break-all">{myEmail}</span>.
              </>
            ) : (
              '.'
            )}{' '}
            It appears here once you are added.
          </p>
          <div className="mt-6 border-t border-slate-100 pt-5">
            <p className="text-xs text-slate-400">Starting a project of your own instead?</p>
            <button onClick={() => setShowCreate(true)} className="btn-secondary mt-2 gap-1.5">
              <Plus size={14} /> Create an organization
            </button>
          </div>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {orgs.map((org) => {
            const rc = ORG_ROLE_CARDS[org.my_role];
            const RoleIcon = rc.icon;
            return (
              <Link
                key={org.id}
                to={`/org/${org.slug}`}
                className="page-section flex min-w-0 items-center gap-4 px-5 py-4 hover:border-brand-300 hover:shadow-md transition-all group"
              >
                <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-brand-50 text-brand-600 group-hover:bg-brand-100 transition-colors flex-shrink-0">
                  <Building2 size={18} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold text-slate-900 truncate">{org.name}</div>
                  <div className="mt-0.5 text-xs text-slate-500">
                    {(['video', 'ct'] as const)
                      .filter((k) => (org.workspace_kinds?.[k] ?? 0) > 0)
                      .map((k) => {
                        const n = org.workspace_kinds![k]!;
                        return `${n} ${KIND_WORDS[k]} workspace${n === 1 ? '' : 's'}`;
                      })
                      .join(' · ') || 'No workspaces yet'}
                  </div>
                  <div className="flex items-center gap-3 mt-1 min-w-0">
                    <span className="mono truncate">{org.slug}</span>
                    <span className="flex flex-shrink-0 items-center gap-1 text-[0.625rem] text-slate-400">
                      <Calendar size={9} />
                      {new Date(org.created_at).toLocaleDateString(undefined, {
                        month: 'short',
                        year: 'numeric',
                      })}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                  <span
                    className={`inline-flex items-center gap-1 text-[0.625rem] font-medium px-2 py-0.5 rounded-full border ${rc.classes}`}
                    title={rc.desc}
                  >
                    <RoleIcon size={10} />
                    {rc.label}
                  </span>
                  <ChevronRight
                    size={15}
                    className="text-slate-300 group-hover:text-brand-500 transition-colors"
                  />
                </div>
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
        }}
        title="New Organization"
        width="max-w-sm"
        onSubmit={() => canCreate && createOnce()}
        footer={
          <>
            <button
              className="btn-secondary"
              onClick={() => {
                setShowCreate(false);
                setName('');
                setSlug('');
              }}
            >
              Cancel
            </button>
            <button className="btn-primary" disabled={!canCreate} onClick={() => createOnce()}>
              {createMutation.isPending ? 'Creating…' : 'Create'}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-name`}>
              Organization name
            </label>
            <input
              id={`${formId}-name`}
              className="input"
              value={name}
              maxLength={MAX_LENGTH.organizationName}
              onChange={(e) => handleNameChange(e.target.value)}
              placeholder="e.g. Imaging Lab"
              autoFocus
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
              placeholder="imaging-lab"
              aria-invalid={slugIssue !== null}
              aria-describedby={`${formId}-slug-hint`}
            />
            <p
              id={`${formId}-slug-hint`}
              className={`text-[0.625rem] ${slugIssue ? 'text-red-500' : 'text-slate-400'}`}
            >
              {slugIssue ?? 'Used in URLs. Lowercase letters, numbers, and hyphens only.'}
            </p>
          </div>
        </div>
      </Modal>
    </div>
  );
}
