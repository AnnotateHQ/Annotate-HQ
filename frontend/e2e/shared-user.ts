import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type APIRequestContext } from '@playwright/test';
import { postWithRetry, type SeededUser } from './helpers';

export const PASSWORD = 'Test!passw0rd123';

/** Written by global-setup, read by the specs. Ignored by git because it
 *  contains a token. */
export const SHARED_USER_FILE = fileURLToPath(new URL('./.auth/user.json', import.meta.url));

function sharedUser(): SeededUser {
  return JSON.parse(readFileSync(SHARED_USER_FILE, 'utf8')) as SeededUser;
}

/** The shared user with a newly issued access token, for seeding through the
 *  API: the token global setup stored expires after 15 minutes, and a long run
 *  (or a slow machine) outlasts it. */
export async function freshUser(req: APIRequestContext): Promise<SeededUser> {
  const user = sharedUser();
  const res = await postWithRetry(req, '/api/auth/login', {
    email: user.email,
    password: user.password,
  });
  expect(res.ok(), `login as ${user.email} -> ${res.status()}`).toBeTruthy();
  return { ...user, accessToken: ((await res.json()) as { access_token: string }).access_token };
}
