import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { adminUpdateUser, adminDeleteUser } from '@/api/admin';
import { useToastStore } from '@/stores/toastStore';
import { useAuthStore } from '@/stores/authStore';
import type { User as UserType } from '@/types';
import { MAX_LENGTH } from '@/lib/fieldChecks';
import { extractErrorMessage } from '@/lib/apiErrors';
import { useMutateOnce } from '@/hooks/useMutateOnce';

export default function EditUserModal({ user, onClose }: { user: UserType; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToastStore((s) => s.add);
  // Admins change their own email and password on the Account page, which asks for the
  // current password. The server refuses those changes from this dialog.
  const isSelf = useAuthStore((s) => s.user?.id) === user.id;
  const [form, setForm] = useState({
    full_name: user.full_name,
    email: user.email,
    is_active: user.is_active,
    is_superuser: user.is_superuser,
    new_password: '',
    admin_password: '',
  });
  // The server requires the acting admin's own password for changes that decide who can use
  // this account: a new password or email, deactivating or reactivating, and granting or
  // removing superuser. Renaming needs no password.
  const needsConfirmation =
    form.is_superuser !== user.is_superuser ||
    form.is_active !== user.is_active ||
    (!isSelf &&
      (form.new_password !== '' || form.email.trim().toLowerCase() !== user.email.toLowerCase()));
  const [error, setError] = useState('');
  const [showDeleteZone, setShowDeleteZone] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const id = useId();

  const updateMut = useMutation({
    mutationFn: () => {
      // Send only the fields this dialog changed. The list's copy of the user may be out of
      // date: if another admin has just changed the account's activation, sending the old
      // value with a rename would look like an activation change to the server, which would
      // then refuse the rename for lack of a password.
      const payload: Record<string, unknown> = {};
      if (form.full_name !== user.full_name) payload.full_name = form.full_name;
      if (form.email.trim().toLowerCase() !== user.email.toLowerCase()) payload.email = form.email;
      if (form.is_active !== user.is_active) payload.is_active = form.is_active;
      if (form.is_superuser !== user.is_superuser) payload.is_superuser = form.is_superuser;
      if (form.new_password && !isSelf) payload.new_password = form.new_password;
      if (needsConfirmation) payload.admin_password = form.admin_password;
      return adminUpdateUser(user.id, payload);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-users'] });
      toast('success', 'User updated');
      onClose();
    },
    onError: (err: unknown) => setError(extractErrorMessage(err, 'Failed to update user')),
  });

  const deleteMut = useMutation({
    mutationFn: () => adminDeleteUser(user.id, deletePassword),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-users'] });
      void qc.invalidateQueries({ queryKey: ['admin-organizations'] });
      toast('success', `${user.full_name} has been deleted`);
      onClose();
    },
    onError: (err: unknown) => setDeleteError(extractErrorMessage(err, 'Failed to delete user')),
  });
  const deleteOnce = useMutateOnce(deleteMut);

  return (
    <div className="space-y-4">
      <div className="grid sm:grid-cols-2 gap-3">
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
            className={`input ${isSelf ? 'bg-slate-50 text-slate-500' : ''}`}
            value={form.email}
            readOnly={isSelf}
            onChange={(e) => setForm((p) => ({ ...p, email: e.target.value }))}
          />
        </div>
      </div>
      {isSelf ? (
        <p className="text-xs text-slate-500">
          To change your own email or password, use your Account page. It asks for your current
          password first.
        </p>
      ) : (
        <div className="field-stack">
          <label className="field-label" htmlFor={`${id}-new-password`}>
            New password{' '}
            <span className="text-slate-400 font-normal">(leave blank to keep current)</span>
          </label>
          <input
            id={`${id}-new-password`}
            type="password"
            autoComplete="new-password"
            className="input font-mono"
            value={form.new_password}
            onChange={(e) => setForm((p) => ({ ...p, new_password: e.target.value }))}
          />
        </div>
      )}
      <div className="flex flex-col gap-2">
        <label className="flex items-center gap-2.5 cursor-pointer select-none">
          <input
            type="checkbox"
            className="rounded border-slate-300 text-brand-600"
            checked={form.is_active}
            onChange={(e) => setForm((p) => ({ ...p, is_active: e.target.checked }))}
          />
          <span className="text-sm text-slate-700">Account active</span>
        </label>
        <label className="flex items-center gap-2.5 cursor-pointer select-none">
          <input
            type="checkbox"
            className="rounded border-slate-300 text-brand-600"
            checked={form.is_superuser}
            onChange={(e) => setForm((p) => ({ ...p, is_superuser: e.target.checked }))}
          />
          <span className="text-sm text-slate-700">Platform superuser</span>
          {form.is_superuser && (
            <span className="badge-amber text-[0.625rem] py-0.5">Full access</span>
          )}
        </label>
      </div>
      {needsConfirmation && (
        <div className="field-stack">
          <label className="field-label" htmlFor={`${id}-admin-password`}>
            Your password to confirm this change
          </label>
          <input
            id={`${id}-admin-password`}
            type="password"
            autoComplete="current-password"
            className="input font-mono"
            value={form.admin_password}
            onChange={(e) => setForm((p) => ({ ...p, admin_password: e.target.value }))}
          />
        </div>
      )}
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <button onClick={onClose} className="btn-ghost">
          Cancel
        </button>
        <button
          onClick={() => updateMut.mutate()}
          disabled={updateMut.isPending || (needsConfirmation && !form.admin_password)}
          className="btn-primary"
        >
          {updateMut.isPending ? 'Saving…' : 'Save changes'}
        </button>
      </div>

      {/* ── Danger zone ── */}
      <div className="border-t border-slate-200 pt-4 mt-2">
        {!showDeleteZone ? (
          <button
            onClick={() => setShowDeleteZone(true)}
            className="flex items-center gap-1.5 text-sm text-red-500 hover:text-red-700 transition-colors"
          >
            <Trash2 size={13} /> Delete this account…
          </button>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-red-700 font-medium">
              Permanently delete <strong>{user.full_name}</strong>? This removes them from all
              organizations and cannot be undone.
            </p>
            <div className="field-stack">
              <label className="field-label" htmlFor={`${id}-delete-password`}>
                Your password to confirm
              </label>
              <input
                id={`${id}-delete-password`}
                type="password"
                autoComplete="current-password"
                className="input font-mono border-red-200 focus:ring-red-300"
                value={deletePassword}
                onChange={(e) => {
                  setDeletePassword(e.target.value);
                  setDeleteError('');
                }}
                autoFocus
              />
            </div>
            {deleteError && <p className="text-sm text-red-600">{deleteError}</p>}
            <div className="flex gap-2">
              <button
                onClick={() => {
                  setShowDeleteZone(false);
                  setDeletePassword('');
                  setDeleteError('');
                }}
                className="btn-ghost text-sm"
              >
                Cancel
              </button>
              <button
                onClick={() => deleteOnce()}
                disabled={deleteMut.isPending || !deletePassword}
                className="flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
              >
                <Trash2 size={13} />
                {deleteMut.isPending ? 'Deleting…' : 'Confirm delete'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
