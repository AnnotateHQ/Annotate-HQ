import { describe, it, expect, vi, afterEach } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { sendKeepalive } from './keepalive';

describe('sendKeepalive', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useAuthStore.setState({ accessToken: null });
  });

  it('sends a keepalive request to the base given, with the current token', () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    useAuthStore.setState({ accessToken: 'tok' });
    sendKeepalive('/api', 'PUT', '/samples/s1/time', { time_spent_seconds: 4 });
    expect(fetchMock).toHaveBeenCalledWith('/api/samples/s1/time', {
      method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: '{"time_spent_seconds":4}',
      keepalive: true,
    });
  });

  it('sends no Authorization header when signed out, and no body when there is none', () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    sendKeepalive('/api/ai', 'POST', '/x');
    expect(fetchMock).toHaveBeenCalledWith('/api/ai/x', {
      method: 'POST',
      headers: {},
      body: undefined,
      keepalive: true,
    });
  });

  it('swallows a fetch that throws as the page goes away', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new TypeError('gone');
      }),
    );
    expect(() => sendKeepalive('/api', 'PUT', '/x', {})).not.toThrow();
  });
});
