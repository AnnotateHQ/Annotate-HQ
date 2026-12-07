import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { adminTransferOwnership } from '@/api/admin';
import { useToastStore } from '@/stores/toastStore';
import { memberChoice } from '@/lib/roles';
import type { OrganizationDetail, OrganizationMember } from '@/types';
import { extractErrorMessage } from '@/lib/apiErrors';
import { useMutateOnce } from '@/hooks/useMutateOnce';

function memberName(m: OrganizationMember): string {
  return m.full_name ?? m.email ?? 'Unnamed';
}

/**
 * Lets the platform administrator give an organization a new owner, chosen among its members.
 *
 * If only the owner could transfer ownership, an organization whose owner has left could
 * never get a new one.
 */
export default function TransferOwnershipModal({
  org,
  onClose,
}: {
  org: OrganizationDetail;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const owner = org.members.find((m) => m.role === 'owner');
  const candidates = org.members.filter((m) => m.role !== 'owner');
  const [newOwnerId, setNewOwnerId] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const memberId = useId();
  const passwordId = useId();

  const mut = useMutation({
    mutationFn: () => adminTransferOwnership(org.slug, newOwnerId, password),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-organizations'] });
      // The admin may also be a member of the organization, with its pages in the cache.
      void qc.invalidateQueries({ queryKey: ['organization', org.slug] });
      void qc.invalidateQueries({ queryKey: ['organizations'] });
      const chosen = candidates.find((m) => m.user_id === newOwnerId);
      toast(
        'success',
        chosen ? `${memberName(chosen)} is now the owner of ${org.name}` : 'Ownership transferred',
      );
      onClose();
    },
    onError: (err: unknown) => setError(extractErrorMessage(err, 'Failed to transfer ownership')),
  });
  const transferOnce = useMutateOnce(mut);

  const ready = !!newOwnerId && !!password && !mut.isPending;
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setError('');
    transferOnce();
  };

  if (candidates.length === 0) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-slate-600">
          {org.name} has no other member to make owner. Add one first with Assign on the Users tab.
        </p>
        <div className="flex justify-end">
          <button onClick={onClose} className="btn-secondary">
            Close
          </button>
        </div>
      </div>
    );
  }

  return (
    <form className="space-y-4" onSubmit={submit}>
      <p className="text-sm text-slate-600">
        The member you choose becomes the owner of <strong>{org.name}</strong>.
        {owner
          ? ` The current owner, ${memberName(owner)}, becomes an admin.`
          : ' It has no owner now.'}
      </p>
      <div className="field-stack">
        <label className="field-label" htmlFor={memberId}>
          New owner
        </label>
        <select
          id={memberId}
          className="input"
          value={newOwnerId}
          onChange={(e) => {
            setNewOwnerId(e.target.value);
            setError('');
          }}
          autoFocus
        >
          <option value="">Select a member…</option>
          {candidates.map((m) => (
            <option key={m.id} value={m.user_id}>
              {memberChoice(m)}
            </option>
          ))}
        </select>
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={passwordId}>
          Your password
        </label>
        <input
          id={passwordId}
          type="password"
          className="input"
          autoComplete="current-password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            setError('');
          }}
        />
      </div>
      {error && (
        <p className="text-sm text-red-600" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={onClose} className="btn-ghost">
          Cancel
        </button>
        <button type="submit" disabled={!ready} className="btn-primary">
          {mut.isPending ? 'Transferring…' : 'Transfer ownership'}
        </button>
      </div>
    </form>
  );
}
