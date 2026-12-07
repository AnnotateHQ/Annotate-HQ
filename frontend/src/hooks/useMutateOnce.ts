import { useCallback, useRef } from 'react';
import type { UseMutationResult } from '@tanstack/react-query';

/**
 * Wraps a mutation's `mutate` so that only one call runs at a time.
 *
 * The guard is set on the click itself, before the button can re-render as
 * disabled, so a double click sends one request instead of two (which would
 * create the same record twice, or show a second error a moment later).
 */
export function useMutateOnce<TData, TError, TVariables, TContext>(
  mutation: UseMutationResult<TData, TError, TVariables, TContext>,
): (variables: TVariables) => void {
  const sending = useRef(false);
  const { mutate } = mutation;
  return useCallback(
    (variables: TVariables) => {
      if (sending.current) return;
      sending.current = true;
      mutate(variables, {
        onSettled: () => {
          sending.current = false;
        },
      });
    },
    [mutate],
  );
}
