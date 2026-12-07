import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ScanVolumeList from './ScanVolumeList';
import { useAnnotationStore, useEditorUIStore, useViewportStore } from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import type { EditorAnnotation } from '../../stores/editor/types';
import type { ScanMeta } from '../../types';

// Each computation of volumes, counted.
const { computations } = vi.hoisted(() => ({ computations: { n: 0 } }));
vi.mock('../../lib/scanMeasure', async (original) => {
  const actual = await original<typeof import('../../lib/scanMeasure')>();
  return {
    ...actual,
    labelVolumes: (...args: Parameters<typeof actual.labelVolumes>) => {
      computations.n++;
      return actual.labelVolumes(...args);
    },
  };
});

const meta = {
  version: 1,
  shape: [10, 100, 100],
  spacing: [1, 1, 3],
  origin: [0, 0, 0],
} as ScanMeta;

const mine: EditorAnnotation = {
  id: 'p1',
  labelId: 'l1',
  labelName: 'Liver',
  labelColor: '#f00',
  frameNumber: 3,
  type: 'polygon',
  geometry: [
    [10, 10],
    [40, 10],
    [40, 40],
  ],
  groupId: null,
  instanceId: null,
  source: 'manual',
  visible: true,
  createdById: 'u-me',
};

function renderList() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/editor/s-1']}>
        <Routes>
          <Route path="/editor/:sampleId" element={<ScanVolumeList meta={meta} />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ScanVolumeList', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u-me' } } as never);
    useViewportStore.setState({ videoSize: { width: 100, height: 100 } });
    useEditorUIStore.setState({ hiddenAnnotatorIds: new Set() });
    useAnnotationStore.setState({ annotations: [mine], finalLayer: false, finalFrozen: false });
  });

  // Another annotator's shape and a final-set shape on the same scan.
  const others: EditorAnnotation[] = [
    { ...mine, id: 'p2', labelId: 'l2', labelName: 'Spleen', createdById: 'u-b' },
    { ...mine, id: 'f1', labelId: 'l3', labelName: 'Kidney', createdById: 'u-r', isFinal: true },
  ];

  it("lists each label's volume and nothing else", () => {
    renderList();
    const list = screen.getByRole('list', { name: 'Volumes' });
    expect(list).toHaveTextContent(/Liver/);
    expect(list).toHaveTextContent(/mL/);
    expect(screen.queryByText(/voxel/i)).not.toBeInTheDocument();
  });

  it("counts only the user's own shapes, not other annotators' or the final set", () => {
    useAnnotationStore.setState({ annotations: [mine, ...others] });
    renderList();
    const lists = screen.getAllByRole('list');
    expect(lists).toHaveLength(1);
    expect(lists[0]).toHaveTextContent(/Liver/);
    expect(lists[0]).not.toHaveTextContent(/Spleen|Kidney/);
  });

  it('shows nothing to a reviewer until they have the final set, then only the final set', () => {
    useAuthStore.setState({ user: { id: 'u-r' } } as never);
    useAnnotationStore.setState({ annotations: [mine, ...others] });
    renderList();
    expect(screen.queryByText('Volumes')).toBeNull();
    act(() => useAnnotationStore.setState({ finalLayer: true }));
    const list = screen.getByRole('list', { name: 'Volumes' });
    expect(list).toHaveTextContent(/Kidney/);
    expect(list).not.toHaveTextContent(/Liver|Spleen/);
  });

  it("shows the final set's volumes on an approved sample, own shapes if it has none", () => {
    useAuthStore.setState({ user: { id: 'u-r' } } as never);
    useAnnotationStore.setState({ annotations: [mine, ...others], finalFrozen: true });
    renderList();
    const list = screen.getByRole('list', { name: 'Volumes' });
    expect(list).toHaveTextContent(/Kidney/);
    expect(list).not.toHaveTextContent(/Liver|Spleen/);
    // An annotator, who never gets the final set's rows: their own shapes.
    act(() => {
      useAuthStore.setState({ user: { id: 'u-me' } } as never);
      useAnnotationStore.setState({ annotations: [mine, others[0]!] });
    });
    expect(screen.getByRole('list', { name: 'Volumes' })).toHaveTextContent(/Liver/);
    expect(screen.getByRole('list', { name: 'Volumes' })).not.toHaveTextContent(/Spleen/);
  });

  it('computes again only the volume whose shapes changed', () => {
    // Its own scan, so nothing is kept from the other tests.
    const scan = { ...meta } as ScanMeta;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/editor/s-1']}>
          <Routes>
            <Route path="/editor/:sampleId" element={<ScanVolumeList meta={scan} />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    computations.n = 0;
    const add = (a: EditorAnnotation) =>
      act(() => useAnnotationStore.setState((s) => ({ annotations: [...s.annotations, a] })));
    // A slice mark and a text: no volume to compute again.
    add({ ...mine, id: 't1', type: 'tag', geometry: [], frameStart: 2, frameEnd: 4 });
    add({ ...mine, id: 'x1', type: 'text', geometry: [] });
    expect(computations.n).toBe(0);
    // A shape of another label: that label's volume only.
    add({ ...mine, id: 'p3', labelId: 'l2', labelName: 'Spleen' });
    expect(computations.n).toBe(1);
    const list = screen.getByRole('list', { name: 'Volumes' });
    expect(list).toHaveTextContent(/Liver/);
    expect(list).toHaveTextContent(/Spleen/);
    // A second Liver shape: the Liver volume again.
    add({ ...mine, id: 'p4', frameNumber: 4 });
    expect(computations.n).toBe(2);
    expect(screen.getByRole('list', { name: 'Volumes' })).toHaveTextContent(/2 slices/);
  });

  it("counts no saved shape as the user's while nobody is signed in (a session that ended)", () => {
    useAuthStore.setState({ user: null } as never);
    renderList();
    expect(screen.queryByText('Volumes')).toBeNull();
  });
});
