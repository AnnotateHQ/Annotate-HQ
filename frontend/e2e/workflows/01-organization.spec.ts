// Workflow 1: an owner signs up, creates the organization, and brings in a team of ten through
// the Members page: an admin, two managers and seven annotators. Roles change, a manager adds
// someone, the admin removes someone, and each person sees what their role allows.
import { test, expect } from '@playwright/test';
import {
  Steps,
  addMember,
  api,
  changeRole,
  createOrganization,
  removeMember,
  signUp,
  unique,
  type OrgRole,
  type Person,
} from './helpers';

interface Member {
  user_id: string;
  role: string;
  email?: string | null;
}

test('a team of ten joins the organization, roles change, one person leaves', async ({
  browser,
}) => {
  const s = new Steps('01-organization', 12);

  const owner = await signUp(browser, 'Olivia Owner');
  await expect(owner.page.getByText('Olivia Owner').first()).toBeVisible();
  s.step('the owner signed up on the sign-up page and signed in');

  const orgName = `Surgery Lab ${unique()}`;
  const org = await createOrganization(owner, orgName);
  await expect(owner.page.getByText(orgName).first()).toBeVisible();
  s.step(`created "${orgName}" (${org.slug}) in the New organization dialog`);

  const names = [
    'Ada Admin',
    'Mia Manager',
    'Max Manager',
    'Anna Annotator',
    'Ben Annotator',
    'Cara Annotator',
    'Dan Annotator',
    'Eve Annotator',
    'Finn Annotator',
    'Gus Annotator',
  ];
  const team: Person[] = [];
  for (const n of names) team.push(await signUp(browser, n));
  s.step('10 people signed up, each in a browser window of their own');

  const roleOf = (n: string): OrgRole =>
    n.endsWith('Admin') ? 'Admin' : n.endsWith('Manager') ? 'Manager' : 'Annotator';
  for (const p of team) await addMember(owner, org.slug, p, roleOf(p.fullName));
  await expect(owner.page.getByText('11 members')).toBeVisible();
  await s.shot(owner.page, 'members');
  s.step(
    'the owner added all 10 on the Members page (password asked for the admin and the managers); 11 members',
  );

  const members = async () =>
    (await api<{ members: Member[] }>(owner, 'GET', `/api/organizations/${org.slug}`)).members;
  const roles = Object.fromEntries((await members()).map((m) => [m.user_id, m.role]));
  expect(roles[owner.id]).toBe('owner');
  for (const p of team) expect(roles[p.id], p.fullName).toBe(roleOf(p.fullName).toLowerCase());
  s.step('the stored roles match: 1 owner, 1 admin, 2 managers, 7 annotators');

  for (const p of team) {
    await p.page.goto('/');
    await expect(p.page.getByText(orgName).first(), p.fullName).toBeVisible();
  }
  s.step('each of the 10 sees the organization on their Organizations page');

  const anna = team[3]!;
  await anna.page.goto(`/org/${org.slug}/settings`);
  await expect(anna.page.getByRole('button', { name: 'Add member' })).toHaveCount(0);
  await expect(anna.page.getByLabel(/^Role of /)).toHaveCount(0);
  await expect(anna.page.getByRole('button', { name: 'Remove member' })).toHaveCount(0);
  await s.shot(anna.page, 'annotator-settings');
  s.step('an annotator sees the members but cannot add, remove or change roles');

  const [ada, mia, max] = [team[0]!, team[1]!, team[2]!];
  await changeRole(owner, org.slug, anna, 'Manager');
  await changeRole(owner, org.slug, max, 'Annotator');
  await changeRole(owner, org.slug, ada, 'Manager');
  await changeRole(owner, org.slug, ada, 'Admin');
  const after = Object.fromEntries((await members()).map((m) => [m.user_id, m.role]));
  expect([after[anna.id], after[max.id], after[ada.id]]).toEqual(['manager', 'annotator', 'admin']);
  s.step(
    'roles changed on the Members page: Anna to Manager, Max to Annotator, Ada to Manager and back to Admin',
  );

  // The new manager now manages: Anna's page offers Add member after a reload.
  await anna.page.reload();
  await expect(anna.page.getByRole('button', { name: 'Add member' })).toBeVisible();
  const hana = await signUp(browser, 'Hana Annotator');
  await addMember(mia, org.slug, hana, 'Annotator');
  await mia.page.reload();
  await expect(mia.page.getByLabel(`Role of ${hana.fullName}`)).toHaveCount(0);
  s.step(
    'a manager (Mia) added a new annotator; managers cannot change roles; Anna, now a manager, can add people',
  );

  const gus = team[9]!;
  await removeMember(ada, org.slug, gus);
  await gus.page.goto('/');
  await expect(gus.page.getByText(orgName)).toHaveCount(0);
  const gone = await gus.page.request.get(`/api/organizations/${org.slug}`, {
    headers: { Authorization: `Bearer ${gus.token}` },
  });
  expect([403, 404]).toContain(gone.status());
  s.step(`the admin removed Gus; he no longer sees the organization (API ${gone.status()})`);

  await addMember(owner, org.slug, gus, 'Annotator');
  await gus.page.goto('/');
  await expect(gus.page.getByText(orgName).first()).toBeVisible();
  const final = await members();
  expect(final).toHaveLength(12);
  s.step('the owner added Gus back; 12 members');

  // The member list as everyone sees it: managers and above see emails.
  await mia.page.goto(`/org/${org.slug}/settings`);
  await expect(mia.page.getByText(gus.email)).toBeVisible();
  await s.shot(mia.page, 'manager-view');
  s.step('the member list is the same for a manager, with email addresses');

  for (const p of [owner, ...team, hana]) await p.context.close();
});
