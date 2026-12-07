/**
 * A JWT's claims, read without verifying its signature: the server that
 * issued the token checks it on every request. Null when the token cannot be
 * read.
 */
export function jwtClaims(token: string): Record<string, unknown> | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const claims: unknown = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')));
    return claims && typeof claims === 'object' ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The token's subject (its `sub` claim), or null when it cannot be read. */
export function tokenSubject(token: string): string | null {
  const sub = jwtClaims(token)?.sub;
  return typeof sub === 'string' ? sub : null;
}

/** Seconds before a token expires (its `exp` claim), or null when that
 *  cannot be read. */
export function tokenSecondsLeft(token: string, now = Date.now()): number | null {
  const exp = jwtClaims(token)?.exp;
  return typeof exp === 'number' ? exp - now / 1000 : null;
}
