import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Sample } from '@/types';

const { get, put } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('./client', () => ({ default: { get, put } }));

import { fetchMyEnrichedSamples, fetchSamples, setSampleAssignments } from './samples';

const sample = (id: string) => ({ id, name: id }) as Sample;
const page = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => sample(`s${from + i}`));

beforeEach(() => {
  get.mockReset();
  put.mockReset();
});

/**
 * The server returns at most one page of samples per request, so the list is
 * fetched page by page until a page comes back short. Otherwise a large
 * dataset would miss its oldest samples in the table, the counts and the
 * statistics.
 */
describe('fetchSamples', () => {
  it('sends one request when the first page is not full', async () => {
    get.mockResolvedValueOnce({ data: page(0, 3) });
    const out = await fetchSamples('d1');
    expect(out.map((s) => s.id)).toEqual(['s0', 's1', 's2']);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/samples', {
      params: { dataset_id: 'd1', skip: 0, limit: 1000 },
    });
  });

  it('pages through a dataset of more than one page', async () => {
    get
      .mockResolvedValueOnce({ data: page(0, 1000) })
      .mockResolvedValueOnce({ data: page(1000, 1000) })
      .mockResolvedValueOnce({ data: page(2000, 5) });
    const out = await fetchSamples('d1');
    expect(out).toHaveLength(2005);
    expect(get.mock.calls.map((c) => c[1].params.skip)).toEqual([0, 1000, 2000]);
  });

  it('requests one more page when the last one was exactly full', async () => {
    get.mockResolvedValueOnce({ data: page(0, 1000) }).mockResolvedValueOnce({ data: [] });
    expect(await fetchSamples('d1')).toHaveLength(1000);
    expect(get).toHaveBeenCalledTimes(2);
  });

  // A sample created between two requests shifts the next page by one, so its
  // first row repeats the previous page's last row; that sample is kept once.
  it('keeps a sample that appears on two pages only once', async () => {
    get
      .mockResolvedValueOnce({ data: page(0, 1000) })
      .mockResolvedValueOnce({ data: [sample('s999'), sample('s1000')] });
    const out = await fetchSamples('d1');
    expect(out).toHaveLength(1001);
    expect(out.filter((s) => s.id === 's999')).toHaveLength(1);
  });
});

/**
 * My Assignments made one request, and the server returns at most 2,000
 * samples per request: someone assigned more never saw their oldest samples,
 * and the page's counts were short.
 */
describe('fetchMyEnrichedSamples', () => {
  it('pages through more than one page of assigned samples', async () => {
    get
      .mockResolvedValueOnce({ data: page(0, 1000) })
      .mockResolvedValueOnce({ data: page(1000, 1000) })
      .mockResolvedValueOnce({ data: page(2000, 103) });
    const out = await fetchMyEnrichedSamples();
    expect(out).toHaveLength(2103);
    expect(get.mock.calls.map((c) => [c[0], c[1].params])).toEqual([
      ['/samples/mine/enriched', { skip: 0, limit: 1000 }],
      ['/samples/mine/enriched', { skip: 1000, limit: 1000 }],
      ['/samples/mine/enriched', { skip: 2000, limit: 1000 }],
    ]);
  });

  it('sends one request when the first page is not full', async () => {
    get.mockResolvedValueOnce({ data: page(0, 3) });
    expect(await fetchMyEnrichedSamples()).toHaveLength(3);
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('setSampleAssignments', () => {
  it('sends only the role given, with the roster the page saw', async () => {
    put.mockResolvedValueOnce({ data: sample('s1') });
    await setSampleAssignments('s1', {
      reviewer_ids: ['r2'],
      based_on: { annotator_ids: ['a1'], reviewer_ids: [] },
    });
    expect(put).toHaveBeenCalledWith('/samples/s1/assignments', {
      reviewer_ids: ['r2'],
      based_on: { annotator_ids: ['a1'], reviewer_ids: [] },
    });
  });
});
