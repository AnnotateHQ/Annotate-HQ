import { describe, expect, it, vi } from 'vitest';
import { createElement, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useMutation } from '@tanstack/react-query';
import { useMutateOnce } from './useMutateOnce';

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: new QueryClient() }, children);
}

describe('useMutateOnce', () => {
  it('sends one request for a double click, and takes the next click once it is done', async () => {
    let finish: () => void = () => {};
    const send = vi.fn((_name: string) => new Promise<void>((resolve) => (finish = resolve)));
    const { result } = renderHook(
      () => {
        const mutation = useMutation({ mutationFn: send });
        return { mutation, once: useMutateOnce(mutation) };
      },
      { wrapper },
    );

    act(() => {
      result.current.once('a');
      result.current.once('a');
    });
    await waitFor(() => expect(result.current.mutation.isPending).toBe(true));
    await waitFor(() => expect(send).toHaveBeenCalled());
    expect(send).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    await waitFor(() => expect(result.current.mutation.isSuccess).toBe(true));
    act(() => result.current.once('b'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenLastCalledWith('b', expect.anything());
  });
});
