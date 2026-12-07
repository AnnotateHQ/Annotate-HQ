import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ReviewPanel from './ReviewPanel';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import { useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import type { Review } from '../../types';
import { flushPending } from '@/test/render';

const { listReviews, addComment, createReview, deleteReview } = vi.hoisted(() => ({
  listReviews: vi.fn(),
  addComment: vi.fn(),
  createReview: vi.fn(),
  deleteReview: vi.fn(),
}));
vi.mock('../../api/reviews', () => ({
  listReviews: (...a: unknown[]) => listReviews(...a),
  addComment: (...a: unknown[]) => addComment(...a),
  createReview: (...a: unknown[]) => createReview(...a),
  resolveReview: vi.fn(),
  deleteReview: (...a: unknown[]) => deleteReview(...a),
}));

const issue: Review = {
  id: 'r1',
  sample_id: 's1',
  frame_number: 12,
  region: null,
  created_by_id: 'rev',
  created_by_name: 'Rita',
  resolved: false,
  resolved_by_id: null,
  comments: [
    {
      id: 'c1',
      review_id: 'r1',
      user_id: 'rev',
      user_name: 'Rita',
      text: 'The car is cut off',
      created_at: '2026-10-10T10:00:00Z',
    },
  ],
  created_at: '2026-10-10T10:00:00Z',
};

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ReviewPanel sampleId="s1" canResolveAny={false} />
    </QueryClientProvider>,
  );
}

const toasts = () => useToastStore.getState().toasts.map((t) => t.message);

async function reply(text: string) {
  fireEvent.click(await screen.findByText('The car is cut off'));
  fireEvent.change(screen.getByLabelText('Add comment'), { target: { value: text } });
  fireEvent.click(screen.getByLabelText('Send comment'));
}

describe('ReviewPanel replies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.setState({ toasts: [] });
    useAuthStore.setState({ user: { id: 'ann' } as never });
  });

  // The issue was deleted by its author in another tab. The reply fails with a
  // message explaining this, and the issue leaves the list.
  it('says an issue deleted meanwhile is gone, and takes it off the list', async () => {
    listReviews.mockResolvedValueOnce([issue]).mockResolvedValue([]);
    addComment.mockRejectedValue({
      response: { status: 404, data: { detail: 'Issue not found' } },
    });
    renderPanel();
    await reply('Fixed it');
    await waitFor(() =>
      expect(toasts()).toContain(
        'This issue was deleted meanwhile, so your comment was not added.',
      ),
    );
    await waitFor(() => expect(screen.queryByText('The car is cut off')).not.toBeInTheDocument());
    expect(listReviews).toHaveBeenCalledTimes(2);
  });

  it("shows the server's reason for any other refusal", async () => {
    listReviews.mockResolvedValue([issue]);
    addComment.mockRejectedValue({
      response: { status: 422, data: { detail: 'Comment text is too long' } },
    });
    renderPanel();
    await reply('x');
    await waitFor(() => expect(toasts()).toContain('Comment text is too long'));
    // The issue is still listed (an open issue shows its text twice, hence
    // getAllByText), and the typed reply is kept.
    expect(screen.getAllByText('The car is cut off').length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Add comment')).toHaveValue('x');
  });
});

describe('ReviewPanel double submits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.setState({ toasts: [] });
    useAuthStore.setState({ user: { id: 'ann' } as never });
    listReviews.mockResolvedValue([issue]);
  });

  it('adds one comment for a double click on Send and for two Enters', async () => {
    let answer: (v: unknown) => void = () => {};
    addComment.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderPanel();
    fireEvent.click(await screen.findByText('The car is cut off'));
    const field = screen.getByLabelText('Add comment');
    fireEvent.change(field, { target: { value: 'Fixed' } });
    fireEvent.click(screen.getByLabelText('Send comment'));
    fireEvent.click(screen.getByLabelText('Send comment'));
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(addComment).toHaveBeenCalled());
    await flushPending();
    expect(addComment).toHaveBeenCalledTimes(1);
    answer({});
    await waitFor(() => expect(field).toHaveValue(''));
  });

  it('sends no comment for an Enter that confirms an input method word', async () => {
    renderPanel();
    fireEvent.click(await screen.findByText('The car is cut off'));
    const field = screen.getByLabelText('Add comment');
    fireEvent.change(field, { target: { value: 'Fixed' } });
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    await flushPending();
    expect(addComment).not.toHaveBeenCalled();
    expect(field).toHaveValue('Fixed');
  });

  it('creates one issue for a double click on Create', async () => {
    createReview.mockReturnValue(new Promise(() => {}));
    renderPanel();
    fireEvent.click(await screen.findByLabelText('New issue'));
    fireEvent.change(screen.getByPlaceholderText('Describe the issue…'), {
      target: { value: 'Wheel missing' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(createReview).toHaveBeenCalled());
    await flushPending();
    expect(createReview).toHaveBeenCalledTimes(1);
  });
});

describe('opening an issue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: { id: 'ann' } as never });
  });

  it('goes to the frame it is pinned to, and closing it stays there', async () => {
    const goToFrame = vi.fn();
    usePlaybackStore.setState({ goToFrame });
    listReviews.mockResolvedValue([issue]);
    renderPanel();
    expect(screen.getByText('Issues')).toBeInTheDocument();
    fireEvent.click(await screen.findByText('The car is cut off'));
    expect(goToFrame).toHaveBeenCalledWith(12);
    // The first match is the issue's heading; the second, its first comment.
    fireEvent.click(screen.getAllByText('The car is cut off')[0]!);
    expect(goToFrame).toHaveBeenCalledTimes(1);
  });
});

describe('deleting an issue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: { id: 'rev' } as never });
  });

  it('asks in the page first, and Cancel keeps it', async () => {
    listReviews.mockResolvedValue([issue]);
    deleteReview.mockResolvedValue(undefined);
    renderPanel();
    fireEvent.click(await screen.findByText('The car is cut off'));
    fireEvent.click(screen.getByRole('button', { name: /Delete/ }));
    expect(await screen.findByRole('dialog')).toHaveTextContent(
      'This deletes the issue and its comments.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(deleteReview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Delete/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(deleteReview).toHaveBeenCalledWith('r1', expect.anything()));
  });
});

// A click on an issue's region on the canvas opens that issue here, whether the list is already
// shown or opens because of the click.
describe('an issue clicked on the canvas', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: { id: 'ann' } as never });
    listReviews.mockResolvedValue([issue]);
  });

  it('opens in the list already shown', async () => {
    renderPanel();
    await screen.findByText('The car is cut off');
    expect(screen.queryByLabelText('Add comment')).not.toBeInTheDocument();
    act(() => useEditorUIStore.setState({ selectedIssueId: 'r1' }));
    expect(screen.getByLabelText('Add comment')).toBeInTheDocument();
    expect(useEditorUIStore.getState().selectedIssueId).toBeNull();
  });

  it('opens in a list shown because of the click', async () => {
    useEditorUIStore.setState({ selectedIssueId: 'r1' });
    renderPanel();
    expect(await screen.findByLabelText('Add comment')).toBeInTheDocument();
    expect(useEditorUIStore.getState().selectedIssueId).toBeNull();
  });
});
