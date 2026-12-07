import { useId, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Search, Trash2 } from 'lucide-react';
import {
  ADMIN_PAGE_SIZE,
  adminAddMember,
  adminListOrganizations,
  adminRemoveMember,
  adminUpdateMemberRole,
  adminUserMemberships,
} from '@/api/admin';
import { useToastStore } from '@/stores/toastStore';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { withoutLoneSurrogates } from '@/lib/fieldChecks';
import type { User as UserType, OrgRole } from '@/types';
import { extractErrorMessage } from '@/lib/apiErrors';

export default function ManageMembershipsModal({
  user,
  onClose,
}: {
  user: UserType;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const [pending, setPending] = useState<string | null>(null);
  // The acting admin's own password. The server requires it to add someone to an
  // organization or to change their role there, but not to remove them.
  const [adminPassword, setAdminPassword] = useState('');
  const passwordId = useId();
  const needPassword = () => {
    if (adminPassword) return false;
    toast('error', 'Enter your own password first, at the top of this window.');
    return true;
  };

  // The person's current memberships across every organization on the platform. The query
  // key starts with 'admin-organizations', so every change below that invalidates that key
  // also refreshes this list.
  const {
    data: memberships = [],
    isLoading: membershipsLoading,
    error: membershipsError,
  } = useQuery({
    queryKey: ['admin-organizations', 'memberships', user.id],
    queryFn: () => adminUserMemberships(user.id),
  });

  // Organizations to add the person to, searched on the server across all organizations
  // (not only the page shown in the Organizations tab).
  const [orgSearch, setOrgSearch] = useState('');
  // The search text as the request sends it. Lone UTF-16 surrogate halves cannot be encoded
  // in a URL, so they are removed here as in api/admin.ts.
  const q = useDebouncedValue(withoutLoneSurrogates(orgSearch).trim());
  const { data: found, error: findError } = useQuery({
    queryKey: ['admin-organizations', 'assign-search', q],
    queryFn: () => adminListOrganizations(0, q),
    placeholderData: keepPreviousData,
  });
  const memberOf = new Set(memberships.map((m) => m.org.id));
  const availableOrgs = (found?.items ?? []).filter((o) => !memberOf.has(o.id));
  const moreThanShown = (found?.total ?? 0) > ADMIN_PAGE_SIZE;

  // ── Add to new org ──
  const [addingOrg, setAddingOrg] = useState<string>('');
  const [addRole, setAddRole] = useState<OrgRole>('annotator');

  const handleAdd = async () => {
    if (!addingOrg || needPassword()) return;
    setPending('add');
    try {
      await adminAddMember(addingOrg, {
        user_id: user.id,
        role: addRole,
        admin_password: adminPassword,
      });
      void qc.invalidateQueries({ queryKey: ['admin-organizations'] });
      toast('success', `Added to organization`);
      setAddingOrg('');
      setAddRole('annotator');
    } catch (err: unknown) {
      toast('error', extractErrorMessage(err, 'Failed to add'), { cause: err });
    }
    setPending(null);
  };

  // ── Change role ──
  const handleRoleChange = async (orgSlug: string, memberId: string, newRole: OrgRole) => {
    if (needPassword()) return;
    setPending(memberId + '-role');
    try {
      await adminUpdateMemberRole(orgSlug, memberId, newRole, adminPassword);
      void qc.invalidateQueries({ queryKey: ['admin-organizations'] });
      toast('success', 'Role updated');
    } catch (err: unknown) {
      toast('error', extractErrorMessage(err, 'Failed to update role'), { cause: err });
    }
    setPending(null);
  };

  // ── Remove from org ──
  // Removing a membership also removes the person's assignments, so the dialog asks for
  // confirmation first, as Org Settings does. The server asks no password for this, so
  // neither does the dialog.
  const [removing, setRemoving] = useState<{
    orgSlug: string;
    memberId: string;
    orgName: string;
  } | null>(null);
  const handleRemove = async (orgSlug: string, memberId: string, orgName: string) => {
    setRemoving(null);
    setPending(memberId + '-remove');
    try {
      await adminRemoveMember(orgSlug, memberId);
      void qc.invalidateQueries({ queryKey: ['admin-organizations'] });
      toast('success', `Removed from ${orgName}`);
    } catch (err: unknown) {
      toast('error', extractErrorMessage(err, 'Failed to remove'), { cause: err });
    }
    setPending(null);
  };

  return (
    <div className="space-y-5">
      <div className="field-stack">
        <label className="field-label" htmlFor={passwordId}>
          Your own password
          <span className="ml-1 text-slate-400 font-normal">
            (needed to add this person to an organization or change their role)
          </span>
        </label>
        <input
          id={passwordId}
          type="password"
          className="input font-mono"
          autoComplete="current-password"
          value={adminPassword}
          onChange={(e) => setAdminPassword(e.target.value)}
        />
      </div>

      {/* ── Current memberships ── */}
      <div>
        <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">
          Current memberships
        </h4>
        {membershipsLoading ? (
          <p className="text-sm text-slate-400">Loading…</p>
        ) : membershipsError ? (
          <p className="text-sm text-red-600" role="alert">
            {extractErrorMessage(membershipsError, 'The memberships could not be loaded.')}
          </p>
        ) : memberships.length === 0 ? (
          <p className="text-sm text-slate-400 italic">Not a member of any organization.</p>
        ) : (
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
            {memberships.map(({ org, member }) => {
              const isOwner = member.role === 'owner';
              const removeLabel = isOwner ? 'Cannot remove owner' : `Remove from ${org.name}`;
              return (
                <div key={member.id} className="px-3 py-2.5 flex items-center gap-3 bg-white">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium text-slate-900 truncate">{org.name}</div>
                    <div className="text-xs text-slate-400 font-mono">{org.slug}</div>
                  </div>
                  <select
                    aria-label={`Role in ${org.name}`}
                    className="text-xs border border-slate-200 rounded px-1.5 py-1 bg-white text-slate-700 disabled:opacity-50"
                    value={member.role}
                    disabled={isOwner || pending === member.id + '-role'}
                    onChange={(e) =>
                      void handleRoleChange(org.slug, member.id, e.target.value as OrgRole)
                    }
                  >
                    {isOwner && <option value="owner">Owner</option>}
                    <option value="admin">Admin</option>
                    <option value="manager">Manager</option>
                    <option value="annotator">Annotator</option>
                  </select>
                  <button
                    onClick={() =>
                      setRemoving({ orgSlug: org.slug, memberId: member.id, orgName: org.name })
                    }
                    disabled={isOwner || pending === member.id + '-remove'}
                    className="text-red-400 hover:text-red-600 disabled:opacity-30 disabled:cursor-not-allowed p-1 transition-colors"
                    title={removeLabel}
                    aria-label={removeLabel}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ── Add to organization ── */}
      <div>
        <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">
          Add to organization
        </h4>
        <div className="relative mb-2">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            className="input pl-8 py-1"
            aria-label="Find an organization by name or slug"
            placeholder="Find an organization by name or slug…"
            // The server takes searches up to 320 characters.
            maxLength={320}
            value={orgSearch}
            onChange={(e) => {
              setOrgSearch(e.target.value);
              setAddingOrg('');
            }}
          />
        </div>
        <div className="flex items-center gap-2">
          <select
            aria-label="Organization"
            className="flex-1 min-w-0 text-sm border border-slate-200 rounded-md px-2.5 py-1.5 bg-white text-slate-700"
            value={addingOrg}
            onChange={(e) => setAddingOrg(e.target.value)}
          >
            <option value="">
              {findError
                ? 'The search could not be run'
                : availableOrgs.length > 0
                  ? 'Select organization…'
                  : q
                    ? 'No organization to add matches this search'
                    : 'No organization to add'}
            </option>
            {availableOrgs.map((o) => (
              <option key={o.id} value={o.slug}>
                {o.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Role"
            className="text-xs border border-slate-200 rounded px-1.5 py-1.5 bg-white text-slate-700"
            value={addRole}
            onChange={(e) => setAddRole(e.target.value as OrgRole)}
          >
            <option value="annotator">Annotator</option>
            <option value="manager">Manager</option>
            <option value="admin">Admin</option>
          </select>
          <button
            onClick={() => void handleAdd()}
            disabled={!addingOrg || pending === 'add'}
            className="btn-primary py-1.5 px-3 text-sm"
          >
            {pending === 'add' ? 'Adding…' : 'Add'}
          </button>
        </div>
        {/* A failed search shows an error, not "No organization to add matches". */}
        {findError && (
          <p className="mt-1 text-xs text-red-600" role="alert">
            This search could not be run: {extractErrorMessage(findError)}
          </p>
        )}
        {moreThanShown && (
          <p className="mt-1 text-[0.625rem] text-slate-400">
            Only the first {ADMIN_PAGE_SIZE} matches are listed: type more of the name to find
            others.
          </p>
        )}
      </div>

      <div className="flex justify-end pt-1">
        <button onClick={onClose} className="btn-ghost">
          Done
        </button>
      </div>

      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          if (removing) void handleRemove(removing.orgSlug, removing.memberId, removing.orgName);
        }}
        title="Remove from organization"
        message={
          removing
            ? `Remove ${user.full_name} from ${removing.orgName}? They lose access to its ` +
              'workspaces and datasets, and come off the samples they annotate or review ' +
              'there, except as an annotator of samples in review or approved: there their ' +
              'work still counts, until a sample is sent back. A sample whose other ' +
              'annotators have all finished may then become complete. Their annotations stay.'
            : ''
        }
        confirmLabel="Remove"
        danger
      />
    </div>
  );
}
