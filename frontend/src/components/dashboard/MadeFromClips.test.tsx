import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';

const fetchDatasets = vi.fn();
vi.mock('@/api/datasets', () => ({ fetchDatasets: (ws: string) => fetchDatasets(ws) }));

import MadeFromClips from './MadeFromClips';
import type { MadeFrom } from '@/types';

const madeFrom: MadeFrom = {
  event: 'Smoke',
  fps: 25,
  width: 1920,
  height: 1080,
  parts: [
    { dataset_id: 'a', dataset_name: 'Case 1', first: 1200, last: 1229, at: 0, frames: 25 },
    { dataset_id: 'a', dataset_name: 'Case 1', first: 1300, last: 1300, at: 25, frames: 1 },
    { dataset_id: 'b', dataset_name: 'Case 2', first: 10, last: 34, at: 26, frames: 25 },
  ],
};

beforeEach(() => {
  fetchDatasets.mockResolvedValue([{ id: 'a' }, { id: 'b' }, { id: 'joined' }]);
});

describe('MadeFromClips', () => {
  it('lists each clip: its video and frames there, and its frames here', () => {
    renderWithProviders(<MadeFromClips orgSlug="acme" workspaceId="ws-1" madeFrom={madeFrom} />, {
      path: '/',
    });
    expect(
      screen.getByText(
        (_, el) =>
          el?.tagName === 'P' && el.textContent === 'Made from 3 clips of 2 videos, event Smoke',
      ),
    ).toHaveAttribute('title', '25 fps, 1920×1080');
    const rows = screen.getAllByRole('row').slice(1);
    expect(
      rows.map((r) =>
        within(r)
          .getAllByRole('cell')
          .map((c) => c.textContent),
      ),
    ).toEqual([
      ['Case 1', '1,200–1,229', '0–24'],
      ['Case 1', '1,300', '25'],
      ['Case 2', '10–34', '26–50'],
    ]);
    expect(within(rows[2]!).getByRole('link', { name: 'Case 2' })).toHaveAttribute(
      'href',
      '/org/acme/ws/ws-1/ds/b',
    );
  });

  it('names a video deleted since without a link to it', async () => {
    fetchDatasets.mockResolvedValue([{ id: 'a' }, { id: 'joined' }]);
    renderWithProviders(<MadeFromClips orgSlug="acme" workspaceId="ws-1" madeFrom={madeFrom} />, {
      path: '/',
    });
    expect(await screen.findByTitle('Deleted')).toHaveTextContent('Case 2');
    const rows = screen.getAllByRole('row').slice(1);
    expect(within(rows[2]!).queryByRole('link')).not.toBeInTheDocument();
    expect(within(rows[0]!).getByRole('link', { name: 'Case 1' })).toHaveAttribute(
      'href',
      '/org/acme/ws/ws-1/ds/a',
    );
  });
});
