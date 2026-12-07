import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router';
import AuthGuard from './AuthGuard';
import { useAuthStore } from '@/stores/authStore';
import { loginPathFor } from '@/lib/loginRedirect';

/**
 * AuthGuard that also remembers the page that was asked for.
 *
 * A signed-out visitor is sent to sign in with this page in the address (?next=), so signing
 * in returns here rather than to the home page.
 *
 * Everything else (booting, the "cannot reach the server" offer, a session that ended by
 * itself while the page was open) is handled by AuthGuard. This component only acts once it
 * is settled that nobody is signed in and no page is kept.
 */
export default function RequireSession({ children }: { children: ReactNode }) {
  const status = useAuthStore((s) => s.status);
  const unreachable = useAuthStore((s) => s.unreachable);
  const lostUser = useAuthStore((s) => s.lostUser);
  const signedOut = useAuthStore((s) => s.signedOut);
  const location = useLocation();
  // After a deliberate sign-out the page is not remembered, so the next person to sign in on
  // that computer does not land on the page the previous person had left.
  if (status === 'anonymous' && !unreachable && !lostUser)
    return <Navigate to={signedOut ? '/login' : loginPathFor(location)} replace />;
  return <AuthGuard>{children}</AuthGuard>;
}
