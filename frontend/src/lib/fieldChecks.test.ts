import { describe, it, expect } from 'vitest';
import {
  emailProblem,
  emailRefusalText,
  isEmailCode,
  sameEmail,
  slugify,
  slugProblem,
  withoutLoneSurrogates,
} from './fieldChecks';

describe('slugify', () => {
  // Only the accents are removed, not the letters ("n-c-d-fa-ade" otherwise).
  it('keeps accented letters, without their accents', () => {
    expect(slugify('Ünïcödé façade')).toBe('unicode-facade');
    expect(slugify('Équipe de Chirurgie (Lyon)')).toBe('equipe-de-chirurgie-lyon');
  });

  it('makes everything else a single hyphen, none at either end', () => {
    expect(slugify('  Imaging   Video -- Lab! ')).toBe('imaging-video-lab');
    expect(slugify('***')).toBe('');
  });

  it('always gives a slug the server accepts, or nothing', () => {
    for (const name of ['Ünïcödé façade', 'a--b', '日本語', 'Øresund 2026']) {
      const slug = slugify(name);
      expect(slug === '' || slugProblem(slug) === null).toBe(true);
    }
  });
});

describe('slugProblem', () => {
  it('accepts lower-case letters, digits and single hyphens', () => {
    expect(slugProblem('my-team-2')).toBeNull();
  });

  it.each(['My-Team', 'my--team', '-team', 'team-', 'my team', 'équipe'])(
    'says what is allowed for %j',
    (slug) => {
      expect(slugProblem(slug)).toMatch(/lower-case letters, digits and single hyphens/);
    },
  );
});

describe('emailProblem', () => {
  it.each(['', '   ', 'a@b', 'name', 'name@', '@example.com', 'a b@example.com'])(
    'asks for a full address for %j',
    (email) => {
      expect(emailProblem(email)).toBe('Enter a full email address, like name@example.com.');
    },
  );

  it.each(['name@example.com', ' ann.smith+lab@uni.example.co.uk '])('accepts %j', (email) => {
    expect(emailProblem(email)).toBeNull();
  });

  // Full addresses that the server refuses for a specific reason each get
  // their own message, not "Enter a full email address".
  it.each([
    ['a..b@example.com', 'An email address cannot have two dots in a row.'],
    ['a@ex..ample.com', 'An email address cannot have two dots in a row.'],
    ['.ann@example.com', 'The part before the @ cannot start or end with a dot.'],
    ['ann.@example.com', 'The part before the @ cannot start or end with a dot.'],
    [
      'x@corp.test',
      'This domain cannot receive mail: it is kept for tests and private networks. Use an address that does.',
    ],
    [
      `${'a'.repeat(60)}@${'b'.repeat(200)}.com`,
      'This email address is too long: it can have at most 254 characters.',
    ],
  ])('explains what is wrong with %j', (email, text) => {
    expect(emailProblem(email)).toBe(text);
  });
});

describe('emailRefusalText', () => {
  it.each([
    ['email_double_dot', 'An email address cannot have two dots in a row.'],
    ['email_edge_dot', 'The part before the @ cannot start or end with a dot.'],
    [
      'email_reserved',
      'This domain cannot receive mail: it is kept for tests and private networks. Use an address that does.',
    ],
    ['email_too_long', 'This email address is too long: it can have at most 254 characters.'],
    ['email_invalid', 'Enter a full email address, like name@example.com.'],
  ] as const)('says the server refusal %s', (code, text) => {
    expect(isEmailCode(code)).toBe(true);
    expect(emailRefusalText(code)).toBe(text);
  });

  it('knows no other code', () => {
    expect(isEmailCode('not_member')).toBe(false);
    expect(isEmailCode('toString')).toBe(false);
    expect(isEmailCode(undefined)).toBe(false);
  });
});

describe('withoutLoneSurrogates', () => {
  it('takes out half pairs and keeps whole ones', () => {
    expect(withoutLoneSurrogates('a\uD83Db')).toBe('ab');
    expect(withoutLoneSurrogates('\uDE00a')).toBe('a');
    expect(withoutLoneSurrogates('smile 😀')).toBe('smile 😀');
    expect(() => encodeURIComponent(withoutLoneSurrogates('x\uDBFF'))).not.toThrow();
  });
});

describe('sameEmail', () => {
  // The server stores addresses trimmed and in lower case.
  it('ignores capitals and the spaces around it', () => {
    expect(sameEmail(' Ann@Example.COM ', 'ann@example.com')).toBe(true);
    expect(sameEmail('ann@example.org', 'ann@example.com')).toBe(false);
  });
});
