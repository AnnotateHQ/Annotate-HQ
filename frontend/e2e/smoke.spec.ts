import { test, expect } from '@playwright/test';
import { uniqueStamp } from './helpers';

/**
 * Core-flow smoke test: checks that the whole stack works together through a
 * real browser (frontend build, routing, API client, JWT auth, backend and
 * database). Register (which signs in automatically) → land on the dashboard →
 * create an organization.
 */
test('register, reach the dashboard, and create an organization', async ({ page }) => {
  const stamp = uniqueStamp();
  const email = `e2e_${stamp}@example.com`;
  const password = 'Test!passw0rd123';

  try {
    await page.goto('/register');
    await page.getByPlaceholder('Dr. Jane Smith').fill('E2E User');
    await page.getByPlaceholder('you@example.org').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await page.getByRole('button', { name: 'Create account' }).click();

    // Registration auto-logs-in and redirects to the Organizations dashboard.
    await expect(page.getByRole('heading', { name: 'Organizations' })).toBeVisible();
    // A new account belongs to no organization. The page first explains how
    // to join a team's organization, then offers to create one.
    await expect(page.getByText('You are not in an organization yet')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create an organization' })).toBeVisible();

    // Checks where the session is stored, which only a real browser can
    // show. The refresh token is a cookie that scripts cannot read, and
    // nothing in localStorage grants access: a JWT always starts with "eyJ",
    // and none is stored. In production the cookie is the __Host- one (HTTPS
    // only, this host only, Path=/); in dev mode it is limited to the auth
    // routes.
    const isRefreshCookie = (name: string) => name.endsWith('annotatehq_refresh');
    const refreshCookie = (await page.context().cookies()).find((c) => isRefreshCookie(c.name));
    expect(refreshCookie?.httpOnly).toBe(true);
    expect(refreshCookie?.sameSite).toBe('Strict');
    if (refreshCookie?.name.startsWith('__Host-')) {
      expect(refreshCookie.path).toBe('/');
      expect(refreshCookie.secure).toBe(true);
    } else {
      expect(refreshCookie?.path).toBe('/api/auth');
    }
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('eyJ');

    // The access token is kept in memory only, so a reload starts without one
    // and has to turn the cookie back into a session. Every returning visit
    // takes this path.
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Organizations' })).toBeVisible();

    // Create an organization: a real authenticated write, end to end.
    const orgName = `E2E Org ${stamp}`;
    await page.getByRole('button', { name: 'Create an organization' }).click();
    await page.getByPlaceholder('e.g. Imaging Lab').fill(orgName);
    await page.getByPlaceholder('imaging-lab').fill(`e2e-org-${stamp}`);
    await page.getByRole('button', { name: 'Create', exact: true }).click();

    await expect(page.getByRole('link', { name: orgName, exact: true })).toBeVisible();

    // Signing out has to remove the cookie, and only the server can do that
    // for an HttpOnly cookie: the response includes the header that clears it.
    // Afterwards a reload must not resume anything.
    const loggedOut = page.waitForResponse((r) => r.url().endsWith('/api/auth/logout'));
    await page.getByRole('button', { name: /sign out/i }).click();
    expect((await loggedOut).status()).toBe(204);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect((await page.context().cookies()).find((c) => isRefreshCookie(c.name))).toBeUndefined();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  } finally {
    // This spec registers its own user (it covers the register form), so the
    // suite's shared-user teardown cannot see its organization. It signs in
    // again through the API for a token of its own (the app keeps its access
    // token in memory only) and deletes the organization, whether the test
    // passed or not.
    const login = await page.request.post('/api/auth/login', { data: { email, password } });
    if (login.ok()) {
      const { access_token } = (await login.json()) as { access_token: string };
      await page.request.delete(`/api/organizations/e2e-org-${stamp}`, {
        headers: { Authorization: `Bearer ${access_token}` },
        data: { password },
      });
    }
  }
});
