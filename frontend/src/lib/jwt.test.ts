import { describe, expect, it } from 'vitest';
import { jwtClaims, tokenSecondsLeft, tokenSubject } from './jwt';

/** A token with these claims, base64url-encoded as a server issues it. */
const token = (claims: object) =>
  `h.${btoa(JSON.stringify(claims)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')}.s`;

describe('jwtClaims', () => {
  it('reads the claims of a real-shaped token', () => {
    expect(jwtClaims(token({ sub: 'u1', exp: 5 }))).toEqual({ sub: 'u1', exp: 5 });
  });

  it('reads nothing from rubbish', () => {
    expect(jwtClaims('not-a-jwt')).toBeNull();
    expect(jwtClaims('a.%%%.c')).toBeNull();
    expect(jwtClaims(`h.${btoa('"text"')}.s`)).toBeNull();
  });
});

describe('tokenSubject', () => {
  it("reads the token's subject", () => {
    expect(tokenSubject(token({ sub: 'abc-123' }))).toBe('abc-123');
    expect(tokenSubject(token({ sub: 7 }))).toBeNull();
    expect(tokenSubject('not-a-jwt')).toBeNull();
  });
});

describe('tokenSecondsLeft', () => {
  it('reads how long a token has left', () => {
    expect(tokenSecondsLeft(token({ exp: 1_000 }), 990_000)).toBe(10);
    expect(tokenSecondsLeft(token({ exp: 1_000 }), 1_060_000)).toBe(-60);
  });

  it('returns null for a token without an expiry', () => {
    expect(tokenSecondsLeft(token({ sub: 'u1' }))).toBeNull();
    expect(tokenSecondsLeft('not-a-token')).toBeNull();
  });
});
