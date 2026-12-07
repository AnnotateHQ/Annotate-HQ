import { useEffect, useRef } from 'react';
import { Navigate } from 'react-router';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

export default function AdminGuard({ children }: { children: React.ReactNode }) {
  const user = useAuthStore((s) => s.user);
  const isAdmin = !!user?.is_superuser;
  const signedIn = !!user;
  // Rights taken away while an admin page is open (api/admin.ts finds out) are explained,
  // so the person knows why the page closed.
  const wasAdmin = useRef(isAdmin);
  useEffect(() => {
    if (wasAdmin.current && !isAdmin && signedIn)
      useToastStore.getState().add('warning', 'You no longer have platform admin rights.');
    wasAdmin.current = isAdmin;
  }, [isAdmin, signedIn]);
  if (!user) return <Navigate to="/login" replace />;
  if (!user.is_superuser) return <Navigate to="/" replace />;
  return <>{children}</>;
}
