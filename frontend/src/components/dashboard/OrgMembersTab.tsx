import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Trash2, UserPlus } from 'lucide-react';
import { addMember, removeMember, updateMemberRole } from '@/api/organizations';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import Modal from '@/components/ui/Modal';
import { useMutateOnce } from '@/hooks/useMutateOnce';
import { errorCode, extractErrorMessage } from '@/lib/apiErrors';
import { ErrorCode } from '@/lib/errorCodes';
import {
  ORG_ROLE_RANK,
  grantsManagement,
  isAdminRole,
  isManagerRole,
  orgRoleBadge,
} from '@/lib/roles';
import { useToastStore } from '@/stores/toastStore';
import type { OrganizationDetail, OrganizationMember, OrgRole } from '@/types';
import { initials } from '@/lib/initials';

interface Props {
  org: OrganizationDetail;
  currentUserId: string | undefined;
  currentMember: OrganizationMember | undefined;
  /** Returns true when the server refused because the person's role has changed since the
   *  page loaded. It also tells the person and reloads the organization (see
   *  OrgSettingsPage). */
  roleChanged: (err: unknown) => boolean;
}

/** The Members tab of the organization settings: the members and their roles, and, for
 *  those allowed, adding, promoting and removing members. */
export default function OrgMembersTab({ org, currentUserId, currentMember, roleChanged }: Props) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const orgSlug = org.slug;
  const members = org.members;
  const formId = useId();
  const [showInvite, setShowInvite] = useState(false);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<OrgRole>('annotator');
  // The caller's own password, asked for when the new member's role can manage the
  // organization (manager or admin); see grantsManagement.
  const [invitePassword, setInvitePassword] = useState('');
  // A role change that promotes someone into management, waiting for the caller to enter
  // their password.
  const [promoting, setPromoting] = useState<{
    memberId: string;
    newRole: OrgRole;
    name: string;
  } | null>(null);
  const [error, setError] = useState('');
  const [removingId, setRemovingId] = useState<string | null>(null);

  const canManage = isManagerRole(currentMember?.role);
  // Only owners/admins may change roles, and only to a role below their own rank.
  const callerRank = ORG_ROLE_RANK[currentMember?.role ?? 'annotator'];
  const canManageRoles = isAdminRole(currentMember?.role);
  const assignableRoles = (['admin', 'manager', 'annotator'] as const).filter(
    (r) => ORG_ROLE_RANK[r] < callerRank,
  );
  const removingMember = members.find((m) => m.id === removingId);

  const inviteMut = useMutation({
    mutationFn: () =>
      addMember(orgSlug, {
        email,
        role,
        ...(grantsManagement(role) ? { password: invitePassword } : {}),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['organization', orgSlug] });
      setShowInvite(false);
      setEmail('');
      setRole('annotator');
      setInvitePassword('');
      setError('');
      toast('success', 'Member added');
    },
    onError: (err: unknown) => {
      setError(extractErrorMessage(err, 'Failed to add member'));
    },
  });
  const inviteOnce = useMutateOnce(inviteMut);

  const roleMut = useMutation({
    mutationFn: ({
      memberId,
      newRole,
      password,
    }: {
      memberId: string;
      newRole: OrgRole;
      password?: string;
    }) => updateMemberRole(orgSlug, memberId, newRole, password),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['organization', orgSlug] });
      setPromoting(null);
      toast('success', 'Role updated');
    },
    onError: (err, vars) => {
      if (roleChanged(err)) {
        setPromoting(null);
        return;
      }
      // The page decides whether a change is a promotion from its copy of the member list,
      // which may be out of date. Refresh the list, and if the server replies that the
      // change needs the password, ask for it.
      void queryClient.invalidateQueries({ queryKey: ['organization', orgSlug] });
      if (!vars.password && errorCode(err) === ErrorCode.PASSWORD_REQUIRED) {
        const m = members.find((x) => x.id === vars.memberId);
        setPromoting({
          memberId: vars.memberId,
          newRole: vars.newRole,
          name: m?.full_name || m?.email || 'this member',
        });
        return;
      }
      toast('error', extractErrorMessage(err, 'Failed to update role'), { cause: err });
    },
  });

  const removeMut = useMutation({
    mutationFn: (memberId: string) => removeMember(orgSlug, memberId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['organization', orgSlug] });
      setRemovingId(null);
      toast('success', 'Member removed');
    },
    onError: (err) => {
      if (roleChanged(err)) {
        setRemovingId(null);
        return;
      }
      toast('error', extractErrorMessage(err, 'Failed to remove member'), { cause: err });
    },
  });

  return (
    <>
      {/* Add member button */}
      {canManage && (
        <div className="flex justify-end">
          <button
            onClick={() => {
              setError('');
              setShowInvite(true);
            }}
            className="btn-primary gap-1.5"
          >
            <UserPlus size={13} /> Add member
          </button>
        </div>
      )}

      {/* Members list */}
      <div className="page-section overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left">
              <th className="px-5 py-2.5 font-semibold text-slate-900 text-xs uppercase tracking-wider">
                Member
              </th>
              <th className="px-5 py-2.5 font-semibold text-slate-900 text-xs uppercase tracking-wider">
                Role
              </th>
              {canManage && (
                <th className="px-5 py-2.5 font-semibold text-slate-900 text-xs uppercase tracking-wider text-right">
                  Actions
                </th>
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {members.map((m) => {
              const rc = orgRoleBadge(m.role);
              const Icon = rc.icon;
              const isCurrentUser = m.user_id === currentUserId;
              return (
                <tr key={m.id} className="hover:bg-slate-50/50 group">
                  {/* max-w-0 with w-full: the name takes the remaining width
                      and is truncated, so a long name cannot push the role
                      and the actions off the screen. It is never narrower
                      than 13rem: on a narrow screen the table scrolls. */}
                  <td className="px-5 py-3 max-w-0 w-full min-w-[13rem]">
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 rounded-full bg-slate-100 flex items-center justify-center flex-shrink-0">
                        <span className="text-[0.6875rem] font-bold text-slate-500">
                          {initials(m.full_name ?? m.email ?? '?')}
                        </span>
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className="font-medium text-slate-900 truncate"
                            title={m.full_name ?? undefined}
                          >
                            {m.full_name ?? 'Unnamed'}
                          </span>
                          {isCurrentUser && (
                            <span className="badge-brand text-[0.5625rem] py-0 shrink-0">You</span>
                          )}
                        </div>
                        {m.email && (
                          <div className="text-xs text-slate-400 truncate" title={m.email}>
                            {m.email}
                          </div>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="px-5 py-3 whitespace-nowrap">
                    {canManageRoles &&
                    !isCurrentUser &&
                    m.role !== 'owner' &&
                    ORG_ROLE_RANK[m.role] < callerRank ? (
                      <select
                        value={m.role}
                        disabled={roleMut.isPending}
                        onChange={(e) => {
                          // The options are the assignable roles.
                          const newRole = e.target.value as OrgRole;
                          // A promotion into management asks for the caller's
                          // password first. Any other change is sent at once.
                          if (grantsManagement(newRole, m.role)) {
                            setPromoting({
                              memberId: m.id,
                              newRole,
                              name: m.full_name || m.email || 'this member',
                            });
                          } else {
                            roleMut.mutate({ memberId: m.id, newRole });
                          }
                        }}
                        className="input py-1 text-xs w-32"
                        title="Change this member's role"
                        aria-label={`Role of ${m.full_name || m.email || 'this member'}`}
                      >
                        {assignableRoles.map((r) => (
                          <option key={r} value={r}>
                            {orgRoleBadge(r).label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className={`${rc.badge} gap-1`}>
                        <Icon size={11} /> {rc.label}
                      </span>
                    )}
                  </td>
                  {canManage && (
                    <td className="px-5 py-3 text-right whitespace-nowrap">
                      {/* Matches the server's rule: an owner or admin may
                          remove someone they outrank. */}
                      {canManageRoles && !isCurrentUser && ORG_ROLE_RANK[m.role] < callerRank && (
                        <button
                          onClick={() => setRemovingId(m.id)}
                          className="p-1.5 text-slate-300 hover:text-red-500 transition-colors opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                          title="Remove member"
                          aria-label="Remove member"
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* ── Add member Modal ── */}
      <Modal
        open={showInvite}
        onClose={() => {
          setShowInvite(false);
          setInvitePassword('');
          setError('');
        }}
        title="Add Member"
        width="max-w-sm"
        onSubmit={() =>
          !!email.trim() &&
          !inviteMut.isPending &&
          !(grantsManagement(role) && !invitePassword) &&
          inviteOnce()
        }
        footer={
          <>
            <button
              className="btn-secondary"
              onClick={() => {
                setShowInvite(false);
                setInvitePassword('');
                setError('');
              }}
            >
              Cancel
            </button>
            <button
              className="btn-primary"
              disabled={
                !email.trim() || inviteMut.isPending || (grantsManagement(role) && !invitePassword)
              }
              onClick={() => inviteOnce()}
            >
              {inviteMut.isPending ? 'Adding…' : 'Add member'}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          {error && (
            <div
              role="alert"
              className="rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600"
            >
              {error}
            </div>
          )}
          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-invite-email`}>
              Email address
            </label>
            <input
              id={`${formId}-invite-email`}
              type="email"
              autoComplete="off"
              className="input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="colleague@example.org"
              autoFocus
            />
          </div>
          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-invite-role`}>
              Role
            </label>
            <select
              id={`${formId}-invite-role`}
              className="input"
              value={role}
              onChange={(e) => setRole(e.target.value as OrgRole)}
            >
              {/* Only roles below the caller's own: the server refuses the rest. */}
              {assignableRoles.map((r) => (
                <option key={r} value={r}>
                  {orgRoleBadge(r).label}
                </option>
              ))}
            </select>
          </div>
          {grantsManagement(role) && (
            <div className="field-stack">
              <label className="field-label" htmlFor={`${formId}-invite-password`}>
                Your own password
              </label>
              <input
                id={`${formId}-invite-password`}
                type="password"
                className="input"
                autoComplete="current-password"
                value={invitePassword}
                onChange={(e) => setInvitePassword(e.target.value)}
              />
              <p className="text-xs text-slate-500">
                A manager or admin can run the organization&apos;s work.
              </p>
            </div>
          )}
        </div>
      </Modal>

      {/* ── Promotion Confirm ── */}
      <ConfirmDialog
        open={!!promoting}
        onClose={() => setPromoting(null)}
        onConfirm={(password) => {
          if (promoting) {
            roleMut.mutate({
              memberId: promoting.memberId,
              newRole: promoting.newRole,
              password,
            });
          }
        }}
        title="Change Role"
        message={`Make ${promoting?.name ?? 'this member'} ${
          promoting ? orgRoleBadge(promoting.newRole).label.toLowerCase() : ''
        }? A manager or admin can run the organization's work.`}
        confirmLabel="Change role"
        askPassword
        loading={roleMut.isPending}
      />

      {/* ── Remove Confirm ── */}
      <ConfirmDialog
        open={!!removingId}
        onClose={() => setRemovingId(null)}
        onConfirm={() => {
          if (removingId) removeMut.mutate(removingId);
        }}
        title="Remove Member"
        message={
          `Remove ${removingMember?.full_name || removingMember?.email || 'this member'} from ` +
          'the organization? They will lose access to all workspaces and datasets, and come off ' +
          'the samples they annotate or review here, except as an annotator of samples in ' +
          'review or approved: there their work still counts, until a sample is sent back. A ' +
          'sample whose other annotators have all finished may then become complete. Their ' +
          'annotations stay and will keep their username attached.'
        }
        confirmLabel="Remove"
        danger
        loading={removeMut.isPending}
      />
    </>
  );
}
