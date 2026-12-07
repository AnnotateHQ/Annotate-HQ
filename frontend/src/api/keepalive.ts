import { getAccessToken } from '@/stores/authStore';
import { bearer } from './sessionFetch';

/**
 * Sends a short request that outlives the page (keepalive), for a page being
 * closed or left, to `base` (the API's or the AI service's) plus `path`.
 *
 * sendBeacon would also outlive the page, but it cannot send the
 * Authorization header these routes need. The request is sent at once with the
 * current token, without refreshing it: a refresh started while the page
 * unloads could rotate the sign-in cookie without its response ever arriving,
 * and sign the user out.
 */
export function sendKeepalive(
  base: string,
  method: 'POST' | 'PUT',
  path: string,
  body?: object,
): void {
  const headers: Record<string, string> = { ...bearer(getAccessToken()) };
  if (body) headers['Content-Type'] = 'application/json';
  try {
    fetch(`${base}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Nothing more can be done for a page that is going away.
  }
}
