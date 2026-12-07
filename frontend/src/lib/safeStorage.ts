/**
 * The browser's local and session storage as this app uses them: every key
 * starts with one prefix, and no read or write throws. A browser that refuses
 * storage (a private window, storage turned off, the quota full) returns null
 * on the reads it refuses and stores nothing, and the app works without the
 * stored values.
 */

/** The start of every key this app keeps in the browser. */
const STORAGE_PREFIX = 'annotatehq.';

interface SafeStorage {
  /** The full key of `name`, as storage events report it. */
  key(name: string): string;
  /** Whether storage can be read at all here. */
  available(): boolean;
  /** Whether a value can be stored here now. Storage can be readable but
   *  refuse writes: the quota is full, or a private window refuses them. */
  writable(): boolean;
  /** The value of `name`, else of `legacyKey` (an older key name for the same
   *  value), else null. */
  get(name: string, legacyKey?: string): string | null;
  /** Stores `value` under `name`, and removes `legacyKey` if given. */
  set(name: string, value: string, legacyKey?: string): void;
  remove(name: string, legacyKey?: string): void;
}

function storageArea(kind: 'local' | 'session'): Storage | null {
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

function safeStorage(kind: 'local' | 'session'): SafeStorage {
  const key = (name: string) => STORAGE_PREFIX + name;
  return {
    key,
    available() {
      try {
        const area = storageArea(kind);
        area?.getItem(key('probe'));
        return !!area;
      } catch {
        return false;
      }
    },
    writable() {
      try {
        const area = storageArea(kind);
        if (!area) return false;
        area.setItem(key('probe'), '1');
        area.removeItem(key('probe'));
        return true;
      } catch {
        return false;
      }
    },
    get(name, legacyKey) {
      try {
        const area = storageArea(kind);
        const value = area?.getItem(key(name)) ?? null;
        return value ?? (legacyKey ? (area?.getItem(legacyKey) ?? null) : null);
      } catch {
        return null;
      }
    },
    set(name, value, legacyKey) {
      try {
        const area = storageArea(kind);
        area?.setItem(key(name), value);
        if (legacyKey) area?.removeItem(legacyKey);
      } catch {
        // Storage refused: the value is not stored, which only loses a convenience.
      }
    },
    remove(name, legacyKey) {
      try {
        const area = storageArea(kind);
        area?.removeItem(key(name));
        if (legacyKey) area?.removeItem(legacyKey);
      } catch {
        // Nothing to remove from storage that cannot be reached.
      }
    },
  };
}

/** Stored in this browser, across tabs and visits. */
export const localStore = safeStorage('local');
/** Stored for this tab's session only. */
export const sessionStore = safeStorage('session');
