import { afterEach, describe, expect, it, vi } from 'vitest';
import { localStore, sessionStore } from './safeStorage';

describe('safeStorage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('keeps every key under one prefix', () => {
    localStore.set('sidebar', 'closed');
    sessionStore.set('flag', '1');
    expect(localStorage.getItem('annotatehq.sidebar')).toBe('closed');
    expect(sessionStorage.getItem('annotatehq.flag')).toBe('1');
    expect(localStore.key('sidebar')).toBe('annotatehq.sidebar');
  });

  it('reads a value from its legacy key, and moves it on writing', () => {
    localStorage.setItem('annotatehq-sidebar', 'closed');
    expect(localStore.get('sidebar', 'annotatehq-sidebar')).toBe('closed');
    localStore.set('sidebar', 'open', 'annotatehq-sidebar');
    expect(localStorage.getItem('annotatehq-sidebar')).toBeNull();
    expect(localStore.get('sidebar', 'annotatehq-sidebar')).toBe('open');
  });

  it('tells storage that can be read but not written', () => {
    expect(localStore.writable()).toBe(true);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect(localStore.available()).toBe(true);
    expect(localStore.writable()).toBe(false);
  });

  it('leaves no trace of checking whether it can write', () => {
    localStore.writable();
    expect(localStorage.length).toBe(0);
  });

  it('neither throws nor keeps anything where storage is refused', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect(localStore.available()).toBe(false);
    expect(localStore.writable()).toBe(false);
    expect(localStore.get('sidebar')).toBeNull();
    expect(() => localStore.set('sidebar', 'open')).not.toThrow();
    expect(() => localStore.remove('sidebar')).not.toThrow();
  });
});
