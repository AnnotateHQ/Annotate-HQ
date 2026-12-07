import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import BrowserNotice from './BrowserNotice';
import { isFirefox } from '@/lib/browserSupport';

const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0';
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const EDGE = `${CHROME} Edg/131.0.0.0`;
const SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
const TEXT = 'Firefox is not supported. Please use Edge, Chrome, or Safari.';

function as(userAgent: string) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
}

describe('isFirefox', () => {
  it('finds Firefox by "Firefox/" in the user agent', () => {
    expect(isFirefox(FIREFOX)).toBe(true);
    expect(isFirefox(CHROME)).toBe(false);
    expect(isFirefox(EDGE)).toBe(false);
    expect(isFirefox(SAFARI)).toBe(false);
  });
});

describe('BrowserNotice', () => {
  beforeEach(() => sessionStorage.clear());
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.classList.remove('top-notice');
  });

  it('says in Firefox that it is not supported, and what to use', () => {
    as(FIREFOX);
    render(<BrowserNotice />);
    expect(screen.getByRole('status')).toHaveTextContent(TEXT);
    // The pages that fill the window make room for it.
    expect(document.documentElement).toHaveClass('top-notice');
  });

  it('says nothing in Chrome, Edge or Safari', () => {
    for (const ua of [CHROME, EDGE, SAFARI]) {
      as(ua);
      const { unmount } = render(<BrowserNotice />);
      expect(screen.queryByText(TEXT)).not.toBeInTheDocument();
      expect(document.documentElement).not.toHaveClass('top-notice');
      unmount();
    }
  });

  it('can be closed, and stays closed for the session', () => {
    as(FIREFOX);
    const { unmount } = render(<BrowserNotice />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText(TEXT)).not.toBeInTheDocument();
    expect(document.documentElement).not.toHaveClass('top-notice');
    unmount();
    // Another page of the same session.
    render(<BrowserNotice />);
    expect(screen.queryByText(TEXT)).not.toBeInTheDocument();
  });

  it('still closes where the browser keeps nothing for the session', () => {
    as(FIREFOX);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    render(<BrowserNotice />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText(TEXT)).not.toBeInTheDocument();
  });
});
