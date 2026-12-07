import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { OrganizationDetail, User } from '@/types';

vi.mock('@/api/admin', () => ({
  ADMIN_PAGE_SIZE: 50,
  adminCreateUser: vi.fn(),
  adminUpdateUser: vi.fn(),
  adminDeleteUser: vi.fn(),
  adminDeleteOrganization: vi.fn(),
  adminAddMember: vi.fn(),
  adminUpdateMemberRole: vi.fn(),
  adminRemoveMember: vi.fn(),
  adminUserMemberships: vi.fn().mockResolvedValue([]),
  adminListOrganizations: vi.fn().mockResolvedValue({ items: [], total: 0 }),
}));

import CreateUserModal from './CreateUserModal';
import EditUserModal from './EditUserModal';
import DeleteOrgModal from './DeleteOrgModal';
import ManageMembershipsModal from './ManageMembershipsModal';

const ANN = {
  id: 'u1',
  full_name: 'Ann Smith',
  email: 'ann@example.com',
  is_active: true,
  is_superuser: false,
} as User;

function renderIn(node: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

function passwordBoxes(): HTMLInputElement[] {
  return Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]'));
}

const DIALOGS: [string, () => ReactNode][] = [
  ['Create user', () => <CreateUserModal onClose={() => {}} />],
  ['Edit user', () => <EditUserModal user={ANN} onClose={() => {}} />],
  [
    'Delete organization',
    () => (
      <DeleteOrgModal
        org={{ id: 'o1', slug: 'lab', name: 'Lab', members: [] } as unknown as OrganizationDetail}
        onClose={() => {}}
      />
    ),
  ],
  ['Manage memberships', () => <ManageMembershipsModal user={ANN} onClose={() => {}} />],
];

/** Render a dialog with every box it can show (Edit user's delete zone too). */
function openAll(make: () => ReactNode) {
  renderIn(make());
  const deleteZone = screen.queryByText(/Delete this account/);
  if (deleteZone) fireEvent.click(deleteZone);
}

describe('the admin password boxes', () => {
  // A placeholder of dots in an empty password box looks like a password already typed in it.
  it.each(DIALOGS)('%s: an empty box shows no dots', (_name, make) => {
    openAll(make);
    const boxes = passwordBoxes();
    expect(boxes.length).toBeGreaterThan(0);
    for (const box of boxes) expect(box.placeholder).not.toMatch(/[•*]/);
  });

  // The boxes must use the app's shared input style. Without it they have no border, and an
  // empty box cannot be seen at all.
  it.each(DIALOGS)('%s: every box has the box style of the rest of the app', (_name, make) => {
    openAll(make);
    const boxes = document.querySelectorAll<HTMLInputElement>(
      'input:not([type="checkbox"]):not([type="search"])',
    );
    expect(boxes.length).toBeGreaterThan(0);
    for (const box of boxes) expect(box).toHaveClass('input');
  });

  // Without a hint, a browser may fill in the admin's own saved password where a new one belongs.
  it.each(DIALOGS)(
    '%s: every password and email box tells the browser what goes in it',
    (_n, make) => {
      openAll(make);
      for (const box of passwordBoxes()) {
        expect(['current-password', 'new-password']).toContain(box.getAttribute('autocomplete'));
      }
      for (const box of document.querySelectorAll('input[type="email"]')) {
        expect(box.getAttribute('autocomplete')).toBeTruthy();
      }
    },
  );

  it("asks for a new password, never the admin's own, for the account being made", () => {
    renderIn(<CreateUserModal onClose={() => {}} />);
    expect(screen.getByLabelText(/^Password/)).toHaveAttribute('autocomplete', 'new-password');
    expect(screen.getByLabelText('Email')).toHaveAttribute('autocomplete', 'off');
    expect(screen.getByLabelText(/Your own password/)).toHaveAttribute(
      'autocomplete',
      'current-password',
    );
  });
});
