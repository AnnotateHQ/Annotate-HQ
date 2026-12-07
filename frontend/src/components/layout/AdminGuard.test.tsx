import { describe, it, expect, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import AdminGuard from './AdminGuard';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { User } from '@/types';

const admin = { id: 'a1', email: 'ada@example.com', full_name: 'Ada', is_superuser: true } as User;

function renderAdmin() {
  return render(
    <MemoryRouter initialEntries={['/admin']}>
      <Routes>
        <Route
          path="/admin"
          element={
            <AdminGuard>
              <p>Admin page</p>
            </AdminGuard>
          }
        />
        <Route path="/" element={<p>Home page</p>} />
        <Route path="/login" element={<p>Sign-in page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

const messages = () => useToastStore.getState().toasts.map((t) => t.message);

describe('AdminGuard', () => {
  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    useAuthStore.setState({ status: 'authenticated', accessToken: 't', user: admin });
  });

  it('leaves the admin page and says why when the rights are taken away', () => {
    renderAdmin();
    expect(screen.getByText('Admin page')).toBeInTheDocument();
    act(() => useAuthStore.getState().setUser({ ...admin, is_superuser: false }));
    expect(screen.getByText('Home page')).toBeInTheDocument();
    expect(messages()).toEqual(['You no longer have platform admin rights.']);
  });

  it('sends someone who never had the rights home without a message', () => {
    useAuthStore.setState({ user: { ...admin, is_superuser: false } });
    renderAdmin();
    expect(screen.getByText('Home page')).toBeInTheDocument();
    expect(messages()).toEqual([]);
  });

  it('says nothing about rights when the person signs out', () => {
    renderAdmin();
    act(() => useAuthStore.setState({ user: null, status: 'anonymous' }));
    expect(screen.getByText('Sign-in page')).toBeInTheDocument();
    expect(messages()).toEqual([]);
  });
});
