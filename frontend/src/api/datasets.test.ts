import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Dataset } from '@/types';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('./client', () => ({ default: { get } }));

import { fetchDatasets } from './datasets';

const dataset = (id: string) => ({ id, name: id }) as Dataset;
const page = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => dataset(`d${from + i}`));

beforeEach(() => {
  get.mockReset();
});

/**
 * The server returns one page of datasets per request (200 unless told how
 * many), so the list is fetched page by page until a page comes back short.
 * Otherwise a workspace of 205 datasets would miss its 5 oldest.
 */
describe('fetchDatasets', () => {
  it('sends one request when the first page is not full', async () => {
    get.mockResolvedValueOnce({ data: page(0, 205) });
    const out = await fetchDatasets('w1');
    expect(out).toHaveLength(205);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/datasets', {
      params: { workspace_id: 'w1', skip: 0, limit: 1000 },
    });
  });

  it('pages through a workspace of more than one page', async () => {
    get
      .mockResolvedValueOnce({ data: page(0, 1000) })
      .mockResolvedValueOnce({ data: page(1000, 3) });
    const out = await fetchDatasets('w1');
    expect(out).toHaveLength(1003);
    expect(get.mock.calls.map((c) => c[1].params.skip)).toEqual([0, 1000]);
  });

  it('keeps a dataset that appears on two pages only once', async () => {
    get
      .mockResolvedValueOnce({ data: page(0, 1000) })
      .mockResolvedValueOnce({ data: [dataset('d999'), dataset('d1000')] });
    const out = await fetchDatasets('w1');
    expect(out).toHaveLength(1001);
    expect(out.filter((d) => d.id === 'd999')).toHaveLength(1);
  });
});
