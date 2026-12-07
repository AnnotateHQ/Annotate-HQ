import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import WorkspaceDetail from './WorkspaceDetail';
import type { WsStats } from './meta';

const ws = {
  workspace: { id: 'w1', name: 'Main WS', kind: 'video' },
  datasets: [],
  totalSamples: 0,
  approvedSamples: 0,
  totalTime: 0,
} as unknown as WsStats;

function show(inWorkspace?: boolean) {
  render(
    <MemoryRouter>
      <WorkspaceDetail
        workspaceStats={[ws]}
        members={[]}
        orgSlug="org"
        expandedWorkspaces={new Set()}
        expandedDatasets={new Set()}
        toggleWorkspace={() => {}}
        toggleDataset={() => {}}
        inWorkspace={inWorkspace}
      />
    </MemoryRouter>,
  );
}

describe('WorkspaceDetail', () => {
  it('is the workspace and dataset detail for an organization', () => {
    show();
    expect(screen.getByText('Workspace / Dataset Detail')).toBeVisible();
  });

  it('is the dataset detail inside a workspace', () => {
    show(true);
    expect(screen.getByText('Dataset Detail')).toBeVisible();
    expect(screen.queryByText(/Workspace \//)).toBeNull();
  });
});
