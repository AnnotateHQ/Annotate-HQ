import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';

/**
 * The admin search. A long or malformed search gets a clear message instead of
 * the server's raw error or a script error, and while a new search loads, the
 * previous rows are not presented as its results.
 */

const { adminListUsers, adminListOrganizations, adminListFinetuneModels } = vi.hoisted(() => ({
  adminListUsers: vi.fn(),
  adminListOrganizations: vi.fn(),
  adminListFinetuneModels: vi.fn(),
}));
vi.mock('@/api/admin', () => ({
  ADMIN_PAGE_SIZE: 50,
  adminListUsers,
  adminListOrganizations,
  adminListFinetuneModels,
  adminTransferOwnership: vi.fn(),
}));
vi.mock('@/api/ai', () => ({ deleteFinetuneModel: vi.fn() }));

import AdminPage from './AdminPage';
import { renderWithProviders } from '../../test/render';
import { formatDate } from '../../lib/time';

const REVEAL_ON_TOUCH = '[@media(hover:none)]:opacity-100';

const ANN = {
  id: 'u-ann-0000000000',
  full_name: 'Ann Smith',
  email: 'ann@example.com',
  is_active: true,
  is_superuser: false,
  created_at: '2026-10-01T00:00:00Z',
};

function renderPage() {
  return renderWithProviders(<AdminPage />);
}

beforeEach(() => {
  adminListUsers.mockReset();
  adminListOrganizations.mockReset().mockResolvedValue({ items: [], total: 0 });
  adminListFinetuneModels.mockReset().mockResolvedValue([]);
});

describe('the admin search', () => {
  it('takes no more than the server does', async () => {
    adminListUsers.mockResolvedValue({ items: [ANN], total: 1 });
    renderPage();
    expect(screen.getByLabelText('Search by name or email')).toHaveAttribute('maxLength', '320');
  });

  it('does not show the previous rows as the answer while a new search loads', async () => {
    adminListUsers.mockResolvedValueOnce({ items: [ANN], total: 1 });
    renderPage();
    expect(await screen.findByText('Ann Smith')).toBeInTheDocument();
    let answer: (v: unknown) => void = () => {};
    adminListUsers.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.change(screen.getByLabelText('Search by name or email'), {
      target: { value: 'zed' },
    });
    expect(
      await screen.findByText('Loading the results… The rows below are the previous ones.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
    answer({ items: [], total: 0 });
    expect(await screen.findByText(/No user.s name or email contains/)).toBeInTheDocument();
    expect(screen.queryByText('Ann Smith')).not.toBeInTheDocument();
  });

  it('says plainly when a search fails, without the previous rows', async () => {
    adminListUsers.mockResolvedValueOnce({ items: [ANN], total: 1 });
    renderPage();
    expect(await screen.findByText('Ann Smith')).toBeInTheDocument();
    adminListUsers.mockRejectedValueOnce({ response: { status: 414 } });
    fireEvent.change(screen.getByLabelText('Search by name or email'), {
      target: { value: 'zed' },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This search could not be run: That was too long for the server to take. Shorten it and try again.',
    );
    expect(screen.queryByText('Ann Smith')).not.toBeInTheDocument();
  });

  it('drops a lone surrogate half from the search before sending it', async () => {
    adminListUsers.mockResolvedValue({ items: [], total: 0 });
    renderPage();
    fireEvent.change(screen.getByLabelText('Search by name or email'), {
      target: { value: 'an\uD83D' },
    });
    await waitFor(() => expect(adminListUsers).toHaveBeenLastCalledWith(0, 'an'));
  });
});

/**
 * A name of 200 characters without a space must not push the row's Edit,
 * Assign and Delete buttons off the right of the screen. Long names are
 * truncated with "..." and shown in full on hover.
 */
describe('long names', () => {
  const LONG = 'Outsider' + 'Q'.repeat(192);

  it('cuts a long user name and email in the users table', async () => {
    adminListUsers.mockResolvedValue({
      items: [{ ...ANN, full_name: LONG, email: 'q'.repeat(60) + '@example.com' }],
      total: 1,
    });
    renderPage();
    const name = await screen.findByText(LONG);
    expect(name).toHaveClass('truncate');
    expect(name).toHaveAttribute('title', LONG);
    expect(name.closest('td')).toHaveClass('max-w-0');
    expect(screen.getByText('q'.repeat(60) + '@example.com')).toHaveClass('truncate');
  });

  it('cuts a long organization name in the organizations table', async () => {
    adminListUsers.mockResolvedValue({ items: [], total: 0 });
    const ORG_NAME = 'Organisation' + 'W'.repeat(188);
    adminListOrganizations.mockResolvedValue({
      items: [
        {
          id: 'o1',
          slug: 'oss-accounts-long',
          name: ORG_NAME,
          description: null,
          logo_url: null,
          created_at: '2026-10-01T00:00:00Z',
          members: [],
        },
      ],
      total: 1,
    });
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: /Organizations/ }));
    const name = await screen.findByText(ORG_NAME);
    expect(name).toHaveClass('truncate');
    expect(name).toHaveAttribute('title', ORG_NAME);
    expect(name.closest('td')).toHaveClass('max-w-0');
  });
});

// Each organization row offers a transfer of ownership, so an organization
// whose owner has left can get a new one.
describe('the organizations tab', () => {
  it('offers to transfer ownership on each row', async () => {
    adminListUsers.mockResolvedValue({ items: [], total: 0 });
    adminListOrganizations.mockResolvedValue({
      items: [
        {
          id: 'o1',
          slug: 'lab',
          name: 'The Lab',
          description: null,
          logo_url: null,
          created_at: '2026-10-01T00:00:00Z',
          members: [
            { id: 'm2', user_id: 'u2', role: 'admin', full_name: 'Adam', email: 'a@example.com' },
          ],
        },
      ],
      total: 1,
    });
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: /Organizations/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Transfer ownership/ }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Transfer ownership: The Lab');
    expect(screen.getByText(/It has no owner now\./)).toBeInTheDocument();
  });

  // The row actions must be reachable without a mouse: on keyboard focus, and
  // on a touch screen, which has no hover.
  it('shows the row actions on keyboard focus and on a touch screen', async () => {
    adminListUsers.mockResolvedValue({ items: [ANN], total: 1 });
    adminListOrganizations.mockResolvedValue({
      items: [
        {
          id: 'o1',
          slug: 'lab',
          name: 'The Lab',
          description: null,
          logo_url: null,
          created_at: '2026-10-01T00:00:00Z',
          members: [],
        },
      ],
      total: 1,
    });
    renderPage();
    const edit = await screen.findByRole('button', { name: 'Edit' });
    expect(edit.parentElement).toHaveClass('focus-within:opacity-100', REVEAL_ON_TOUCH);
    fireEvent.click(screen.getByRole('tab', { name: /Organizations/ }));
    const del = await screen.findByRole('button', { name: /Delete/ });
    expect(del.parentElement).toHaveClass('focus-within:opacity-100', REVEAL_ON_TOUCH);
  });

  // When the row actions do not fit, the table scrolls sideways instead of
  // cutting them off.
  it('scrolls sideways when the row actions do not fit', async () => {
    adminListUsers.mockResolvedValue({ items: [], total: 0 });
    adminListOrganizations.mockResolvedValue({
      items: [
        {
          id: 'o1',
          slug: 'lab',
          name: 'The Lab',
          description: null,
          logo_url: null,
          created_at: '2026-10-01T00:00:00Z',
          members: [],
        },
      ],
      total: 1,
    });
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: /Organizations/ }));
    const del = await screen.findByRole('button', { name: /Delete/ });
    const box = del.closest('table')!.parentElement!;
    expect(box).toHaveClass('overflow-x-auto');
    expect(box).not.toHaveClass('overflow-hidden');
  });

  // In a narrow window (768 px wide) the actions show only their icons, with
  // the same accessible names, and the created date is left out, so the row
  // fits without scrolling.
  it('fits the row to a narrow window, the actions keeping their names', async () => {
    adminListUsers.mockResolvedValue({ items: [], total: 0 });
    adminListOrganizations.mockResolvedValue({
      items: [
        {
          id: 'o1',
          slug: 'lab',
          name: 'The Lab',
          description: null,
          logo_url: null,
          created_at: '2026-10-01T00:00:00Z',
          members: [],
        },
      ],
      total: 1,
    });
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: /Organizations/ }));
    const transfer = await screen.findByRole('button', { name: 'Transfer ownership' });
    const del = screen.getByRole('button', { name: 'Delete' });
    for (const [button, word] of [
      [transfer, 'Transfer ownership'],
      [del, 'Delete'],
    ] as const) {
      expect(within(button).getByText(word)).toHaveClass('hidden', 'lg:inline');
    }
    expect(screen.getByRole('columnheader', { name: 'Created' })).toHaveClass(
      'hidden',
      'lg:table-cell',
    );
    expect(screen.getByText(formatDate('2026-10-01T00:00:00Z')).closest('td')).toHaveClass(
      'hidden',
      'lg:table-cell',
    );
  });
});

describe('the fine-tuned models tab', () => {
  const trained = {
    model_id: 'm1',
    name: 'Hook model',
    label_name: 'Hook',
    workspace_id: 'w1',
    best_iou: 0.966,
    num_frames: 13,
    train_frames: 12,
    val_frames: 1,
  };
  const uploaded = {
    model_id: 'm2',
    name: 'Blob B',
    label_name: 'Blob',
    workspace_id: 'w1',
    num_frames: null,
    uploaded: true,
  };

  async function openModels() {
    adminListUsers.mockResolvedValue({ items: [], total: 0 });
    adminListFinetuneModels.mockResolvedValue([trained, uploaded]);
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: /Fine-tuned models/ }));
    return screen.findByText('Hook model');
  }

  it('counts the examples a model trained on, not the ones kept aside', async () => {
    const name = await openModels();
    expect(name.nextElementSibling).toHaveTextContent('Hook · IoU 0.966 · 12 training examples');
  });

  it('says an uploaded model was uploaded, without a count it does not have', async () => {
    await openModels();
    const line = screen.getByText('Blob B').nextElementSibling;
    expect(line).toHaveTextContent(/^Blob · uploaded$/);
  });

  // At 768 px the Delete button was cut off behind the table's edge.
  it('scrolls sideways when the Delete button does not fit', async () => {
    await openModels();
    const box = screen
      .getAllByRole('button', { name: 'Delete model' })[0]!
      .closest('table')!.parentElement!;
    expect(box).toHaveClass('overflow-x-auto');
    expect(box).not.toHaveClass('overflow-hidden');
  });
});
