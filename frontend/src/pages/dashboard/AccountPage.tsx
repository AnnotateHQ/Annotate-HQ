import { useId, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { User, Shield, Mail, Save, KeyRound, Loader2 } from 'lucide-react';
import { updateMe, changePassword } from '@/api/auth';
import { useMutateOnce } from '@/hooks/useMutateOnce';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { formatDateLong } from '@/lib/time';
import { isBlankName } from '@/lib/names';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_TOO_LONG,
  emailProblem,
  sameEmail,
  MAX_LENGTH,
} from '@/lib/fieldChecks';
import { extractErrorMessage } from '@/lib/apiErrors';

export default function AccountPage() {
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const toast = useToastStore((s) => s.add);

  // ── Profile form ──
  const [fullName, setFullName] = useState(user?.full_name ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  // The email is the sign-in name, so changing it asks for the password again.
  const [emailPassword, setEmailPassword] = useState('');
  // The server stores emails trimmed and in lower case, so the same address
  // with different capitals is not a change and does not ask for the password.
  const emailChanged = !sameEmail(email, user?.email ?? '');
  const nameChanged = fullName !== (user?.full_name ?? '');
  // Checked here, before saving, so that a name of spaces is never saved (it
  // would leave an empty avatar in the sidebar) and an empty name gets a clear
  // message instead of the server's raw "String should have at least 1
  // character".
  const nameProblem = nameChanged && isBlankName(fullName) ? 'Your name cannot be empty.' : null;
  // Checked here too, so that an empty or partial address gets a clear message
  // instead of the server's "value is not a valid email address: ...".
  const emailIssue = emailChanged ? emailProblem(email) : null;

  const profileMut = useMutation({
    mutationFn: () =>
      updateMe({
        full_name: nameChanged ? fullName.trim() : undefined,
        email: emailChanged ? email.trim() : undefined,
        current_password: emailChanged ? emailPassword : undefined,
      }),
    onSuccess: (updated) => {
      // A new email ends every session, as a new password does, so the next
      // page asks to sign in again: said here, as for the password.
      const newEmail = !sameEmail(updated.email, user?.email ?? '');
      setUser(updated);
      setEmailPassword('');
      toast(
        'success',
        newEmail ? 'Email changed. Sign in again with the new one.' : 'Profile updated',
      );
    },
    onError: (err) => toast('error', extractErrorMessage(err), { cause: err }),
  });
  const profileOnce = useMutateOnce(profileMut);

  const profileDirty = nameChanged || emailChanged;
  const profileInvalid = nameProblem !== null || emailIssue !== null;

  // ── Password form ──
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const id = useId();

  const pwMut = useMutation({
    mutationFn: () => changePassword(currentPw, newPw),
    onSuccess: () => {
      toast('success', 'Password changed. Sign in again with the new one.');
      setCurrentPw('');
      setNewPw('');
      setConfirmPw('');
    },
    onError: (err) => toast('error', extractErrorMessage(err), { cause: err }),
  });
  const pwOnce = useMutateOnce(pwMut);

  // The server enforces the full rule (12 or more characters, upper and lower
  // case, a digit). These checks only keep the button disabled for a password
  // that is clearly too short or too long, or that does not match.
  const pwTooLong = newPw.length > PASSWORD_MAX_LENGTH;
  const pwTooShort = newPw.length > 0 && newPw.length < PASSWORD_MIN_LENGTH;
  const pwValid =
    currentPw.length > 0 &&
    newPw.length >= PASSWORD_MIN_LENGTH &&
    !pwTooLong &&
    newPw === confirmPw;

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <h2 className="section-heading text-base">Account Settings</h2>

      {/* ── Profile ── */}
      <div className="page-section overflow-hidden">
        <div className="page-section-header band">
          <h3 className="section-heading flex items-center gap-2">
            <User size={14} /> Profile
          </h3>
        </div>
        <form
          className="page-section-body space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (profileDirty && !profileInvalid) profileOnce();
          }}
        >
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1" htmlFor={`${id}-name`}>
              Full Name
            </label>
            <input
              id={`${id}-name`}
              className="input w-full"
              value={fullName}
              maxLength={MAX_LENGTH.personName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="Your name"
              aria-invalid={nameProblem !== null}
              aria-describedby={nameProblem ? `${id}-name-problem` : undefined}
            />
            {nameProblem && (
              <p id={`${id}-name-problem`} className="text-[0.6875rem] text-red-500 mt-1">
                {nameProblem}
              </p>
            )}
          </div>
          <div>
            <label
              className="block text-xs font-medium text-slate-600 mb-1"
              htmlFor={`${id}-email`}
            >
              Email
            </label>
            <div className="relative">
              <Mail size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                id={`${id}-email`}
                type="email"
                autoComplete="email"
                className="input w-full pl-9"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                aria-invalid={emailIssue !== null}
                aria-describedby={emailIssue ? `${id}-email-problem` : undefined}
              />
            </div>
            {emailIssue && (
              <p id={`${id}-email-problem`} className="text-[0.6875rem] text-red-500 mt-1">
                {emailIssue}
              </p>
            )}
          </div>
          {emailChanged && (
            <div>
              <label
                className="block text-xs font-medium text-slate-600 mb-1"
                htmlFor="email-change-password"
              >
                Current password
              </label>
              <input
                id="email-change-password"
                type="password"
                className="input w-full"
                value={emailPassword}
                onChange={(e) => setEmailPassword(e.target.value)}
                autoComplete="current-password"
              />
              <p className="mt-1 text-[0.625rem] text-slate-400">
                Your email is what you sign in with, so changing it needs your password. You will be
                asked to sign in again afterwards.
              </p>
            </div>
          )}
          <div className="flex items-center justify-between pt-2 border-t border-slate-100">
            <p className="text-[0.625rem] text-slate-400">
              Member since {user?.created_at ? formatDateLong(user.created_at) : '–'}
            </p>
            <button
              type="submit"
              disabled={
                !profileDirty ||
                profileInvalid ||
                profileMut.isPending ||
                (emailChanged && !emailPassword)
              }
              className="btn-primary gap-1.5 text-xs disabled:opacity-50"
            >
              {profileMut.isPending ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Save size={12} />
              )}
              Save Changes
            </button>
          </div>
        </form>
      </div>

      {/* ── Change Password ── */}
      <div className="page-section overflow-hidden">
        <div className="page-section-header band">
          <h3 className="section-heading flex items-center gap-2">
            <Shield size={14} /> Change Password
          </h3>
        </div>
        <form
          className="page-section-body space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (pwValid) pwOnce();
          }}
        >
          <p className="text-xs text-slate-500">
            Changing it signs you out everywhere, this tab included. Save your work first, then sign
            in again with the new password.
          </p>
          <div>
            <label
              className="block text-xs font-medium text-slate-600 mb-1"
              htmlFor={`${id}-current-password`}
            >
              Current Password
            </label>
            <div className="relative">
              <KeyRound
                size={14}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
              />
              <input
                id={`${id}-current-password`}
                type="password"
                className="input w-full pl-9"
                value={currentPw}
                onChange={(e) => setCurrentPw(e.target.value)}
                placeholder="Enter current password"
                autoComplete="current-password"
              />
            </div>
          </div>
          <div>
            <label
              className="block text-xs font-medium text-slate-600 mb-1"
              htmlFor={`${id}-new-password`}
            >
              New Password
            </label>
            <input
              id={`${id}-new-password`}
              type="password"
              className="input w-full"
              value={newPw}
              onChange={(e) => setNewPw(e.target.value)}
              placeholder="Min 12 characters, upper and lower case, a digit"
              autoComplete="new-password"
            />
            {pwTooLong && <p className="text-[0.6875rem] text-red-500 mt-1">{PASSWORD_TOO_LONG}</p>}
            {/* The button stays disabled until the password is long enough; this says why. */}
            {pwTooShort && (
              <p className="text-[0.6875rem] text-red-500 mt-1">
                A new password needs at least {PASSWORD_MIN_LENGTH} characters ({newPw.length} so
                far).
              </p>
            )}
          </div>
          <div>
            <label
              className="block text-xs font-medium text-slate-600 mb-1"
              htmlFor={`${id}-confirm-password`}
            >
              Confirm New Password
            </label>
            <input
              id={`${id}-confirm-password`}
              type="password"
              className="input w-full"
              value={confirmPw}
              onChange={(e) => setConfirmPw(e.target.value)}
              placeholder="Re-enter new password"
              autoComplete="new-password"
            />
            {confirmPw.length > 0 && newPw !== confirmPw && (
              <p className="text-[0.6875rem] text-red-500 mt-1">Passwords do not match</p>
            )}
          </div>
          <div className="flex justify-end pt-2 border-t border-slate-100">
            <button
              type="submit"
              disabled={!pwValid || pwMut.isPending}
              className="btn-primary gap-1.5 text-xs disabled:opacity-50"
            >
              {pwMut.isPending ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Shield size={12} />
              )}
              Change Password
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
