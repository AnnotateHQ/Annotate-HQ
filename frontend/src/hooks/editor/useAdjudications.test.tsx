import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useAdjudications } from './useAdjudications';
import { useAnnotationStore } from '@/stores/editor';
import type { Adjudication } from '@/api/adjudications';
import type { EditorAnnotation } from '@/stores/editor/types';

/**
 * How the review panel decides what to show against another user's annotation.
 *
 * The two halves deliberately come from different places. A rejection is a
 * recorded verdict fetched from the server, but a correction is not recorded
 * anywhere: it exists exactly when one of the reviewer's annotations points
 * back at the original. Reading corrections from the annotations rather than
 * from verdicts makes the badge appear as soon as a reviewer reshapes
 * something, before anything is saved, and means the annotations and the
 * verdicts can never disagree about whether a correction exists.
 */

const { listMock, withdrawMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
  withdrawMock: vi.fn(),
}));
vi.mock('@/api/adjudications', () => ({
  listAdjudications: listMock,
  withdrawAdjudication: withdrawMock,
}));

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

function annotation(over: Partial<EditorAnnotation> = {}): EditorAnnotation {
  return {
    id: 'a1',
    labelId: 'l1',
    labelName: 'Tool',
    labelColor: '#f00',
    frameNumber: 0,
    type: 'polygon',
    geometry: [],
    source: 'manual',
    createdById: 'other-user',
    visible: true,
    ...over,
  };
}

function rejection(over: Partial<Adjudication> = {}): Adjudication {
  return {
    id: 'adj1',
    annotation_id: 'a1',
    reviewer_id: 'rev',
    reviewer_name: 'Rev',
    verdict: 'rejected',
    note: null,
    correction_id: null,
    created_at: '2026-01-01T00:00:00Z',
    ...over,
  };
}

function setAnnotations(list: EditorAnnotation[]) {
  useAnnotationStore.setState({ annotations: list });
}

describe('useAdjudications', () => {
  beforeEach(() => {
    listMock.mockReset().mockResolvedValue([]);
    withdrawMock.mockReset().mockResolvedValue(undefined);
    setAnnotations([]);
  });

  // ── Corrections are derived, not fetched ──

  it('reports a correction the moment one exists locally', () => {
    // No server round trip: a reviewer who has just reshaped a shape should see
    // it marked immediately, while their correction is still unsaved.
    setAnnotations([annotation(), annotation({ id: 'mine', adjudicatesId: 'a1' })]);
    const { result } = renderHook(() => useAdjudications('s1', true), { wrapper });
    expect(result.current.isCorrected('a1')).toBe(true);
  });

  it('reports no correction for an untouched annotation', () => {
    setAnnotations([annotation()]);
    const { result } = renderHook(() => useAdjudications('s1', true), { wrapper });
    expect(result.current.isCorrected('a1')).toBe(false);
  });

  it('follows the annotations when a correction is undone', () => {
    setAnnotations([annotation(), annotation({ id: 'mine', adjudicatesId: 'a1' })]);
    const { result } = renderHook(() => useAdjudications('s1', true), { wrapper });
    expect(result.current.isCorrected('a1')).toBe(true);

    // Deleting your own correction is ordinary editing; the badge must follow.
    act(() => setAnnotations([annotation()]));
    expect(result.current.isCorrected('a1')).toBe(false);
  });

  it('keeps corrections attached to the annotation they correct', () => {
    setAnnotations([
      annotation({ id: 'a1' }),
      annotation({ id: 'a2' }),
      annotation({ id: 'mine', adjudicatesId: 'a2' }),
    ]);
    const { result } = renderHook(() => useAdjudications('s1', true), { wrapper });
    expect(result.current.isCorrected('a2')).toBe(true);
    expect(result.current.isCorrected('a1')).toBe(false);
  });

  // ── Verdicts come from the server ──

  it('exposes a recorded rejection against its annotation', async () => {
    listMock.mockResolvedValue([rejection({ note: 'Wrong structure' })]);
    const { result } = renderHook(() => useAdjudications('s1', true), { wrapper });
    await waitFor(() => expect(result.current.verdictFor('a1')).toBeDefined());
    expect(result.current.verdictFor('a1')?.note).toBe('Wrong structure');
    expect(result.current.verdictFor('somewhere-else')).toBeUndefined();
  });

  it('asks for nothing when the caller may not see verdicts', () => {
    // Annotators work blind (they do not see other people's verdicts) and the
    // endpoint answers 403 for them, so the panel passes enabled=false instead of
    // sending a request that will be refused.
    renderHook(() => useAdjudications('s1', false), { wrapper });
    expect(listMock).not.toHaveBeenCalled();
  });

  it('asks for nothing without a sample', () => {
    renderHook(() => useAdjudications(undefined, true), { wrapper });
    expect(listMock).not.toHaveBeenCalled();
  });

  it('survives a refused verdict list without throwing', async () => {
    // A 403 is an expected answer, not an error: the editor must still work for
    // a user who is not a reviewer.
    listMock.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }));
    const { result } = renderHook(() => useAdjudications('s1', true), { wrapper });
    await waitFor(() => expect(result.current.verdictFor('a1')).toBeUndefined());
    expect(result.current.isCorrected('a1')).toBe(false);
  });

  // ── Withdrawing ──

  it('withdraws by verdict id, not by annotation', async () => {
    const verdict = rejection({ id: 'adj-7' });
    const { result } = renderHook(() => useAdjudications('s1', true), { wrapper });
    act(() => result.current.withdraw(verdict));
    await waitFor(() => expect(withdrawMock).toHaveBeenCalledWith('adj-7'));
  });

  it('refetches after a withdrawal so the panel reflects the server', async () => {
    const { result } = renderHook(() => useAdjudications('s1', true), { wrapper });
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(1));
    act(() => result.current.withdraw(rejection()));
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
  });

  it('reports itself busy only while a withdrawal is in flight', async () => {
    let release: (v: unknown) => void = () => {};
    withdrawMock.mockReturnValue(
      new Promise((res) => {
        release = res;
      }),
    );
    const { result } = renderHook(() => useAdjudications('s1', true), { wrapper });
    expect(result.current.busy).toBe(false);

    act(() => result.current.withdraw(rejection()));
    await waitFor(() => expect(result.current.busy).toBe(true));

    await act(async () => {
      release(undefined);
    });
    await waitFor(() => expect(result.current.busy).toBe(false));
  });

  it('does not leave the panel stuck busy when a withdrawal fails', async () => {
    withdrawMock.mockRejectedValue(new Error('network died'));
    const { result } = renderHook(() => useAdjudications('s1', true), { wrapper });
    act(() => result.current.withdraw(rejection()));
    await waitFor(() => expect(result.current.busy).toBe(false));
  });
});
