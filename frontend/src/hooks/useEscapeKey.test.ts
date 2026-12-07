import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, fireEvent } from '@testing-library/react';
import { useEscapeKey } from './useEscapeKey';
import { useAuthStore } from '@/stores/authStore';

describe('useEscapeKey', () => {
  beforeEach(() => {
    useAuthStore.setState({ status: 'authenticated' });
  });

  it('closes on Escape, but not on an Escape that cancels an input method word', () => {
    const onEscape = vi.fn();
    renderHook(() => useEscapeKey(onEscape));
    fireEvent.keyDown(document.body, { key: 'Escape', isComposing: true });
    expect(onEscape).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});
