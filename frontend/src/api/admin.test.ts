import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  adminListUsers,
  adminListOrganizations,
  adminTransferOwnership,
  adminUserMemberships,
} from './admin';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { User } from '@/types';

const { mockGet, mockPost, mockFetchMe } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
  mockFetchMe: vi.fn(),
}));
vi.mock('./client', () => ({ default: { get: mockGet, post: mockPost } }));
vi.mock('./auth', () => ({ fetchMe: mockFetchMe }));

const admin = {
  id: 'a1',
  email: 'admin@example.com',
  full_name: 'Ada',
  is_superuser: true,
} as User;
const forbidden = {
  isAxiosError: true,
  response: { status: 403, data: { detail: 'Superuser access required' } },
};

beforeEach(() => {
  mockGet.mockReset();
  mockFetchMe.mockReset();
  useToastStore.setState({ toasts: [] });
  useAuthStore.setState({ status: 'authenticated', accessToken: 't', user: admin });
});

describe('transferring ownership', () => {
  it('posts the new owner by user id with the admin password', async () => {
    mockPost.mockResolvedValue({ data: {} });
    await adminTransferOwnership('lab', 'u-2', 'MyOwnPass123');
    expect(mockPost).toHaveBeenCalledWith('/admin/organizations/lab/transfer-ownership', {
      new_owner_id: 'u-2',
      admin_password: 'MyOwnPass123',
    });
  });
});

describe('admin lists', () => {
  it('sends a search only when there is one, trimmed', async () => {
    mockGet.mockResolvedValue({ data: { items: [], total: 0 } });
    await adminListUsers(50, '  ann ');
    await adminListOrganizations(0, '   ');
    expect(mockGet.mock.calls[0]?.[1]).toEqual({ params: { offset: 50, limit: 50, q: 'ann' } });
    expect(mockGet.mock.calls[1]?.[1]).toEqual({ params: { offset: 0, limit: 50 } });
  });

  // A lone half of a surrogate pair cannot be encoded in a URL, and the
  // request would fail with "URI malformed" before it is sent.
  it('removes characters that cannot be encoded in a URL from the search', async () => {
    mockGet.mockResolvedValue({ data: { items: [], total: 0 } });
    await adminListUsers(0, 'an\uD83Dn');
    await adminListOrganizations(0, '\uDE00');
    expect(mockGet.mock.calls[0]?.[1]).toEqual({ params: { offset: 0, limit: 50, q: 'ann' } });
    expect(mockGet.mock.calls[1]?.[1]).toEqual({ params: { offset: 0, limit: 50 } });
  });

  it('finds a user in every organization, beyond the first page', async () => {
    const org = (i: number, members: string[]) => ({
      id: `o${i}`,
      slug: `org-${i}`,
      members: members.map((u) => ({ id: `m-${i}-${u}`, user_id: u, role: 'annotator' })),
    });
    mockGet
      .mockResolvedValueOnce({ data: { items: [org(1, ['u1']), org(2, ['u2'])], total: 501 } })
      .mockResolvedValueOnce({ data: { items: [org(3, ['u1', 'u2'])], total: 501 } });
    const found = await adminUserMemberships('u1');
    expect(found.map((m) => m.org.slug)).toEqual(['org-1', 'org-3']);
    expect(mockGet.mock.calls[0]?.[1]).toEqual({
      params: { offset: 0, limit: 500, member_id: 'u1' },
    });
    expect(mockGet.mock.calls[1]?.[1]).toEqual({
      params: { offset: 500, limit: 500, member_id: 'u1' },
    });
  });
});

describe('losing platform admin rights while /admin is open', () => {
  // Without the recheck the page would show "Users 0" and "Could not reach the
  // AI service".
  // AdminGuard then leaves the admin pages and says why.
  it('fetches the profile again, and a demoted admin loses the admin rights', async () => {
    mockGet.mockRejectedValue(forbidden);
    mockFetchMe.mockResolvedValue({ ...admin, is_superuser: false });
    await expect(adminListUsers()).rejects.toBe(forbidden);
    await vi.waitFor(() => expect(useAuthStore.getState().user?.is_superuser).toBe(false));
  });

  it('a 403 for another reason (a wrong password) changes nothing', async () => {
    mockGet.mockRejectedValue(forbidden);
    mockFetchMe.mockResolvedValue(admin);
    await expect(adminListUsers()).rejects.toBe(forbidden);
    await vi.waitFor(() => expect(mockFetchMe).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(useAuthStore.getState().user).toEqual(admin);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('does not fetch the profile again after other failures', async () => {
    mockGet.mockRejectedValue({ isAxiosError: true, response: { status: 500 } });
    await expect(adminListUsers()).rejects.toBeTruthy();
    expect(mockFetchMe).not.toHaveBeenCalled();
  });
});
