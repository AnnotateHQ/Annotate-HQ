import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { adminCreateUser } from '@/api/admin';
import { useToastStore } from '@/stores/toastStore';
import { MAX_LENGTH } from '@/lib/fieldChecks';
import { extractErrorMessage } from '@/lib/apiErrors';
import { useMutateOnce } from '@/hooks/useMutateOnce';

export default function CreateUserModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const [form, setForm] = useState({
    email: '',
    full_name: '',
    password: '',
    is_superuser: false,
    admin_password: '',
  });
  const [error, setError] = useState('');
  const id = useId();
  const mut = useMutation({
    mutationFn: () => adminCreateUser(form),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-users'] });
      toast('success', 'User created');
      onClose();
    },
    onError: (err: unknown) => setError(extractErrorMessage(err, 'Failed to create user')),
  });
  const createOnce = useMutateOnce(mut);

  const canCreate =
    !mut.isPending && !!form.email && !!form.full_name && !!form.password && !!form.admin_password;

  // A form, so Enter in any box creates the user, as in the other create dialogs.
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (canCreate) createOnce();
      }}
    >
      <div className="field-stack">
        <label className="field-label" htmlFor={`${id}-name`}>
          Full name
        </label>
        <input
          id={`${id}-name`}
          className="input"
          value={form.full_name}
          maxLength={MAX_LENGTH.personName}
          onChange={(e) => setForm((p) => ({ ...p, full_name: e.target.value }))}
          placeholder="Jane Doe"
        />
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${id}-email`}>
          Email
        </label>
        <input
          id={`${id}-email`}
          type="email"
          autoComplete="off"
          className="input"
          value={form.email}
          onChange={(e) => setForm((p) => ({ ...p, email: e.target.value }))}
          placeholder="jane@example.com"
        />
      </div>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${id}-password`}>
          Password
          <span className="ml-1 text-slate-400 font-normal">
            (min. 12 chars, must include uppercase, lowercase, digit)
          </span>
        </label>
        <input
          id={`${id}-password`}
          type="password"
          autoComplete="new-password"
          className="input font-mono"
          value={form.password}
          onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))}
        />
      </div>
      <label className="flex items-center gap-2.5 cursor-pointer select-none">
        <input
          type="checkbox"
          className="rounded border-slate-300 text-brand-600"
          checked={form.is_superuser}
          onChange={(e) => setForm((p) => ({ ...p, is_superuser: e.target.checked }))}
        />
        <span className="text-sm text-slate-700">Platform superuser</span>
        {form.is_superuser && (
          <span className="badge-amber text-[0.625rem] py-0.5">Admin access</span>
        )}
      </label>
      <div className="field-stack">
        <label className="field-label" htmlFor={`${id}-admin-password`}>
          Your own password
          <span className="ml-1 text-slate-400 font-normal">(a new account is a new way in)</span>
        </label>
        <input
          id={`${id}-admin-password`}
          type="password"
          className="input font-mono"
          autoComplete="current-password"
          value={form.admin_password}
          onChange={(e) => setForm((p) => ({ ...p, admin_password: e.target.value }))}
        />
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={onClose} className="btn-ghost">
          Cancel
        </button>
        <button type="submit" disabled={!canCreate} className="btn-primary">
          {mut.isPending ? 'Creating…' : 'Create user'}
        </button>
      </div>
    </form>
  );
}
