import { useEffect, useState } from 'react';

/** Returns `value` once it has stopped changing for `delayMs`, so that a
 *  search box queries the server when typing pauses rather than at every key. */
export function useDebouncedValue<T>(value: T, delayMs = 300): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}
