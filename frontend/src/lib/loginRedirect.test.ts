import { describe, it, expect } from 'vitest';
import { loginPathFor, safeNextPath } from './loginRedirect';

const here = (pathname: string, search = '', hash = '') => ({ pathname, search, hash });

describe('loginPathFor', () => {
  it('keeps the page asked for, query and hash included', () => {
    expect(loginPathFor(here('/org/lab/ws/1', '?tab=models', '#x'))).toBe(
      '/login?next=%2Forg%2Flab%2Fws%2F1%3Ftab%3Dmodels%23x',
    );
  });

  it('adds no next= for home or the sign-in pages', () => {
    expect(loginPathFor(here('/'))).toBe('/login');
    expect(loginPathFor(here('/login', '?next=%2Fx'))).toBe('/login');
    expect(loginPathFor(here('/register'))).toBe('/login');
  });
});

describe('safeNextPath', () => {
  it('accepts a path on this site', () => {
    expect(safeNextPath('/org/lab/ws/1/labels?tab=models')).toBe('/org/lab/ws/1/labels?tab=models');
    expect(safeNextPath('/editor/abc#frame-10')).toBe('/editor/abc#frame-10');
  });

  it('falls back to home for anything that leaves the site', () => {
    for (const bad of [
      'https://evil.example/x',
      '//evil.example/x',
      '/\\evil.example',
      // Paths that resolve to "//evil.example/x".
      '/..//evil.example/x',
      '/.//evil.example/x',
      '/%2e%2e//evil.example/x',
      'javascript:alert(1)',
      'evil.example',
      '',
      null,
      undefined,
    ]) {
      expect(safeNextPath(bad)).toBe('/');
    }
  });

  it('does not send a person back to the sign-in pages', () => {
    expect(safeNextPath('/login')).toBe('/');
    expect(safeNextPath('/register?x=1')).toBe('/');
  });
});
