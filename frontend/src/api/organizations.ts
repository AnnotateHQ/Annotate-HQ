import api from './client';
import type { Organization, OrganizationDetail, OrgRole } from '@/types';

export async function fetchOrganizations(): Promise<Organization[]> {
  const res = await api.get<Organization[]>('/organizations');
  return res.data;
}

export async function fetchOrganization(slug: string): Promise<OrganizationDetail> {
  const res = await api.get<OrganizationDetail>(`/organizations/${slug}`);
  return res.data;
}

export async function createOrganization(data: {
  name: string;
  slug: string;
  description?: string;
}): Promise<Organization> {
  const res = await api.post<Organization>('/organizations', data);
  return res.data;
}

/** Owner or admin: updates the display fields. The slug cannot change: it is
 *  the URL identifier every route uses, which is what makes renaming safe. */
export async function updateOrganization(
  orgSlug: string,
  data: { name?: string; description?: string },
): Promise<Organization> {
  const res = await api.patch<Organization>(`/organizations/${orgSlug}`, data);
  return res.data;
}

/** `password` is the caller's own, needed when the role manages the
 *  organization (manager, admin): see grantsManagement. */
export async function addMember(
  orgSlug: string,
  data: { email: string; role: OrgRole; password?: string },
): Promise<void> {
  await api.post(`/organizations/${orgSlug}/members`, data);
}

export async function removeMember(orgSlug: string, memberId: string): Promise<void> {
  await api.delete(`/organizations/${orgSlug}/members/${memberId}`);
}

/** Changes a member's role (owner or admin only; the backend enforces the rank rules). */
export async function updateMemberRole(
  orgSlug: string,
  memberId: string,
  role: OrgRole,
  password?: string,
): Promise<void> {
  await api.patch(`/organizations/${orgSlug}/members/${memberId}`, { role, password });
}

/** Owner only, confirmed with the password: permanently deletes the
 *  organization and everything in it. */
export async function deleteOrganization(orgSlug: string, password: string): Promise<void> {
  await api.delete(`/organizations/${orgSlug}`, { data: { password } });
}

/** Owner only, confirmed with the password: hands the organization over to
 *  another member. The new owner gets the owner role, and the caller becomes
 *  an admin. */
export async function transferOwnership(
  orgSlug: string,
  data: { new_owner_member_id: string; password: string },
): Promise<void> {
  await api.post(`/organizations/${orgSlug}/transfer-ownership`, data);
}
