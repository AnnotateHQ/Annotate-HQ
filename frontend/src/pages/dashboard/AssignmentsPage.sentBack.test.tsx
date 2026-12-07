import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AssignmentsPage from './AssignmentsPage';
import { useAuthStore } from '@/stores/authStore';
import type { EnrichedSample } from '@/types';

const { mockSamples, mockOrgs } = vi.hoisted(() => ({
  mockSamples: vi.fn(),
  mockOrgs: vi.fn(),
}));
vi.mock('@/api/samples', () => ({ fetchMyEnrichedSamples: mockSamples }));
vi.mock('@/api/organizations', () => ({ fetchOrganizations: mockOrgs }));

function sample(over: Partial<EnrichedSample>): EnrichedSample {
  return {
    id: 's0',
    dataset_id: 'd1',
    name: 'Sample',
    sample_type: 'full_video',
    start_frame: 0,
    end_frame: null,
    keyframes: null,
    status: 'in_progress',
    assigned_to_id: null,
    reviewer_id: null,
    time_spent_seconds: 0,
    last_frame: 0,
    created_at: '2026-01-01T00:00:00Z',
    annotation_counts: {},
    issue_count: 0,
    assignments: [{ user_id: 'me', role: 'annotator', completed_at: null }],
    dataset_name: 'Suture A',
    workspace_id: 'ws1',
    workspace_name: 'Main WS',
    organization_id: 'o1',
    organization_slug: 'org-a',
    participants: [],
    my_roles: ['annotator'],
    ...over,
  } as EnrichedSample;
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <AssignmentsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** A reviewer's Request Changes is the only reason a finished sample comes
 *  back to an annotator's list, so the row shows it. */
describe('My Assignments, a sample sent back', () => {
  beforeEach(() => {
    localStorage.clear();
    useAuthStore.setState({ user: { id: 'me' } as never });
    mockOrgs.mockResolvedValue([{ id: 'o1', slug: 'org-a', name: 'Org Alpha' }]);
  });

  it("is marked on its annotator's row, and not on others", async () => {
    const sentBack = { at: '2026-10-10T14:05:00Z', by_name: 'Rita' };
    mockSamples.mockResolvedValue([
      sample({ id: 's1', name: 'Clip Back', sent_back: sentBack }),
      sample({ id: 's2', name: 'Clip Plain' }),
      sample({
        id: 's3',
        name: 'Clip Reviewed',
        sent_back: sentBack,
        my_roles: ['reviewer'],
        assignments: [{ user_id: 'me', role: 'reviewer' }],
      }),
    ]);
    renderPage();
    // A search opens every group.
    fireEvent.change(await screen.findByLabelText('Search samples, datasets, workspaces'), {
      target: { value: 'Clip' },
    });
    expect(await screen.findByText('Clip Back')).toBeInTheDocument();
    const marks = screen.getAllByText('Sent back');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveAttribute('title', expect.stringMatching(/by Rita on /));
  });
});
