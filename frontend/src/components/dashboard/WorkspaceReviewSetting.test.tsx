import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import WorkspaceReviewSetting from './WorkspaceReviewSetting';

const fetchWorkspace = vi.fn();
vi.mock('@/api/workspaces', () => ({
  fetchWorkspace: (id: string) => fetchWorkspace(id),
  updateWorkspace: vi.fn(),
}));

function show() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceReviewSetting workspaceId="ws1" />
    </QueryClientProvider>,
  );
}

// The rule text names the label kind the workspace uses: events in a video workspace, slice
// marks in a CT scans workspace.
describe('WorkspaceReviewSetting', () => {
  it('names events in the rule text of a video workspace', async () => {
    fetchWorkspace.mockResolvedValue({ id: 'ws1', kind: 'video', overlap_rule: 'majority' });
    show();
    expect(
      await screen.findByText(
        'Shapes and events are combined, keeping what more than half the annotators covered.',
      ),
    ).toBeInTheDocument();
  });

  it('names slice marks in the rule text of a CT scans workspace', async () => {
    fetchWorkspace.mockResolvedValue({ id: 'ws1', kind: 'ct', overlap_rule: 'union' });
    show();
    expect(
      await screen.findByText(
        'Shapes and slice marks are combined, keeping everything any annotator covered.',
      ),
    ).toBeInTheDocument();
  });
});
