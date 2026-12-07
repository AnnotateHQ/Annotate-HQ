import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useSampleData } from './useSampleData';

vi.mock('@/api/samples', () => ({ fetchSample: () => new Promise(() => {}) }));
vi.mock('@/api/datasets', () => ({ fetchDataset: () => new Promise(() => {}) }));
vi.mock('@/api/labels', () => ({ fetchLabels: () => new Promise(() => {}) }));

describe('useSampleData', () => {
  // A new empty array on each render would make the save function and the
  // shortcut listener that depend on the labels be made again every time.
  it('gives the same empty labels on every render while they load', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result, rerender } = renderHook(() => useSampleData('s1'), { wrapper });
    const first = result.current.labels;
    rerender();
    expect(result.current.labels).toEqual([]);
    expect(result.current.labels).toBe(first);
  });
});
