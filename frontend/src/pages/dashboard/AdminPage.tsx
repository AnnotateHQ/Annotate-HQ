import { useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Users,
  UserPlus,
  Building2,
  ShieldAlert,
  ToggleLeft,
  ToggleRight,
  Hash,
  SlidersHorizontal,
  Trash2,
  Search,
} from 'lucide-react';
import {
  ADMIN_PAGE_SIZE,
  adminListUsers,
  adminListOrganizations,
  adminListFinetuneModels,
  type AdminFinetuneModel,
} from '@/api/admin';
import { deleteFinetuneModel } from '@/api/ai';
import { useToastStore } from '@/stores/toastStore';
import Modal from '@/components/ui/Modal';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import Tabs from '@/components/ui/Tabs';
import type { User as UserType, OrganizationDetail } from '@/types';
import CreateUserModal from '@/components/admin/CreateUserModal';
import EditUserModal from '@/components/admin/EditUserModal';
import ManageMembershipsModal from '@/components/admin/ManageMembershipsModal';
import DeleteOrgModal from '@/components/admin/DeleteOrgModal';
import TransferOwnershipModal from '@/components/admin/TransferOwnershipModal';
import OrgRow from '@/components/admin/OrgRow';
import { formatDate, formatEpochDate } from '@/lib/time';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { withoutLoneSurrogates } from '@/lib/fieldChecks';
import { extractErrorMessage, isUnreachableError, httpStatus } from '@/lib/apiErrors';
import { trainingExamples } from '@/lib/finetuneSize';
import { initials } from '@/lib/initials';

type Tab = 'users' | 'organizations' | 'models';

/**
 * State for a search box over a paged server list, and the page shown.
 *
 * A new search starts again at the first page. The page offset is stored with
 * the search it belongs to, so a changed search goes straight to page one
 * without first requesting the old page number for the new search.
 */
function useSearchedPages() {
  const [search, setSearch] = useState('');
  // The search exactly as it is sent (see api/admin.ts), so the "nothing
  // contains" message quotes the same text.
  const q = useDebouncedValue(withoutLoneSurrogates(search).trim());
  const [paging, setPaging] = useState({ q: '', offset: 0 });
  const offset = paging.q === q ? paging.offset : 0;
  return {
    search,
    setSearch,
    q,
    offset,
    setOffset: (next: number) => setPaging({ q, offset: next }),
  };
}

const SEARCH_MAX_LENGTH = 320;

function SearchBox({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
}) {
  return (
    <div className="relative w-full max-w-xs">
      <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
      <input
        type="search"
        className="input pl-8 py-1"
        aria-label={label}
        placeholder={`${label}…`}
        // The server takes searches up to 320 characters (SearchQuery).
        maxLength={SEARCH_MAX_LENGTH}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

/** An error shown in place of a list that could not be loaded, so that the
 *  failure is not mistaken for an empty list. */
function ListProblem({
  what,
  error,
  search,
  onRetry,
}: {
  what: string;
  error: unknown;
  /** The search the list was asked for, if any. */
  search?: string;
  onRetry: () => void;
}) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 px-5 py-4 text-sm text-red-600">
      <span className="min-w-0 flex-1">
        {isUnreachableError(error)
          ? `The server could not be reached, so the ${what} cannot be shown. Check your connection, then try again.`
          : search
            ? `This search could not be run: ${extractErrorMessage(error)}`
            : `The ${what} could not be loaded: ${extractErrorMessage(error)}`}
      </span>
      <button className="btn-secondary text-xs" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

/** A notice above the previous search's or page's rows while the next one
 *  loads. */
function ListPending() {
  return (
    <p role="status" className="px-5 pt-3 text-xs text-slate-500">
      Loading the results… The rows below are the previous ones.
    </p>
  );
}

/** Offset pager: "1-50 of 132" with Prev/Next, hidden when one page suffices. */
function Pager({
  offset,
  total,
  onChange,
}: {
  offset: number;
  total: number;
  onChange: (next: number) => void;
}) {
  if (total <= ADMIN_PAGE_SIZE) return null;
  const from = offset + 1;
  const to = Math.min(offset + ADMIN_PAGE_SIZE, total);
  return (
    <div className="flex items-center justify-end gap-3 border-t border-slate-100 px-5 py-2 text-xs text-slate-500">
      <span>
        {from}-{to} of {total}
      </span>
      <button
        className="btn-secondary px-2 py-1 disabled:opacity-40"
        disabled={offset === 0}
        onClick={() => onChange(Math.max(0, offset - ADMIN_PAGE_SIZE))}
      >
        Prev
      </button>
      <button
        className="btn-secondary px-2 py-1 disabled:opacity-40"
        disabled={to >= total}
        onClick={() => onChange(offset + ADMIN_PAGE_SIZE)}
      >
        Next
      </button>
    </div>
  );
}

export default function AdminPage() {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const [tab, setTab] = useState<Tab>('users');
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [editingUser, setEditingUser] = useState<UserType | null>(null);
  const [assigningUser, setAssigningUser] = useState<UserType | null>(null);
  const [deletingOrg, setDeletingOrg] = useState<OrganizationDetail | null>(null);
  const [transferringOrg, setTransferringOrg] = useState<OrganizationDetail | null>(null);
  const [deletingModel, setDeletingModel] = useState<AdminFinetuneModel | null>(null);

  const userList = useSearchedPages();
  const orgList = useSearchedPages();

  const {
    data: usersPage,
    isLoading: usersLoading,
    error: usersError,
    refetch: refetchUsers,
    isPlaceholderData: usersStale,
  } = useQuery({
    queryKey: ['admin-users', userList.q, userList.offset],
    queryFn: () => adminListUsers(userList.offset, userList.q),
    // The rows of the previous search stay on screen while the next one
    // loads, instead of a "Loading users…" message at every pause in the
    // typing. They are dimmed and labelled as the previous results
    // (ListPending), so they are not mistaken for the new ones.
    placeholderData: keepPreviousData,
  });
  const users = usersPage?.items ?? [];

  const {
    data: orgsPage,
    isLoading: orgsLoading,
    error: orgsError,
    refetch: refetchOrgs,
    isPlaceholderData: orgsStale,
  } = useQuery({
    queryKey: ['admin-organizations', orgList.q, orgList.offset],
    queryFn: () => adminListOrganizations(orgList.offset, orgList.q),
    placeholderData: keepPreviousData,
  });
  const orgs = orgsPage?.items ?? [];

  const {
    data: models = [],
    isLoading: modelsLoading,
    isError: modelsError,
    error: modelsErrorValue,
    isSuccess: modelsLoaded,
  } = useQuery({
    queryKey: ['admin-finetune-models'],
    queryFn: adminListFinetuneModels,
    enabled: tab === 'models',
    retry: 1,
  });

  const deleteModelMut = useMutation({
    mutationFn: ({ m, password }: { m: AdminFinetuneModel; password: string }) =>
      deleteFinetuneModel(m.model_id, m.workspace_id!, password),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-finetune-models'] });
      setDeletingModel(null);
      toast('success', 'Model deleted');
    },
    onError: (err: unknown) =>
      toast('error', extractErrorMessage(err, 'Failed to delete model'), { cause: err }),
  });

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h2 className="section-heading text-base">Platform Administration</h2>
        <span className="badge-amber flex items-center gap-1">
          <ShieldAlert size={11} /> Superuser
        </span>
      </div>

      <Tabs
        label="Admin Panel sections"
        value={tab}
        onChange={setTab}
        tabs={[
          // The totals the server counted (those matching the search, when
          // there is one), not the number of rows on the current page.
          { key: 'users', label: 'Users', icon: Users, count: usersPage?.total },
          {
            key: 'organizations',
            label: 'Organizations',
            icon: Building2,
            count: orgsPage?.total,
          },
          {
            key: 'models',
            label: 'Fine-tuned models',
            icon: SlidersHorizontal,
            // Shown only once the list is loaded (when the tab is opened):
            // a "0" before that would be wrong.
            count: modelsLoaded ? models.length : undefined,
          },
        ]}
      />

      {/* ═══ USERS TAB ═══ */}
      {tab === 'users' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SearchBox
              value={userList.search}
              onChange={userList.setSearch}
              label="Search by name or email"
            />
            <button onClick={() => setShowCreateUser(true)} className="btn-primary gap-1.5">
              <UserPlus size={13} /> Create user
            </button>
          </div>

          <div className="page-section overflow-x-auto">
            {usersLoading ? (
              <p className="text-sm text-slate-400 px-5 py-4">Loading users…</p>
            ) : usersError && !usersPage ? (
              <ListProblem
                what="user list"
                error={usersError}
                search={userList.q}
                onRetry={() => void refetchUsers()}
              />
            ) : users.length === 0 && userList.q && !usersStale ? (
              <p className="text-sm text-slate-400 px-5 py-4">
                No user&apos;s name or email contains &ldquo;{userList.q}&rdquo;.
              </p>
            ) : (
              <>
                {usersStale && <ListPending />}
                <table
                  className={`w-full text-sm ${usersStale ? 'opacity-50' : ''}`}
                  aria-busy={usersStale || undefined}
                >
                  <thead>
                    <tr className="border-b border-slate-200 text-left">
                      <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider">
                        User
                      </th>
                      <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider">
                        Status
                      </th>
                      <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider">
                        Created
                      </th>
                      <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider text-right">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {users.map((u) => (
                      <tr key={u.id} className="hover:bg-slate-50/50 group">
                        {/* max-w-0 with w-full: a long name is cut rather
                            than pushing Assign and Edit off the screen. It is
                            never narrower than 13rem: on a narrow screen the
                            table scrolls. */}
                        <td className="px-5 py-3 max-w-0 w-full min-w-[13rem]">
                          <div className="flex items-center gap-3">
                            <div className="w-8 h-8 rounded-full bg-slate-100 flex items-center justify-center flex-shrink-0">
                              <span className="text-[0.6875rem] font-bold text-slate-500">
                                {initials(u.full_name)}
                              </span>
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 font-medium text-slate-900">
                                <span className="truncate" title={u.full_name}>
                                  {u.full_name}
                                </span>
                                {u.is_superuser && (
                                  <span className="badge-amber text-[0.5625rem] py-0 gap-0.5 shrink-0">
                                    <ShieldAlert size={9} /> Super
                                  </span>
                                )}
                              </div>
                              <div className="text-xs text-slate-400 flex items-center gap-1">
                                <Hash size={9} className="shrink-0" />
                                <span className="font-mono shrink-0">{u.id.slice(0, 12)}…</span>
                                <span className="mx-1 text-slate-200">·</span>
                                <span className="truncate" title={u.email}>
                                  {u.email}
                                </span>
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-5 py-3 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            {u.is_active ? (
                              <>
                                <ToggleRight size={15} className="text-emerald-500" />
                                <span className="text-xs text-emerald-700 font-medium">Active</span>
                              </>
                            ) : (
                              <>
                                <ToggleLeft size={15} className="text-slate-400" />
                                <span className="text-xs text-slate-500">Inactive</span>
                              </>
                            )}
                          </div>
                        </td>
                        <td className="px-5 py-3 text-xs text-slate-400 whitespace-nowrap">
                          {formatDate(u.created_at)}
                        </td>
                        <td className="px-5 py-3 text-right whitespace-nowrap">
                          <div className="flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
                            <button
                              onClick={() => setAssigningUser(u)}
                              className="text-xs btn-ghost py-1 px-2 gap-1"
                              title="Assign to organization"
                            >
                              <Building2 size={11} /> Assign
                            </button>
                            <button
                              onClick={() => setEditingUser(u)}
                              className="text-xs btn-ghost py-1 px-2"
                            >
                              Edit
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
            <Pager
              offset={userList.offset}
              total={usersPage?.total ?? 0}
              onChange={userList.setOffset}
            />
          </div>
        </>
      )}

      {/* ═══ ORGANIZATIONS TAB ═══ */}
      {tab === 'organizations' && (
        <>
          <SearchBox
            value={orgList.search}
            onChange={orgList.setSearch}
            label="Search by name or slug"
          />
          {/* In a window too narrow even for the row's compact layout (see
              OrgRow), the table scrolls sideways rather than cutting off the
              actions. */}
          <div className="page-section overflow-x-auto">
            {orgsLoading ? (
              <p className="text-sm text-slate-400 px-5 py-4">Loading organizations…</p>
            ) : orgsError && !orgsPage ? (
              <ListProblem
                what="organization list"
                error={orgsError}
                search={orgList.q}
                onRetry={() => void refetchOrgs()}
              />
            ) : orgs.length === 0 && orgList.q && !orgsStale ? (
              <p className="text-sm text-slate-400 px-5 py-4">
                No organization&apos;s name or slug contains &ldquo;{orgList.q}&rdquo;.
              </p>
            ) : (
              <>
                {orgsStale && <ListPending />}
                <table
                  className={`w-full text-sm ${orgsStale ? 'opacity-50' : ''}`}
                  aria-busy={orgsStale || undefined}
                >
                  <thead>
                    <tr className="border-b border-slate-200 text-left">
                      <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider">
                        Organization
                      </th>
                      <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider">
                        Members
                      </th>
                      <th className="hidden lg:table-cell px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider">
                        Created
                      </th>
                      <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider text-right">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {orgs.map((org) => (
                      <OrgRow
                        key={org.id}
                        org={org}
                        onDelete={setDeletingOrg}
                        onTransfer={setTransferringOrg}
                      />
                    ))}
                  </tbody>
                </table>
              </>
            )}
            <Pager
              offset={orgList.offset}
              total={orgsPage?.total ?? 0}
              onChange={orgList.setOffset}
            />
          </div>
        </>
      )}

      {/* ═══ FINE-TUNED MODELS TAB ═══ */}
      {tab === 'models' && (
        // Scrolls sideways when the Actions column does not fit, as the Organizations table does.
        <div className="page-section overflow-x-auto">
          {modelsLoading ? (
            <p className="text-sm text-slate-400 px-5 py-4">Loading models…</p>
          ) : modelsError ? (
            <p className="text-sm text-amber-600 px-5 py-4">
              {/* Only an unreachable server or a 503 means the AI service is
                  down. Other errors, such as a 403, show their own message. */}
              {isUnreachableError(modelsErrorValue) || httpStatus(modelsErrorValue) === 503
                ? 'Could not reach the AI service, so the model list is unavailable.'
                : `The model list could not be loaded: ${extractErrorMessage(modelsErrorValue)}`}
            </p>
          ) : models.length === 0 ? (
            <p className="text-sm text-slate-400 px-5 py-4">
              No fine-tuned models on the platform yet.
            </p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left">
                  <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider">
                    Model
                  </th>
                  <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider">
                    Where
                  </th>
                  <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider">
                    Trained by
                  </th>
                  <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider">
                    Date
                  </th>
                  <th className="px-5 py-2.5 text-xs font-semibold text-slate-900 uppercase tracking-wider text-right">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {models.map((m) => (
                  <tr key={m.model_id} className="hover:bg-slate-50/50 group">
                    <td className="px-5 py-3">
                      <div className="font-medium text-slate-900">{m.name}</div>
                      <div className="text-xs text-slate-400">
                        {m.label_name ?? '–'} ·{' '}
                        {m.uploaded
                          ? 'uploaded'
                          : `IoU ${m.best_iou?.toFixed(3) ?? '–'} · ${trainingExamples(m)}`}
                        {(m.samples?.length ?? 0) > 0 && (
                          <span title={m.samples!.join('\n')}>
                            {' '}
                            · {m.samples!.length} sample{m.samples!.length !== 1 ? 's' : ''}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-600">
                      {m.organization_name ?? 'Unknown org'}
                      <span className="text-slate-300"> / </span>
                      {m.workspace_name ?? 'unknown workspace'}
                    </td>
                    <td className="px-5 py-3 text-xs text-slate-600">{m.created_by ?? '–'}</td>
                    <td className="px-5 py-3 text-xs text-slate-400">
                      {m.created_at ? formatEpochDate(m.created_at) : '–'}
                    </td>
                    <td className="px-5 py-3 text-right">
                      <button
                        onClick={() => setDeletingModel(m)}
                        disabled={!m.workspace_id}
                        className="p-1.5 text-slate-300 hover:text-red-500 transition-colors opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                        title="Delete model"
                        aria-label="Delete model"
                      >
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <ConfirmDialog
        open={!!deletingModel}
        onClose={() => setDeletingModel(null)}
        onConfirm={(password) => {
          if (deletingModel) deleteModelMut.mutate({ m: deletingModel, password });
        }}
        title="Delete fine-tuned model"
        message={`Delete "${deletingModel?.name}" from ${deletingModel?.organization_name ?? 'its org'} / ${deletingModel?.workspace_name ?? 'workspace'}? The trained checkpoint is removed permanently.`}
        confirmLabel="Delete"
        danger
        askPassword
        loading={deleteModelMut.isPending}
      />

      {/* ── Modals ── */}
      <Modal
        open={showCreateUser}
        onClose={() => setShowCreateUser(false)}
        title="Create user"
        width="max-w-md"
      >
        <CreateUserModal onClose={() => setShowCreateUser(false)} />
      </Modal>

      <Modal
        open={!!editingUser}
        onClose={() => setEditingUser(null)}
        title={`Edit user: ${editingUser?.full_name}`}
        width="max-w-md"
      >
        {editingUser && <EditUserModal user={editingUser} onClose={() => setEditingUser(null)} />}
      </Modal>

      <Modal
        open={!!assigningUser}
        onClose={() => setAssigningUser(null)}
        title={`Manage memberships: ${assigningUser?.full_name}`}
        width="max-w-md"
      >
        {assigningUser && (
          <ManageMembershipsModal user={assigningUser} onClose={() => setAssigningUser(null)} />
        )}
      </Modal>

      <Modal
        open={!!deletingOrg}
        onClose={() => setDeletingOrg(null)}
        title={`Delete organization: ${deletingOrg?.name}`}
        width="max-w-sm"
      >
        {deletingOrg && <DeleteOrgModal org={deletingOrg} onClose={() => setDeletingOrg(null)} />}
      </Modal>

      <Modal
        open={!!transferringOrg}
        onClose={() => setTransferringOrg(null)}
        title={`Transfer ownership: ${transferringOrg?.name}`}
        width="max-w-sm"
      >
        {transferringOrg && (
          <TransferOwnershipModal org={transferringOrg} onClose={() => setTransferringOrg(null)} />
        )}
      </Modal>
    </div>
  );
}
