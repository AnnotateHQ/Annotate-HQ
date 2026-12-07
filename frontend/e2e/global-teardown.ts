import { existsSync, readFileSync, rmSync } from 'node:fs';
import { request } from '@playwright/test';
import type { SeededUser } from './helpers';
import { SHARED_USER_FILE } from './shared-user';

/**
 * Delete the shared user's E2E organizations that the specs did not already clean up.
 *
 * Specs delete their own org, but a spec that fails midway leaves one behind,
 * and a suite that runs on every commit must not slowly fill the dev database
 * with orphaned E2E orgs. Deleting the org cascades its workspaces, datasets,
 * samples and annotations, and purges the video files. What cannot be deleted
 * is reported, so that leftovers are noticed.
 *
 * Only the shared user's organizations are found here. The accounts the specs
 * register for a second person (registerUser), and an organization owned by one
 * of them, stay in the database: only a platform admin can delete an account.
 */
export default async function globalTeardown() {
  if (!existsSync(SHARED_USER_FILE)) return;
  const { email, password } = JSON.parse(readFileSync(SHARED_USER_FILE, 'utf8')) as SeededUser;
  const api = await request.newContext({
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
  });
  try {
    // A fresh sign-in rather than the token saved at setup: that token
    // expires after fifteen minutes, and a long run outlasts it. The password
    // is needed anyway, since deleting an organization asks for it again.
    const login = await api.post('/api/auth/login', { data: { email, password } });
    if (!login.ok()) {
      console.warn(`global teardown: sign-in failed (${login.status()}), E2E orgs left in place`);
      return;
    }
    const { access_token } = (await login.json()) as { access_token: string };
    const headers = { Authorization: `Bearer ${access_token}` };
    const res = await api.get('/api/organizations', { headers });
    if (!res.ok()) {
      console.warn(
        `global teardown: listing orgs failed (${res.status()}), E2E orgs left in place`,
      );
      return;
    }
    for (const org of (await res.json()) as { slug?: string }[]) {
      if (!org.slug?.startsWith('e2e-')) continue;
      const deleted = await api.delete(`/api/organizations/${org.slug}`, {
        headers,
        data: { password },
      });
      if (!deleted.ok()) {
        console.warn(`global teardown: could not delete ${org.slug} (${deleted.status()})`);
      }
    }
  } finally {
    await api.dispose();
    rmSync(SHARED_USER_FILE, { force: true });
  }
}
