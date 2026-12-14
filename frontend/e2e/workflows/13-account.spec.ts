// Workflow 13: one's own account. An annotator renames herself, changes her email and her
// password from the Account page while the editor is open with unsaved work in another window.
// Everyone sees the new name; every session ends with the change; the open editor asks her to
// sign in again and keeps her unsaved work; the old email and password no longer work.
import { test, expect, type Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import {
  Steps,
  addLabel,
  annotations,
  answerStatusPrompt,
  assign,
  closeAll,
  createDataset,
  createSample,
  createWorkspace,
  drawBoxOnVideo,
  openEditor,
  secondWindow,
  team,
  toasts,
  untilReady,
  unique,
  uploadOne,
  wsUrl,
} from './helpers';
import { squareAt, twoObjects } from './media';

const SIZE = { width: 640, height: 360 };
const ended = (p: Page) => p.getByRole('dialog', { name: 'Your session has ended' });

test('an annotator changes her name, email and password with the editor open elsewhere @editor', async ({
  browser,
}) => {
  const s = new Steps('13-account', 9);
  const t = await team(browser, 'Account Lab', {
    'Mia Manager': 'Manager',
    'Anna Annotator': 'Annotator',
  });
  const { mia, anna } = t.people;
  const slug = t.org.slug;
  const ws = await createWorkspace(mia, slug, 'Laparoscopy', 'video');
  await addLabel(mia, slug, ws, 'Grasper', 'shape');
  const ds = await createDataset(mia, slug, ws, 'Case 15');
  await uploadOne(mia, slug, ws, ds, twoObjects('two-objects', 12, 25));
  await untilReady(mia, ds);
  const sample = await createSample(mia, slug, ws, ds, { name: 'Whole' });
  await assign(mia, slug, ws, ds, 'Whole', anna, 'annotator');

  // Her other window: the editor, open on the sample.
  const laptop = await secondWindow(browser, anna);
  await openEditor(laptop, sample);
  await answerStatusPrompt(laptop, 'Start Working');
  s.step('Anna has the editor open on her sample in a second window');

  // A new name.
  const A = anna.page;
  await A.goto('/account');
  await A.getByLabel('Full Name').fill('Anna Smith');
  await A.getByRole('button', { name: 'Save Changes' }).click();
  await expect.poll(() => toasts(A)).toContain('Profile updated');
  await expect(A.getByText('Anna Smith').first()).toBeVisible();
  await mia.page.goto(`/org/${slug}/settings`);
  await expect(mia.page.getByText('Anna Smith').first()).toBeVisible({ timeout: 30_000 });
  await mia.page.goto(`${wsUrl(slug, ws)}/ds/${ds}`);
  await expect(mia.page.getByRole('button', { name: 'Remove Anna Smith' })).toBeVisible({
    timeout: 30_000,
  });
  s.step(
    'Anna renamed herself "Anna Smith": "Profile updated"; the manager sees the new name in the members and on the sample',
  );

  // A new email, confirmed with her password.
  const oldEmail = anna.email;
  const newEmail = `anna.smith.${unique()}@example.com`;
  await A.goto('/account');
  await A.getByLabel('Email', { exact: true }).fill(newEmail);
  await A.getByLabel('Current password').first().fill(anna.password);
  await A.getByRole('button', { name: 'Save Changes' }).click();
  await expect.poll(() => toasts(A)).toContain('Email changed. Sign in again with the new one.');
  expect(await toasts(A)).not.toContain('Profile updated');
  anna.email = newEmail;
  // The change ends every session, this one too: the next page load asks her to sign in.
  await A.goto('/account');
  await expect(A).toHaveURL(/\/login\?next=%2Faccount/, { timeout: 30_000 });
  await A.getByLabel('Email').fill(newEmail);
  await A.getByLabel('Password').fill(anna.password);
  await A.getByRole('button', { name: 'Sign in' }).click();
  await expect(A).toHaveURL(/\/account$/, { timeout: 30_000 });
  s.step(
    'Anna changed her email with her password: "Email changed. Sign in again with the new one."; the next page load sends her to the sign-in page, where the new email works and brings her back to Account',
  );

  // A new password.
  const oldPassword = anna.password;
  const newPassword = `Nw-${randomBytes(9).toString('base64url')}b2!`;
  await A.goto('/account');
  await A.getByLabel('Current Password', { exact: true }).fill(oldPassword);
  await A.getByLabel('New Password', { exact: true }).fill(newPassword);
  await A.getByLabel('Confirm New Password').fill(newPassword);
  await A.getByRole('button', { name: 'Change Password' }).click();
  await expect.poll(() => toasts(A)).toContain('Password changed. Sign in again with the new one.');
  anna.password = newPassword;
  s.step('Anna changed her password: "Password changed. Sign in again with the new one."');

  // The old details are refused; the new ones work.
  const probe = await browser.newContext();
  const pp = await probe.newPage();
  for (const [email, pw, what] of [
    [oldEmail, newPassword, 'old email'],
    [newEmail, oldPassword, 'old password'],
  ] as const) {
    await pp.goto('/login');
    await pp.getByLabel('Email').fill(email);
    await pp.getByLabel('Password').fill(pw);
    await pp.getByRole('button', { name: 'Sign in' }).click();
    await expect(pp.getByText('Invalid email or password').first(), what).toBeVisible({
      timeout: 20_000,
    });
  }
  await pp.goto('/login');
  await pp.getByLabel('Email').fill(newEmail);
  await pp.getByLabel('Password').fill(newPassword);
  await pp.getByRole('button', { name: 'Sign in' }).click();
  await expect(pp).not.toHaveURL(/\/login/, { timeout: 30_000 });
  await probe.close();
  s.step(
    'the old email and the old password are refused ("Invalid email or password"); the new ones sign in',
  );

  // The open editor: its session ended with the change. She draws a box and saves.
  const q = squareAt(0, 12, 25);
  await drawBoxOnVideo(
    laptop,
    '1',
    { x: q.x, y: q.y },
    { x: q.x + q.width, y: q.y + q.height },
    SIZE,
  );
  await expect(laptop.getByText('Unsaved').first()).toBeVisible();
  await laptop.keyboard.press('Control+s');
  await expect(ended(laptop)).toBeVisible({ timeout: 60_000 });
  const email = ended(laptop).getByLabel('Email');
  if (!(await email.isEditable().catch(() => false)))
    await ended(laptop).getByRole('button', { name: 'Changed your email?' }).click();
  await ended(laptop).getByLabel('Email').fill(newEmail);
  await ended(laptop).getByLabel('Password').fill(newPassword);
  await ended(laptop).getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(ended(laptop)).toHaveCount(0, { timeout: 30_000 });
  await expect(laptop.getByText('Unsaved').first()).toBeVisible();
  s.step(
    'in the second window she draws a box and saves: "Your session has ended" covers the page; she signs in there with the new email and password, and the editor is back with the box still unsaved',
  );

  const saved = laptop.waitForResponse(
    (r) => r.url().includes('/api/annotations') && r.request().method() !== 'GET',
    { timeout: 30_000 },
  );
  await laptop.keyboard.press('Control+s');
  await saved;
  await expect(laptop.getByText('Unsaved')).toHaveCount(0, { timeout: 30_000 });
  const rows = await annotations(anna, sample);
  expect(rows).toHaveLength(1);
  s.step('she saves: the box is stored');

  // Signing out.
  await A.goto('/');
  await A.getByRole('button', { name: 'Sign out' }).click();
  await expect(A).toHaveURL(/\/login/, { timeout: 30_000 });
  await A.goto(`/editor/${sample}`);
  await expect(A).toHaveURL(/\/login/, { timeout: 30_000 });
  s.step('Sign out goes to the sign-in page, and the editor is closed to her until she signs in');
  s.step('done');
  await laptop.context().close();
  await closeAll(t);
});
