import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ScanMeasureList from './ScanMeasureList';
import { useEditorUIStore } from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';
import type { Measure } from '../../lib/scanMeasure';
import type { ScanMeta } from '../../types';

// The annotator names, asked for only when someone else's measurement is shown.
const { getAnnotators } = vi.hoisted(() => ({
  getAnnotators: vi.fn(async () => [{ id: 'u-ann', full_name: 'Ann One' }]),
}));
vi.mock('../../api/agreement', () => ({ getAnnotators }));

const meta = {
  version: 1,
  shape: [10, 100, 100],
  spacing: [1, 1, 3],
  origin: [0, 0, 0],
} as ScanMeta;

const mine: Measure = { id: 'm1', kind: 'length', z: 2, a: [0, 0], b: [30, 40] };
const theirs: Measure = {
  id: 'm2',
  kind: 'length',
  z: 4,
  a: [0, 0],
  b: [6, 8],
  createdById: 'u-ann',
};

function renderList() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/editor/s-1']}>
        <Routes>
          <Route path="/editor/:sampleId" element={<ScanMeasureList meta={meta} />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const rows = () =>
  within(screen.getByRole('list', { name: 'Measurements' })).getAllByRole('listitem');

describe('ScanMeasureList', () => {
  beforeEach(() => {
    getAnnotators.mockClear();
    useEditorUIStore.setState({ hiddenAnnotatorIds: new Set() });
    useScanStore.getState().loadMeasures('s-1', [mine, theirs], '[]');
  });

  it('names who made someone else’s measurement, and only the user’s own can be removed', async () => {
    renderList();
    expect(await screen.findByText(/Ann One/)).toBeInTheDocument();
    expect(rows()[0]).toHaveTextContent('Slice 3 50.0 mm');
    expect(rows()[1]).toHaveTextContent('Slice 5 10.0 mm · Ann One');
    expect(screen.getAllByRole('button', { name: 'Remove this measurement' })).toHaveLength(1);
    expect(getAnnotators).toHaveBeenCalledWith('s-1');
  });

  it('Clear all removes the user’s own and keeps the others’', () => {
    renderList();
    const clear = screen.getByRole('button', { name: /Clear all/ });
    expect(clear).toHaveAttribute('title', 'Removes your measurements');
    fireEvent.click(clear);
    expect(useScanStore.getState().measures).toEqual([theirs]);
    expect(screen.queryByRole('button', { name: /Clear all/ })).not.toBeInTheDocument();
  });

  it('leaves out the measurements of a hidden layer', () => {
    useEditorUIStore.setState({ hiddenAnnotatorIds: new Set(['u-ann']) });
    renderList();
    expect(rows()).toHaveLength(2); // the user's own, and Clear all
    expect(screen.queryByText(/Slice 5/)).not.toBeInTheDocument();
    expect(getAnnotators).not.toHaveBeenCalled();
  });

  it('asks for no names when only the user’s own are shown', () => {
    useScanStore.getState().loadMeasures('s-1', [mine], '[]');
    renderList();
    expect(screen.getByRole('button', { name: /Clear all/ })).not.toHaveAttribute('title');
    expect(getAnnotators).not.toHaveBeenCalled();
  });
});
