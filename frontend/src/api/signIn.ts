import { fetchMeWith, login, logout } from './auth';
import { establishSession } from './session';
import { PASSWORD_MAX_LENGTH, PASSWORD_TOO_LONG, emailProblem } from '@/lib/fieldChecks';

/** Why a sign-in form cannot be sent as it is, or null. The message uses the
 *  form's wording instead of the server's validation text. */
export function signInProblem(email: string, password: string): string | null {
  return emailProblem(email) ?? (password.length > PASSWORD_MAX_LENGTH ? PASSWORD_TOO_LONG : null);
}

/** The account signed into is not the one the page is for. */
export class DifferentAccountError extends Error {
  /** The server's warning when it could not end that account's session, else null. */
  readonly signOutWarning: string | null;
  constructor(signOutWarning: string | null = null) {
    super('That is a different account.');
    this.name = 'DifferentAccountError';
    this.signOutWarning = signOutWarning;
  }
}

/**
 * Signs in with an email and password, and starts the session. With
 * `onlyUser`, only that account may sign in: another account is signed out
 * again at once and a DifferentAccountError is thrown (the account is checked
 * by id, since its email may have changed).
 */
export async function signInWithPassword(
  email: string,
  password: string,
  onlyUser?: string,
): Promise<void> {
  const tokens = await login(email.trim(), password);
  if (onlyUser) {
    const me = await fetchMeWith(tokens.access_token);
    if (me.id !== onlyUser) {
      throw new DifferentAccountError(await logout());
    }
  }
  await establishSession(tokens.access_token);
}
