import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { adminDeleteOrganization } from '@/api/admin';
import { useToastStore } from '@/stores/toastStore';
import { typedNameMatches } from '@/lib/typedName';
import CapitalsHint from '@/components/ui/CapitalsHint';
import { forgetOrganization } from '@/lib/orgCache';
import type { OrganizationDetail } from '@/types';
import { extractErrorMessage } from '@/lib/apiErrors';
import { useMutateOnce } from '@/hooks/useMutateOnce';

export default function DeleteOrgModal({
  org,
  onClose,
}: {
  org: OrganizationDetail;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const [typedName, setTypedName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const nameId = useId();
  const passwordId = useId();
  const nameTyped = typedNameMatches(typedName, org.name);
  const mut = useMutation({
    mutationFn: () => adminDeleteOrganization(org.slug, password),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-organizations'] });
      // The admin may also be a member of the organization, with its pages in the cache.
      forgetOrganization(qc, org);
      toast('success', `${org.name} has been deleted`);
      onClose();
    },
    onError: (err: unknown) => setError(extractErrorMessage(err, 'Failed to delete organization')),
  });
  const deleteOnce = useMutateOnce(mut);

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-red-100 bg-red-50 px-4 py-3 text-sm text-red-700">
        This will permanently delete <strong>{org.name}</strong> and all its workspaces, datasets,
        and annotations. This cannot be undone.
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={nameId}>
          Type the name of the organization in capital letters to confirm
        </label>
        <input
          id={nameId}
          className="input"
          value={typedName}
          onChange={(e) => setTypedName(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          autoFocus
        />
        <CapitalsHint typed={typedName} name={org.name} />
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={passwordId}>
          Your password
        </label>
        <input
          id={passwordId}
          type="password"
          autoComplete="current-password"
          className="input font-mono"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            setError('');
          }}
        />
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <button onClick={onClose} className="btn-ghost">
          Cancel
        </button>
        <button
          onClick={() => deleteOnce()}
          disabled={mut.isPending || !password || !nameTyped}
          className="flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
        >
          <Trash2 size={13} />
          {mut.isPending ? 'Deleting…' : 'Delete organization'}
        </button>
      </div>
    </div>
  );
}
