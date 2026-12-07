import { httpStatus } from '@/lib/apiErrors';
import api from './client';
import type { OrgRole } from '@/types';
import { fetchMe } from './auth';
import { useAuthStore } from '@/stores/authStore';
import { withoutLoneSurrogates } from '@/lib/fieldChecks';
import type { User, OrganizationDetail, OrganizationMember } from '@/types';

export interface AdminCreateUserPayload {
  email: string;
  full_name: string;
  password: string;
  is_superuser?: boolean;
  /** The acting admin's own password: creating any account asks for it. */
  admin_password: string;
}

export interface AdminUpdateUserPayload {
  full_name?: string;
  email?: string;
  is_active?: boolean;
  is_superuser?: boolean;
  new_password?: string;
  /** The acting admin's own password, required when granting superuser. */
  admin_password?: string;
}

let checkingRights = false;

/**
 * Rechecks the user's platform admin rights after a 403 from an admin route.
 *
 * Such a 403 usually means the user is no longer a platform admin, for example
 * because another admin demoted them while /admin was open. Without this check
 * the page would show "Users 0" and "Could not reach the AI service". The
 * user's profile is fetched again; if the rights are gone, the store is
 * updated, and AdminGuard leaves /admin and says why. A 403 for another reason
 * (a wrong password) finds the user still an admin and changes nothing.
 */
function recheckAdminRights(err: unknown): void {
  if (httpStatus(err) !== 403 || checkingRights) return;
  checkingRights = true;
  fetchMe()
    .then((me) => {
      const store = useAuthStore.getState();
      if (me.is_superuser || store.user?.id !== me.id || !store.user.is_superuser) return;
      store.setUser(me);
    })
    .catch(() => {})
    .finally(() => {
      checkingRights = false;
    });
}

/** Runs an admin request, and rechecks the admin rights if it fails (see above). */
async function adminCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    recheckAdminRights(err);
    throw err;
  }
}

export interface AdminFinetuneModel {
  model_id: string;
  name: string;
  label_name?: string | null;
  workspace_id?: string | null;
  workspace_name?: string | null;
  organization_name?: string | null;
  organization_slug?: string | null;
  created_by?: string | null;
  samples?: string[];
  best_iou?: number;
  num_frames?: number;
  train_frames?: number;
  val_frames?: number;
  created_at?: number;
  /** An uploaded model file rather than a model trained here. */
  uploaded?: boolean;
}

export async function adminListFinetuneModels(): Promise<AdminFinetuneModel[]> {
  const res = await adminCall(() =>
    api.get<{ models: AdminFinetuneModel[] }>('/admin/finetune-models'),
  );
  return res.data.models;
}

export interface Paginated<T> {
  items: T[];
  total: number;
}

/** The server caps limit at 500; the UI pages well below that. */
export const ADMIN_PAGE_SIZE = 50;
const SERVER_MAX_LIMIT = 500;

/** The search parameter: sent only when not empty, and without lone UTF-16
 *  surrogates, which cannot be encoded in a URL. */
function searchParam(q: string): { q?: string } {
  const sent = withoutLoneSurrogates(q).trim();
  return sent ? { q: sent } : {};
}

/** One page of users. With `q`, only users whose email or name contains it
 *  (ignoring case) are listed, and `total` counts only those. */
export async function adminListUsers(offset = 0, q = ''): Promise<Paginated<User>> {
  const res = await adminCall(() =>
    api.get<Paginated<User>>('/admin/users', {
      params: { offset, limit: ADMIN_PAGE_SIZE, ...searchParam(q) },
    }),
  );
  return res.data;
}

export async function adminCreateUser(data: AdminCreateUserPayload): Promise<User> {
  const res = await adminCall(() => api.post<User>('/admin/users', data));
  return res.data;
}

export async function adminUpdateUser(userId: string, data: AdminUpdateUserPayload): Promise<User> {
  const res = await adminCall(() => api.patch<User>(`/admin/users/${userId}`, data));
  return res.data;
}

/** One page of organizations. With `q`, only those whose name or slug contains it are listed. */
export async function adminListOrganizations(
  offset = 0,
  q = '',
  limit = ADMIN_PAGE_SIZE,
): Promise<Paginated<OrganizationDetail>> {
  const res = await adminCall(() =>
    api.get<Paginated<OrganizationDetail>>('/admin/organizations', {
      params: { offset, limit, ...searchParam(q) },
    }),
  );
  return res.data;
}

interface AdminMembership {
  org: OrganizationDetail;
  member: OrganizationMember;
}

/**
 * Every organization a user belongs to, with their membership in each, as the
 * server lists them for that user (member_id). Every page of results is
 * fetched, so that no membership beyond the first page is missed.
 */
export async function adminUserMemberships(userId: string): Promise<AdminMembership[]> {
  const found: AdminMembership[] = [];
  for (let offset = 0; ; offset += SERVER_MAX_LIMIT) {
    const res = await adminCall(() =>
      api.get<Paginated<OrganizationDetail>>('/admin/organizations', {
        params: { offset, limit: SERVER_MAX_LIMIT, member_id: userId },
      }),
    );
    const page = res.data;
    for (const org of page.items) {
      const member = org.members.find((m) => m.user_id === userId);
      if (member) found.push({ org, member });
    }
    if (page.items.length === 0 || offset + SERVER_MAX_LIMIT >= page.total) return found;
  }
}

export async function adminDeleteUser(userId: string, adminPassword: string): Promise<void> {
  await adminCall(() =>
    api.delete(`/admin/users/${userId}`, { data: { admin_password: adminPassword } }),
  );
}

export async function adminDeleteOrganization(
  orgSlug: string,
  adminPassword: string,
): Promise<void> {
  await adminCall(() =>
    api.delete(`/admin/organizations/${orgSlug}`, { data: { admin_password: adminPassword } }),
  );
}

/**
 * Gives an organization a new owner, one of its members, by user id. The
 * server makes the previous owner an admin if they are still a member.
 */
export async function adminTransferOwnership(
  orgSlug: string,
  newOwnerId: string,
  adminPassword: string,
): Promise<void> {
  await adminCall(() =>
    api.post(`/admin/organizations/${orgSlug}/transfer-ownership`, {
      new_owner_id: newOwnerId,
      admin_password: adminPassword,
    }),
  );
}

export async function adminAddMember(
  orgSlug: string,
  data: { user_id: string; role: OrgRole; admin_password: string },
): Promise<void> {
  await adminCall(() => api.post(`/admin/organizations/${orgSlug}/members`, data));
}

export async function adminRemoveMember(orgSlug: string, memberId: string): Promise<void> {
  await adminCall(() => api.delete(`/admin/organizations/${orgSlug}/members/${memberId}`));
}

export async function adminUpdateMemberRole(
  orgSlug: string,
  memberId: string,
  role: OrgRole,
  adminPassword: string,
): Promise<void> {
  await adminCall(() =>
    api.patch(`/admin/organizations/${orgSlug}/members/${memberId}`, {
      role,
      admin_password: adminPassword,
    }),
  );
}
