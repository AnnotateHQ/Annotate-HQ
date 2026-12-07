import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent } from '@testing-library/react';
import { useLocation } from 'react-router';
import ModelsPage from './ModelsPage';
import { useAuthStore } from '@/stores/authStore';
import { renderWithProviders } from '../../test/render';

const { api } = vi.hoisted(() => ({
  api: {
    fetchLabels: vi.fn(),
    fetchOrganization: vi.fn(),
    fetchOrganizations: vi.fn(),
    fetchWorkspace: vi.fn(),
    listFinetuneModels: vi.fn(),
    listDetectors: vi.fn(),
  },
}));
vi.mock('../../api/labels', () => ({ fetchLabels: api.fetchLabels }));
vi.mock('@/api/organizations', () => ({
  fetchOrganization: api.fetchOrganization,
  fetchOrganizations: api.fetchOrganizations,
}));
vi.mock('@/api/workspaces', () => ({ fetchWorkspace: api.fetchWorkspace }));
vi.mock('../../api/ai', () => ({
  listFinetuneModels: api.listFinetuneModels,
  listDetectors: api.listDetectors,
}));
// The windows have their own tests; here only which one shows, and with which view. The count
// stands for what the window is doing, such as an upload under way.
vi.mock('@/components/dashboard/ShapeModels', async () => {
  const { useState } = await vi.importActual<typeof import('react')>('react');
  function ShapeModelsMock({ view, onView }: { view: string; onView: (v: string) => void }) {
    const [count, setCount] = useState(0);
    return (
      <div>
        <p>Shape models: {view}</p>
        <button onClick={() => onView('upload')}>Open upload</button>
        <button onClick={() => setCount(count + 1)}>Count {count}</button>
      </div>
    );
  }
  return { default: ShapeModelsMock };
});
vi.mock('@/components/dashboard/TrainingExportPanel', () => ({
  default: () => <p>Training export</p>,
}));

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

function renderPage(at = '/org/org-a/ws/ws1/models') {
  return renderWithProviders(
    <>
      <ModelsPage />
      <Where />
    </>,
    { path: '/org/:orgSlug/ws/:workspaceId/models/:section?/:view?', at },
  );
}

function asRole(role: string) {
  api.fetchOrganizations.mockResolvedValue([
    { id: 'o1', slug: 'org-a', name: 'Org A', my_role: role },
  ]);
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: 'u1', is_superuser: false } as never });
  api.fetchLabels.mockResolvedValue([]);
  api.fetchOrganization.mockResolvedValue({ id: 'o1', slug: 'org-a', name: 'Org A' });
  asRole('manager');
  api.fetchWorkspace.mockResolvedValue({ id: 'ws1', organization_id: 'o1', name: 'Main WS' });
  api.listFinetuneModels.mockResolvedValue([{ model_id: 'm1' }]);
  api.listDetectors.mockResolvedValue([{ model_id: 'd1' }]);
});

describe('ModelsPage', () => {
  it('has a tab for each kind of model, events and text to come', async () => {
    renderPage();
    expect(await screen.findByText('Shape models: in-use')).toBeInTheDocument();
    // The count is on the Shape tab; the page has no subtitle.
    expect(await screen.findByRole('tab', { name: /Shape\s*2/ })).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((t) => t.textContent?.trim())).toEqual([
      'Shape2',
      'EventTo come',
      'TextTo come',
      'Export for training',
    ]);
    fireEvent.click(screen.getByRole('tab', { name: /Event/ }));
    expect(await screen.findByText('Models that mark events along a video.')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/org/org-a/ws/ws1/models/events');
    fireEvent.click(screen.getByRole('tab', { name: /Text/ }));
    expect(
      await screen.findByText('Models for text labels, such as vision-language models.'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /Export for training/ }));
    expect(await screen.findByText('Training export')).toBeInTheDocument();
  });

  it('says slice marks along a scan in a CT workspace', async () => {
    api.fetchWorkspace.mockResolvedValue({
      id: 'ws1',
      organization_id: 'o1',
      name: 'Main WS',
      kind: 'ct',
    });
    renderPage('/org/org-a/ws/ws1/models/events');
    expect(
      await screen.findByText('Models that mark slice marks along a scan.'),
    ).toBeInTheDocument();
  });

  it('opens the window the link names, and changes the link with it', async () => {
    renderPage('/org/org-a/ws/ws1/models/shapes/train');
    expect(await screen.findByText('Shape models: train')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open upload' }));
    expect(await screen.findByText('Shape models: upload')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/org/org-a/ws/ws1/models/shapes/upload');
  });

  it('keeps the shape models, and what they are doing, on the other tabs', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Count 0' }));
    fireEvent.click(screen.getByRole('tab', { name: /Event/ }));
    expect(await screen.findByText('Models that mark events along a video.')).toBeInTheDocument();
    expect(screen.getByText(/Shape models:/)).not.toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: /Shape/ }));
    expect(await screen.findByRole('button', { name: 'Count 1' })).toBeVisible();
  });

  it('says the labels could not be loaded, and tries again on request', async () => {
    api.fetchLabels.mockRejectedValueOnce(new Error('down'));
    renderPage();
    expect(await screen.findByText(/The labels could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText(/Shape models:/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Shape models: in-use')).toBeInTheDocument();
  });

  it('opens shapes for a link it does not know', async () => {
    renderPage('/org/org-a/ws/ws1/models/nothing/else');
    expect(await screen.findByText('Shape models: in-use')).toBeInTheDocument();
  });

  it('keeps the export from an annotator', async () => {
    asRole('annotator');
    renderPage('/org/org-a/ws/ws1/models/export');
    expect(await screen.findByText('Shape models: in-use')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/org/org-a/ws/ws1/models/shapes');
    expect(screen.queryByRole('tab', { name: /Export for training/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Training export')).not.toBeInTheDocument();
  });
});
