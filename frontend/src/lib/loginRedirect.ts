/**
 * Where signing in leads: back to the page that asked for it.
 *
 * Opening a deep link while signed out goes to /login with the page in the
 * address (?next=), so signing in returns to that page, even after a reload of
 * the login page.
 */

type Here = { pathname: string; search: string; hash: string };

/** The sign-in address that comes back to `here` afterwards. */
export function loginPathFor(here: Here): string {
  const target = here.pathname + here.search + here.hash;
  if (target === '/' || here.pathname === '/login' || here.pathname === '/register')
    return '/login';
  return `/login?next=${encodeURIComponent(target)}`;
}

/**
 * The page to go to after signing in, from the ?next= the login page was
 * given. Only a path on this site counts: anything else ("//elsewhere.example",
 * "https://...", "javascript:...") would turn the sign-in page into a way to
 * send people off to another site, and falls back to home, as do the sign-in
 * pages themselves.
 */
export function safeNextPath(next: string | null | undefined): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  let url: URL;
  try {
    url = new URL(next, window.location.origin);
  } catch {
    return '/';
  }
  if (url.origin !== window.location.origin) return '/';
  // "/..//elsewhere.example" resolves to the path "//elsewhere.example", which a
  // link or window.location would read as another site.
  if (url.pathname.startsWith('//')) return '/';
  if (url.pathname === '/login' || url.pathname === '/register') return '/';
  return url.pathname + url.search + url.hash;
}
