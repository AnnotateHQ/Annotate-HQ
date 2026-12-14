import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import OrgSettingsPage from './OrgSettingsPage';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { flushPending, renderWithProviders } from '../../test/render';

const { api } = vi.hoisted(() => ({
  api: {
    fetchOrganization: vi.fn(),
    updateOrganization: vi.fn(),
    removeMember: vi.fn(),
    deleteOrganization: vi.fn(),
    addMember: vi.fn(),
    transferOwnership: vi.fn(),
    updateMemberRole: vi.fn(),
  },
}));
vi.mock('@/api/organizations', () => ({
  fetchOrganization: api.fetchOrganization,
  updateOrganization: api.updateOrganization,
  addMember: api.addMember,
  removeMember: api.removeMember,
  deleteOrganization: api.deleteOrganization,
  updateMemberRole: api.updateMemberRole,
  transferOwnership: api.transferOwnership,
}));

const ORG = {
  id: 'o1',
  slug: 'lab',
  name: 'Surgical Lab',
  description: 'Videos from the ward',
  logo_url: null,
  created_at: '2026-01-01T00:00:00Z',
  my_role: 'owner',
  members: [{ id: 'm1', user_id: 'u1', role: 'owner', full_name: 'Owner', email: 'o@example.com' }],
};

function renderPage() {
  return renderWithProviders(<OrgSettingsPage />, {
    path: '/org/:orgSlug/settings',
    at: '/org/lab/settings',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: 'u1', is_superuser: false } as never });
  api.fetchOrganization.mockResolvedValue(ORG);
  api.updateOrganization.mockResolvedValue(ORG);
});

async function openGeneralEdit() {
  renderPage();
  fireEvent.click(await screen.findByRole('tab', { name: /General/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
}

/**
 * Saving the General form sends only the field that changed, so a stale form
 * cannot undo a colleague's change to the other field.
 */
it('has its tabs in the order Members, General, Roles', async () => {
  renderPage();
  await screen.findByRole('tab', { name: /General/ });
  expect(screen.getAllByRole('tab').map((t) => t.textContent?.trim())).toEqual([
    'Members',
    'General',
    'Roles',
  ]);
});

describe('editing the organization', () => {
  it('sends only the description when only it changed', async () => {
    await openGeneralEdit();
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'New text' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateOrganization).toHaveBeenCalled());
    expect(api.updateOrganization).toHaveBeenCalledWith('lab', { description: 'New text' });
  });

  it('sends only the name when only it changed', async () => {
    await openGeneralEdit();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Surgery Lab ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateOrganization).toHaveBeenCalled());
    expect(api.updateOrganization).toHaveBeenCalledWith('lab', { name: 'Surgery Lab' });
  });

  // An emptied description is sent as an empty string, so it can be cleared.
  it('sends an emptied description as empty', async () => {
    await openGeneralEdit();
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateOrganization).toHaveBeenCalled());
    expect(api.updateOrganization).toHaveBeenCalledWith('lab', { description: '' });
  });

  it('sends nothing when nothing changed', async () => {
    await openGeneralEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(api.updateOrganization).not.toHaveBeenCalled();
  });

  it('will not save a name that shows nothing', async () => {
    await openGeneralEdit();
    fireEvent.change(screen.getByLabelText('Name'), {
      target: { value: ' ' + String.fromCharCode(0x200b) + ' ' },
    });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });
});

describe('an organization that cannot be opened', () => {
  // A problem page, not an empty settings page with 0 members.
  it.each([403, 404])('says so on a %s', async (status) => {
    api.fetchOrganization.mockRejectedValue({ response: { status } });
    renderPage();
    expect(
      await screen.findByText('This organization does not exist or you are not a member.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/: Settings/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add member/i })).not.toBeInTheDocument();
  });
});

describe('the danger zone', () => {
  // At 768 and 1024 px "Transfer ownership" broke onto two lines beside its description.
  it('keeps each button on one line', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: /General/ }));
    for (const name of ['Transfer ownership', 'Delete organization']) {
      expect(screen.getByRole('button', { name })).toHaveClass('whitespace-nowrap', 'shrink-0');
    }
  });
});

describe('deleting an organization whose name shows nothing', () => {
  it('asks for DELETE instead of the name', async () => {
    api.fetchOrganization.mockResolvedValue({ ...ORG, name: String.fromCharCode(0x200b) });
    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: /General/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete organization' }));
    const box = screen.getByLabelText(
      "This organization's name has no visible characters. Type DELETE to confirm",
    );
    fireEvent.change(box, { target: { value: 'DELETE' } });
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'pw' } });
    expect(screen.getByRole('button', { name: 'Delete forever' })).toBeEnabled();
  });
});

// An owner demoted while the page is open: when Remove is refused, the dialog
// closes, the organization is fetched again, and a plain message says the role
// changed (instead of "Insufficient permissions").
describe('a demoted owner removing a member', () => {
  it('closes the dialog, asks for the organization again and says the role changed', async () => {
    api.fetchOrganization.mockResolvedValue({
      ...ORG,
      members: [
        ...ORG.members,
        { id: 'm2', user_id: 'u2', role: 'annotator', full_name: 'Ann', email: 'a@example.com' },
      ],
    });
    api.removeMember.mockRejectedValue({
      response: {
        status: 403,
        data: { detail: 'Insufficient permissions', code: 'insufficient_role' },
      },
    });
    useToastStore.setState({ toasts: [] });
    renderPage();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Remove member' }))[0]!);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.fetchOrganization.mock.calls.length).toBeGreaterThan(1);
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      'Your role in this organization has changed, so you can no longer do this. The page now shows what you can do.',
    ]);
  });
});

// An owner demoted while Settings is open: when Delete organization is refused
// with "Only the owner can delete the organization", the dialog closes (with
// the typed password) and a plain message says the role changed.
describe('a demoted owner deleting the organization', () => {
  it('closes the dialog, asks for the organization again and says the role changed', async () => {
    api.deleteOrganization.mockRejectedValue({
      response: {
        status: 403,
        data: { detail: 'Only the owner can delete the organization', code: 'owner_only' },
      },
    });
    useToastStore.setState({ toasts: [] });
    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: /General/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete organization' }));
    fireEvent.change(screen.getByLabelText(/Type .* to confirm/), {
      target: { value: 'SURGICAL LAB' },
    });
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete forever' }));
    await waitFor(() => expect(screen.queryByLabelText('Your password')).not.toBeInTheDocument());
    expect(api.fetchOrganization.mock.calls.length).toBeGreaterThan(1);
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      'Your role in this organization has changed, so you can no longer do this. The page now shows what you can do.',
    ]);
  });

  it('keeps a wrong password its own message', async () => {
    api.deleteOrganization.mockRejectedValue({
      response: { status: 403, data: { detail: 'Incorrect password, deletion refused' } },
    });
    useToastStore.setState({ toasts: [] });
    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: /General/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete organization' }));
    fireEvent.change(screen.getByLabelText(/Type .* to confirm/), {
      target: { value: 'SURGICAL LAB' },
    });
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete forever' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
        'Incorrect password, deletion refused',
      ]),
    );
    expect(screen.getByLabelText('Your password')).toBeInTheDocument();
  });
});

// A double click on a confirm button sends the request once, not twice (which
// would also write two audit lines).
describe('confirming with a double click in Settings > General', () => {
  it('sends "Delete forever" once', async () => {
    api.deleteOrganization.mockReturnValue(new Promise(() => {}));
    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: /General/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete organization' }));
    fireEvent.change(screen.getByLabelText(/Type .* to confirm/), {
      target: { value: 'SURGICAL LAB' },
    });
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'pw' } });
    const send = screen.getByRole('button', { name: 'Delete forever' });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(api.deleteOrganization).toHaveBeenCalled());
    await flushPending();
    expect(api.deleteOrganization).toHaveBeenCalledTimes(1);
  });

  it('sends "Transfer ownership" once', async () => {
    api.fetchOrganization.mockResolvedValue({
      ...ORG,
      members: [
        ...ORG.members,
        { id: 'm2', user_id: 'u2', role: 'admin', full_name: 'Ann', email: 'a@example.com' },
      ],
    });
    api.transferOwnership.mockReturnValue(new Promise(() => {}));
    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: /General/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Transfer ownership' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('New owner'), { target: { value: 'm2' } });
    fireEvent.change(within(dialog).getByLabelText('Your password'), { target: { value: 'pw' } });
    const send = within(dialog).getByRole('button', { name: 'Transfer ownership' });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(api.transferOwnership).toHaveBeenCalled());
    await flushPending();
    expect(api.transferOwnership).toHaveBeenCalledTimes(1);
  });
});

// Two members with the same name are told apart by their email in the New
// owner list.
describe("the owner's Transfer ownership list", () => {
  it('tells two members of the same name apart by their email', async () => {
    api.fetchOrganization.mockResolvedValue({
      ...ORG,
      members: [
        ...ORG.members,
        {
          id: 'm2',
          user_id: 'u2',
          role: 'annotator',
          full_name: 'Sam Lee',
          email: 's1@example.com',
        },
        { id: 'm3', user_id: 'u3', role: 'manager', full_name: 'Sam Lee', email: 's2@example.com' },
      ],
    });
    renderPage();
    fireEvent.click(await screen.findByRole('tab', { name: /General/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Transfer ownership' }));
    const list = within(screen.getByRole('dialog')).getByLabelText<HTMLSelectElement>('New owner');
    expect(Array.from(list.options).map((o) => o.textContent)).toEqual([
      'Select a member…',
      'Sam Lee, s1@example.com (Annotator)',
      'Sam Lee, s2@example.com (Manager)',
    ]);
  });
});

// A quick double click on "Add member" sends it once. A second request would
// fail with "User is already a member", and that error would wait in the
// closed dialog and show the next time it opens.
describe('adding a member with a double click', () => {
  it('sends it once, and the next dialog opens clean', async () => {
    let answer: (v: unknown) => void = () => {};
    api.addMember.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    api.addMember.mockRejectedValue({
      response: { status: 400, data: { detail: 'User is already a member' } },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Add member/ }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Email address'), {
      target: { value: 'ann@example.com' },
    });
    const send = within(dialog).getByRole('button', { name: 'Add member' });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(api.addMember).toHaveBeenCalled());
    await flushPending();
    expect(api.addMember).toHaveBeenCalledTimes(1);
    answer({});
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Add member/ }));
    expect(screen.getByRole('dialog')).not.toHaveTextContent('already a member');
    expect(within(screen.getByRole('dialog')).getByLabelText('Email address')).toHaveValue('');
  });
});

// The dialog adds someone who already has an account and sends no invitation,
// so its words say add, not invite.
describe('the words of adding a member', () => {
  it('say add, never invite', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add member' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Add Member');
    expect(document.body).not.toHaveTextContent(/invite/i);
  });
});

// The reason a member could not be added is read out, as in the other dialogs.
describe('a member who cannot be added', () => {
  it('gives the reason as an alert', async () => {
    api.addMember.mockRejectedValue({
      response: {
        status: 429,
        data: { detail: 'Too many members added in the last minute. Try again in a minute.' },
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Add member/ }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Email address'), {
      target: { value: 'ann@example.com' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add member' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Too many members added');
  });
});

// Enter in the email field submits the dialog, like clicking the button.
describe('adding a member with Enter', () => {
  it('sends it from the email box', async () => {
    api.addMember.mockReturnValue(new Promise(() => {}));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Add member/ }));
    const box = within(screen.getByRole('dialog')).getByLabelText('Email address');
    fireEvent.change(box, { target: { value: 'ann@example.com' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(api.addMember).toHaveBeenCalledTimes(1));
  });
});

// A member name of 200 characters without a space must not push the role
// selectors and Remove buttons off the screen.
describe('a long member name', () => {
  it('is cut in the members table, so the roles and actions stay on screen', async () => {
    const LONG = 'Outsider' + 'Q'.repeat(192);
    api.fetchOrganization.mockResolvedValue({
      ...ORG,
      members: [
        ...ORG.members,
        { id: 'm2', user_id: 'u2', role: 'annotator', full_name: LONG, email: 'q@example.com' },
      ],
    });
    renderPage();
    const name = await screen.findByText(LONG);
    expect(name).toHaveClass('truncate');
    expect(name).toHaveAttribute('title', LONG);
    expect(name.closest('td')).toHaveClass('max-w-0');
  });
});

// The page decides whether a role change needs the password from its copy of the
// members, which may be out of date; the server's reply then asks for it.
describe('a role change the server says needs the password', () => {
  const PASSWORD_REQUIRED =
    'Giving someone the manager role requires your password. Confirmation refused.';
  beforeEach(() => {
    api.fetchOrganization.mockResolvedValue({
      ...ORG,
      members: [
        ...ORG.members,
        { id: 'm2', user_id: 'u2', role: 'admin', full_name: 'Ann', email: 'a@example.com' },
      ],
    });
    useToastStore.setState({ toasts: [] });
  });

  it('asks for the password when the reply says it is required', async () => {
    api.updateMemberRole.mockRejectedValue({
      response: { status: 403, data: { detail: PASSWORD_REQUIRED, code: 'password_required' } },
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Role of Ann'), {
      target: { value: 'manager' },
    });
    expect(await screen.findByRole('button', { name: 'Change role' })).toBeInTheDocument();
    expect(api.updateMemberRole).toHaveBeenCalledWith('lab', 'm2', 'manager', undefined);
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('shows the words of a refusal without that code', async () => {
    api.updateMemberRole.mockRejectedValue({
      response: { status: 403, data: { detail: PASSWORD_REQUIRED } },
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Role of Ann'), {
      target: { value: 'manager' },
    });
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([PASSWORD_REQUIRED]),
    );
    expect(screen.queryByRole('button', { name: 'Change role' })).not.toBeInTheDocument();
  });
});

// A refusal for a changed role is found by its code, whatever its words.
describe('a demoted member refused in other words', () => {
  it('still closes the dialog and says the role changed', async () => {
    api.fetchOrganization.mockResolvedValue({
      ...ORG,
      members: [
        ...ORG.members,
        { id: 'm2', user_id: 'u2', role: 'annotator', full_name: 'Ann', email: 'a@example.com' },
      ],
    });
    api.removeMember.mockRejectedValue({
      response: { status: 403, data: { detail: 'You were removed.', code: 'not_member' } },
    });
    useToastStore.setState({ toasts: [] });
    renderPage();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Remove member' }))[0]!);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      'Your role in this organization has changed, so you can no longer do this. The page now shows what you can do.',
    ]);
  });
});

// Remove must show without a mouse: on keyboard focus, and on a touch screen,
// which has no hover.
describe('the Remove member button', () => {
  it('shows on keyboard focus and on a touch screen', async () => {
    api.fetchOrganization.mockResolvedValue({
      ...ORG,
      members: [
        ...ORG.members,
        { id: 'm2', user_id: 'u2', role: 'annotator', full_name: 'Ann', email: 'a@example.com' },
      ],
    });
    renderPage();
    const remove = await screen.findByRole('button', { name: 'Remove member' });
    expect(remove).toHaveClass('focus-visible:opacity-100', '[@media(hover:none)]:opacity-100');
  });
});
