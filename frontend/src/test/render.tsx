import type { ReactElement } from 'react';
import { act, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';

/** A query client for one test: it shares no cache with other tests, and a
 *  failed query is not retried, so failures show up in the test at once. */
export function testQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

/**
 * Renders `ui` with a fresh query client.
 *
 * When `path` is given, `ui` is rendered as the element of that route inside a
 * router opened at `at` (or at `path`), so a page can read its route params.
 * The query client is returned with the render result, so a test can inspect
 * its cache or invalidate queries.
 */
export function renderWithProviders(
  ui: ReactElement,
  {
    path,
    at,
    queryClient = testQueryClient(),
  }: { path?: string; at?: string; queryClient?: QueryClient } = {},
) {
  const tree =
    path !== undefined ? (
      <MemoryRouter initialEntries={[at ?? path]}>
        <Routes>
          <Route path={path} element={ui} />
        </Routes>
      </MemoryRouter>
    ) : (
      ui
    );
  return {
    ...render(<QueryClientProvider client={queryClient}>{tree}</QueryClientProvider>),
    queryClient,
  };
}

/**
 * Lets work the code under test has already started run to completion.
 *
 * Each round waits for pending promises, zero-delay timers and react-query's
 * notifications; ten rounds by default. Use it to check that something did NOT
 * happen, without waiting a fixed amount of time.
 */
export async function flushPending(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  }
}
