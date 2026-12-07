import { test, expect } from '@playwright/test';
import { applyAuth, auth, postWithRetry, registerUser, uniqueStamp, type Created } from './helpers';

/**
 * Actions that cannot be undone ask for the password again.
 *
 * Deleting an organization or a workspace, and changing the account's email
 * (which is its sign-in name), need the current password, so that someone at
 * an unattended signed-in browser cannot do them. The server refuses these
 * requests without the password; these specs check that the forms ask for it
 * and send it.
 */

const PASSWORD = 'Reauth!passw0rd12';

test('deleting an organization asks for the name and the password', async ({ page, request }) => {
  const owner = await registerUser(request, 'owner', { password: PASSWORD });
  const stamp = uniqueStamp();
  const slug = `e2e-reauth-${stamp}`;
  const name = `E2E Reauth ${stamp}`;
  const created = await postWithRetry(request, '/api/organizations', { name, slug }, auth(owner));
  expect(created.ok(), await created.text()).toBeTruthy();

  await applyAuth(page, owner);
  await page.goto(`/org/${slug}/settings`);
  await page.getByRole('tab', { name: 'General' }).click();
  await page.getByRole('button', { name: 'Delete organization' }).click();

  const confirm = page.getByRole('button', { name: 'Delete forever' });
  // The name as written is not enough: it has to be typed in capitals.
  await page.getByLabel(/to confirm/i).fill(name);
  await expect(confirm).toBeDisabled();
  await page.locator('#delete-org-password').fill(PASSWORD);
  await expect(confirm).toBeDisabled();
  await page.locator('#delete-org-password').fill('');
  await page.getByLabel(/to confirm/i).fill(name.toUpperCase());
  // The name alone does not enable the button.
  await expect(confirm).toBeDisabled();

  // A wrong password is refused by the server, and the organization survives.
  await page.locator('#delete-org-password').fill('not-my-password');
  const refused = page.waitForResponse(
    (r) => r.request().method() === 'DELETE' && r.url().endsWith(`/api/organizations/${slug}`),
  );
  await confirm.click();
  expect((await refused).status()).toBe(403);
  const still = await request.get(`/api/organizations/${slug}`, { headers: auth(owner) });
  expect(still.status()).toBe(200);

  await page.locator('#delete-org-password').fill(PASSWORD);
  const deleted = page.waitForResponse(
    (r) => r.request().method() === 'DELETE' && r.url().endsWith(`/api/organizations/${slug}`),
  );
  await confirm.click();
  expect((await deleted).status()).toBe(204);
  const gone = await request.get(`/api/organizations/${slug}`, { headers: auth(owner) });
  expect(gone.status()).toBe(404);
});

test('deleting a workspace asks for the name and the password', async ({ page, request }) => {
  // Without this check, the password required to delete an organization
  // could be bypassed by deleting its workspaces one at a time.
  const owner = await registerUser(request, 'wsowner', { password: PASSWORD });
  const stamp = uniqueStamp();
  const slug = `e2e-wsdel-${stamp}`;
  const org = await postWithRetry(
    request,
    '/api/organizations',
    { name: `E2E WS Delete ${stamp}`, slug },
    auth(owner),
  );
  expect(org.ok(), await org.text()).toBeTruthy();
  // The organization is deleted even when a step fails, so no test data is left behind.
  try {
    const wsName = `Doomed ${stamp}`;
    const ws = await postWithRetry(
      request,
      `/api/workspaces?organization_id=${((await org.json()) as Created).id}`,
      { name: wsName, slug: `doomed-${stamp}` },
      auth(owner),
    );
    expect(ws.ok(), await ws.text()).toBeTruthy();
    const wsId = ((await ws.json()) as Created).id;

    await applyAuth(page, owner);
    await page.goto(`/org/${slug}/ws/${wsId}`);
    await page.getByRole('button', { name: 'Delete this workspace' }).click();

    const confirm = page.getByRole('button', { name: 'Delete workspace' });
    await page.getByLabel(/to confirm/i).fill(wsName.toUpperCase());
    // The name alone does not enable the button.
    await expect(confirm).toBeDisabled();

    await page.getByLabel('Your password').fill('not-my-password');
    const refused = page.waitForResponse(
      (r) => r.request().method() === 'DELETE' && r.url().endsWith(`/api/workspaces/${wsId}`),
    );
    await confirm.click();
    expect((await refused).status()).toBe(403);
    expect((await request.get(`/api/workspaces/${wsId}`, { headers: auth(owner) })).status()).toBe(
      200,
    );

    await page.getByLabel('Your password').fill(PASSWORD);
    const deleted = page.waitForResponse(
      (r) => r.request().method() === 'DELETE' && r.url().endsWith(`/api/workspaces/${wsId}`),
    );
    await confirm.click();
    expect((await deleted).status()).toBe(204);
    expect((await request.get(`/api/workspaces/${wsId}`, { headers: auth(owner) })).status()).toBe(
      404,
    );
  } finally {
    await request.delete(`/api/organizations/${slug}`, {
      headers: auth(owner),
      data: { password: PASSWORD },
    });
  }
});

test('changing the account email asks for the current password', async ({ page, request }) => {
  const user = await registerUser(request, 'mover', { password: PASSWORD });
  await applyAuth(page, user);
  await page.goto('/account');

  const save = page.getByRole('button', { name: 'Save Changes' });
  await expect(page.locator('#email-change-password')).toHaveCount(0);

  const newEmail = `moved-${Date.now()}@example.com`;
  await page.locator('input[type="email"]').fill(newEmail);
  // The password field appears with the change, and the form waits for it.
  await expect(page.locator('#email-change-password')).toBeVisible();
  await expect(save).toBeDisabled();

  await page.locator('#email-change-password').fill(PASSWORD);
  const updated = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().endsWith('/api/auth/me'),
  );
  await save.click();
  const reply = await updated;
  expect(reply.status()).toBe(200);
  expect(((await reply.json()) as { email: string }).email).toBe(newEmail);
});
