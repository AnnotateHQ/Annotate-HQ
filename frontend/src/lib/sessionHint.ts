import { localStore } from './safeStorage';

/**
 * The stored flag saying a session is worth resuming (see stores/authStore.ts): its name and
 * its full key in the browser's storage. The end-to-end tests read the key from here, so they
 * set the same flag a real sign-in sets.
 */
export const SESSION_HINT_NAME = 'session';
export const SESSION_HINT_KEY = localStore.key(SESSION_HINT_NAME);
