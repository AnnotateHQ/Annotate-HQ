import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { request } from '@playwright/test';
import { postWithRetry, type Created, type SeededUser } from './helpers';
import { SHARED_USER_FILE, PASSWORD } from './shared-user';

/**
 * Create ONE user for the whole suite.
 *
 * The backend deliberately rate-limits auth endpoints per IP, as the defence
 * against password guessing. A suite where every spec registers or logs in
 * uses up that limit and then fails with 429s that have nothing to do with the
 * code under test. Specs still create their own org/workspace/dataset, so they
 * stay isolated from each other; only the login is shared.
 */
export default async function globalSetup() {
  const api = await request.newContext({
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
  });
  const email = `e2e_shared_${Date.now()}@example.com`;

  const reg = await postWithRetry(api, '/api/auth/register', {
    email,
    password: PASSWORD,
    full_name: 'E2E Shared',
  });
  if (!reg.ok()) throw new Error(`register failed: ${reg.status()} ${await reg.text()}`);

  const login = await postWithRetry(api, '/api/auth/login', { email, password: PASSWORD });
  if (!login.ok()) throw new Error(`login failed: ${login.status()} ${await login.text()}`);
  const tokens = (await login.json()) as { access_token: string };

  const me = await api.get('/api/auth/me', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const user = (await me.json()) as Created;

  mkdirSync(dirname(SHARED_USER_FILE), { recursive: true });
  writeFileSync(
    SHARED_USER_FILE,
    JSON.stringify(
      {
        email,
        password: PASSWORD,
        id: user.id,
        accessToken: tokens.access_token,
      } satisfies SeededUser,
      null,
      2,
    ),
  );
  await api.dispose();
}
