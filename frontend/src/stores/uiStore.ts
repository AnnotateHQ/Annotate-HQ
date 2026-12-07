import { create } from 'zustand';
import { localStore } from '@/lib/safeStorage';

/** Below Tailwind's md breakpoint, where the sidebar covers the page rather
 *  than sitting beside it. */
const NARROW_SCREEN = '(max-width: 767.98px)';
/** The key earlier versions used for the user's last choice, still read as a fallback. */
const LEGACY_SIDEBAR_KEY = 'annotatehq-sidebar';

export function isNarrowScreen(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.(NARROW_SCREEN).matches;
}

/**
 * Whether the sidebar starts open. It starts closed on a phone, where an open
 * sidebar covers the whole page. On a wider screen it starts as the user last
 * left it (open the first time).
 */
export function initialSidebarOpen(): boolean {
  if (isNarrowScreen()) return false;
  return localStore.get('sidebar', LEGACY_SIDEBAR_KEY) !== 'closed';
}

interface UiState {
  sidebarOpen: boolean;
  toggleSidebar: () => void;
  closeSidebar: () => void;
}

export const useUiStore = create<UiState>()((set, get) => ({
  sidebarOpen: initialSidebarOpen(),
  toggleSidebar: () => {
    const open = !get().sidebarOpen;
    set({ sidebarOpen: open });
    // Remembered on wide screens only: on a phone the sidebar is opened to pick
    // a page and closes again by itself.
    if (isNarrowScreen()) return;
    localStore.set('sidebar', open ? 'open' : 'closed', LEGACY_SIDEBAR_KEY);
  },
  closeSidebar: () => set({ sidebarOpen: false }),
}));
