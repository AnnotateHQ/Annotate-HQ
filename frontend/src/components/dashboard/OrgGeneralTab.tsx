import { useId, useState } from 'react';
import { useNavigate } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Calendar, Hash } from 'lucide-react';
import { deleteOrganization, transferOwnership, updateOrganization } from '@/api/organizations';
import Modal from '@/components/ui/Modal';
import CapitalsHint from '@/components/ui/CapitalsHint';
import { useMutateOnce } from '@/hooks/useMutateOnce';
import { extractErrorMessage } from '@/lib/apiErrors';
import { isBlankName } from '@/lib/names';
import { forgetOrganization } from '@/lib/orgCache';
import { isAdminRole, memberChoice } from '@/lib/roles';
import { formatDateLong } from '@/lib/time';
import { BLANK_NAME_PHRASE, typedNameMatches } from '@/lib/typedName';
import { useToastStore } from '@/stores/toastStore';
import type { OrganizationDetail, OrganizationMember } from '@/types';

interface Props {
  org: OrganizationDetail;
  currentUserId: string | undefined;
  currentMember: OrganizationMember | undefined;
  /** Returns true when the server refused because the person's role has changed since the
   *  page loaded. It also tells the person and reloads the organization (see
   *  OrgSettingsPage). */
  roleChanged: (err: unknown) => boolean;
}

/** The General tab of the organization settings: name and description, and the owner's
 *  transfer and delete actions. */
export default function OrgGeneralTab({ org, currentUserId, currentMember, roleChanged }: Props) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const navigate = useNavigate();
  const orgSlug = org.slug;
  const members = org.members;
  const formId = useId();
  const [showDeleteOrg, setShowDeleteOrg] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deletePassword, setDeletePassword] = useState('');
  const [editingInfo, setEditingInfo] = useState(false);
  const [infoName, setInfoName] = useState('');
  const [infoDescription, setInfoDescription] = useState('');
  // The name and description as they were when Edit was pressed, so that only the fields
  // the person changes are sent.
  const [infoBefore, setInfoBefore] = useState({ name: '', description: '' });
  const [showTransfer, setShowTransfer] = useState(false);
  const [transferTargetId, setTransferTargetId] = useState('');
  const [transferPassword, setTransferPassword] = useState('');
  const [transferError, setTransferError] = useState('');

  const orgNameTyped = typedNameMatches(deleteConfirm, org.name);
  const canManageRoles = isAdminRole(currentMember?.role);

  const deleteOrgMut = useMutation({
    mutationFn: () => deleteOrganization(orgSlug, deletePassword),
    onSuccess: () => {
      // Removes the organization's cached pages (see forgetOrganization) and replaces the
      // history entry, so Back does not return to the deleted organization.
      forgetOrganization(queryClient, org);
      toast('success', 'Organization deleted');
      void navigate('/', { replace: true });
    },
    onError: (err: unknown) => {
      if (roleChanged(err)) {
        setShowDeleteOrg(false);
        setDeleteConfirm('');
        setDeletePassword('');
        return;
      }
      toast('error', extractErrorMessage(err, 'Failed to delete organization'), { cause: err });
    },
  });
  const deleteOrgOnce = useMutateOnce(deleteOrgMut);

  // Only the fields this person changed are sent, so a colleague's change made since the
  // form opened is not overwritten. A description the person has emptied is sent as an empty
  // string, which clears it.
  const infoChanges: { name?: string; description?: string } = {};
  if (infoName.trim() !== infoBefore.name.trim()) infoChanges.name = infoName.trim();
  if (infoDescription.trim() !== infoBefore.description.trim())
    infoChanges.description = infoDescription.trim();
  const updateOrgMut = useMutation({
    mutationFn: (changes: { name?: string; description?: string }) =>
      updateOrganization(orgSlug, changes),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['organization', orgSlug] });
      void queryClient.invalidateQueries({ queryKey: ['organizations'] });
      setEditingInfo(false);
      toast('success', 'Organization updated');
    },
    onError: (err: unknown) =>
      toast('error', extractErrorMessage(err, 'Failed to update organization'), { cause: err }),
  });

  const transferMut = useMutation({
    mutationFn: () =>
      transferOwnership(orgSlug, {
        new_owner_member_id: transferTargetId,
        password: transferPassword,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['organization', orgSlug] });
      void queryClient.invalidateQueries({ queryKey: ['organizations'] });
      setShowTransfer(false);
      setTransferPassword('');
      setTransferError('');
      toast('success', 'Ownership transferred. You are now an admin.');
    },
    onError: (err: unknown) => {
      if (roleChanged(err)) {
        setShowTransfer(false);
        setTransferPassword('');
        setTransferError('');
        return;
      }
      setTransferError(extractErrorMessage(err, 'Failed to transfer ownership'));
    },
  });
  const transferOnce = useMutateOnce(transferMut);

  return (
    <>
      {/* Organization info */}
      <div className="page-section">
        <div className="page-section-header band">
          <h3 className="section-heading">Organization Information</h3>
          {canManageRoles &&
            (editingInfo ? (
              <div className="flex items-center gap-2">
                <button
                  className="btn-secondary text-xs"
                  onClick={() => setEditingInfo(false)}
                  disabled={updateOrgMut.isPending}
                >
                  Cancel
                </button>
                <button
                  className="btn-primary text-xs"
                  disabled={isBlankName(infoName) || updateOrgMut.isPending}
                  onClick={() => {
                    if (Object.keys(infoChanges).length === 0) setEditingInfo(false);
                    else updateOrgMut.mutate(infoChanges);
                  }}
                >
                  {updateOrgMut.isPending ? 'Saving…' : 'Save'}
                </button>
              </div>
            ) : (
              <button
                className="btn-secondary text-xs"
                onClick={() => {
                  const before = { name: org.name, description: org.description ?? '' };
                  setInfoBefore(before);
                  setInfoName(before.name);
                  setInfoDescription(before.description);
                  setEditingInfo(true);
                }}
              >
                Edit
              </button>
            ))}
        </div>
        <div className="page-section-body space-y-4">
          <div className="grid sm:grid-cols-2 gap-4">
            <div className="field-stack">
              <label className="field-label" htmlFor={`${formId}-info-name`}>
                Name
              </label>
              {editingInfo ? (
                <input
                  id={`${formId}-info-name`}
                  className="input"
                  value={infoName}
                  onChange={(e) => setInfoName(e.target.value)}
                  maxLength={200}
                  autoFocus
                />
              ) : (
                <div className="text-sm font-medium text-slate-900 [overflow-wrap:anywhere]">
                  {org.name}
                </div>
              )}
            </div>
            <div className="field-stack">
              <span className="field-label">Slug</span>
              <div className="mono">{org.slug}</div>
            </div>
            <div className="field-stack">
              <span className="field-label flex items-center gap-1">
                <Hash size={10} /> ID
              </span>
              <div className="mono">{org.id.slice(0, 12)}…</div>
            </div>
            <div className="field-stack">
              <span className="field-label flex items-center gap-1">
                <Calendar size={10} /> Created
              </span>
              <div className="text-sm text-slate-600">
                {org.created_at ? formatDateLong(org.created_at) : '–'}
              </div>
            </div>
          </div>
          {editingInfo ? (
            <div className="field-stack">
              <label className="field-label" htmlFor={`${formId}-info-description`}>
                Description
              </label>
              <input
                id={`${formId}-info-description`}
                className="input"
                value={infoDescription}
                onChange={(e) => setInfoDescription(e.target.value)}
                placeholder="Optional description"
              />
            </div>
          ) : (
            org.description && (
              <div className="field-stack">
                <span className="field-label">Description</span>
                <div className="text-sm text-slate-600 [overflow-wrap:anywhere]">
                  {org.description}
                </div>
              </div>
            )
          )}
        </div>
      </div>

      {/* Danger zone */}
      {currentMember?.role === 'owner' && (
        <div className="page-section border-red-200">
          <div className="page-section-header band">
            <h3 className="section-heading text-red-700 flex items-center gap-2">
              <AlertTriangle size={14} /> Danger Zone
            </h3>
          </div>
          {/* The buttons keep their one-line labels; the descriptions wrap beside them. */}
          <div className="page-section-body space-y-3">
            <div className="flex items-center justify-between gap-4">
              <div>
                <p className="text-sm font-medium text-slate-900">Transfer ownership</p>
                <p className="text-xs text-slate-400">
                  Hand this organization to another member. They become the owner; you become an
                  admin.
                </p>
              </div>
              <button
                className="btn-secondary text-xs shrink-0 whitespace-nowrap"
                disabled={members.length < 2}
                title={members.length < 2 ? 'Add a member first' : undefined}
                onClick={() => {
                  setTransferTargetId('');
                  setTransferPassword('');
                  setTransferError('');
                  setShowTransfer(true);
                }}
              >
                Transfer ownership
              </button>
            </div>
            <div className="flex items-center justify-between gap-4 border-t border-slate-100 pt-3">
              <div>
                <p className="text-sm font-medium text-slate-900">Delete this organization</p>
                <p className="text-xs text-slate-400">
                  Once deleted, all workspaces, datasets, and samples will be permanently removed.
                </p>
              </div>
              <button
                className="btn-danger text-xs shrink-0 whitespace-nowrap"
                onClick={() => {
                  setDeleteConfirm('');
                  setDeletePassword('');
                  setShowDeleteOrg(true);
                }}
              >
                Delete organization
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Transfer ownership: pick the successor, confirm with the password */}
      <Modal
        open={showTransfer}
        onClose={() => setShowTransfer(false)}
        title="Transfer ownership"
        width="max-w-sm"
        footer={
          <>
            <button className="btn-secondary" onClick={() => setShowTransfer(false)}>
              Cancel
            </button>
            <button
              className="btn-danger"
              disabled={!transferTargetId || !transferPassword || transferMut.isPending}
              onClick={() => transferOnce()}
            >
              {transferMut.isPending ? 'Transferring…' : 'Transfer ownership'}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-slate-600">
            The chosen member becomes the owner of <strong>{org.name}</strong> and you become an
            admin. Only the new owner can transfer it back.
          </p>
          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-new-owner`}>
              New owner
            </label>
            <select
              id={`${formId}-new-owner`}
              className="input"
              value={transferTargetId}
              onChange={(e) => setTransferTargetId(e.target.value)}
            >
              <option value="">Select a member…</option>
              {members
                .filter((m) => m.user_id !== currentUserId)
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {memberChoice(m)}
                  </option>
                ))}
            </select>
          </div>
          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-transfer-password`}>
              Your password
            </label>
            <input
              id={`${formId}-transfer-password`}
              type="password"
              autoComplete="current-password"
              className="input"
              value={transferPassword}
              onChange={(e) => setTransferPassword(e.target.value)}
              placeholder="Confirm with your password"
            />
          </div>
          {transferError && <p className="text-xs text-red-600">{transferError}</p>}
        </div>
      </Modal>

      {/* Delete the organization: its name typed out, and the password */}
      <Modal
        open={showDeleteOrg}
        onClose={() => setShowDeleteOrg(false)}
        title="Delete organization"
        width="max-w-sm"
        footer={
          <>
            <button className="btn-secondary" onClick={() => setShowDeleteOrg(false)}>
              Cancel
            </button>
            <button
              className="btn-danger"
              disabled={!orgNameTyped || !deletePassword || deleteOrgMut.isPending}
              onClick={() => deleteOrgOnce()}
            >
              {deleteOrgMut.isPending ? 'Deleting…' : 'Delete forever'}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-slate-600">
            This permanently deletes <strong>{org.name}</strong> and all its workspaces, datasets,
            samples, and annotations. This cannot be undone.
          </p>
          <div className="field-stack">
            <label className="field-label" htmlFor={`${formId}-delete-confirm`}>
              {isBlankName(org.name)
                ? `This organization's name has no visible characters. Type ${BLANK_NAME_PHRASE} to confirm`
                : 'Type the name of the organization in capital letters to confirm'}
            </label>
            <input
              id={`${formId}-delete-confirm`}
              className="input"
              value={deleteConfirm}
              onChange={(e) => setDeleteConfirm(e.target.value)}
              autoComplete="off"
              autoFocus
            />
            <CapitalsHint typed={deleteConfirm} name={org.name} />
          </div>
          <div className="field-stack">
            <label className="field-label" htmlFor="delete-org-password">
              Your password
            </label>
            <input
              id="delete-org-password"
              type="password"
              className="input"
              value={deletePassword}
              onChange={(e) => setDeletePassword(e.target.value)}
              autoComplete="current-password"
            />
          </div>
        </div>
      </Modal>
    </>
  );
}
