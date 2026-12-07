import { describe, it, expect, afterEach, vi } from 'vitest';
import { initialSidebarOpen, useUiStore } from './uiStore';

function screenWidth(px: number) {
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: query.includes('max-width') && px < 768,
        media: query,
      }) as MediaQueryList,
  );
}

describe('the sidebar', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  // On a phone an open sidebar covers the whole page.
  it('starts closed on a phone', () => {
    screenWidth(375);
    expect(initialSidebarOpen()).toBe(false);
  });

  it('starts open on a wider screen, unless the person closed it last time', () => {
    screenWidth(1280);
    expect(initialSidebarOpen()).toBe(true);
    useUiStore.setState({ sidebarOpen: true });
    useUiStore.getState().toggleSidebar();
    expect(useUiStore.getState().sidebarOpen).toBe(false);
    expect(initialSidebarOpen()).toBe(false);
    useUiStore.getState().toggleSidebar();
    expect(initialSidebarOpen()).toBe(true);
  });

  it('does not remember a toggle made on a phone', () => {
    screenWidth(375);
    useUiStore.setState({ sidebarOpen: true });
    useUiStore.getState().toggleSidebar();
    screenWidth(1280);
    expect(initialSidebarOpen()).toBe(true);
  });
});
