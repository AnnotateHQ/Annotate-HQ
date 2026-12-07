import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import IssueDialog from './IssueDialog';
import { useEditorUIStore } from '../../stores/editor';

const { createReview } = vi.hoisted(() => ({ createReview: vi.fn() }));
vi.mock('../../api/reviews', () => ({ createReview }));

describe('IssueDialog', () => {
  it('is a dialog named "New Issue" to assistive technology', () => {
    useEditorUIStore.setState({
      showIssueDialog: true,
      pendingIssueRegion: { x: 1, y: 2, width: 30, height: 40 },
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <IssueDialog sampleId="s-1" />
      </QueryClientProvider>,
    );
    expect(screen.getByRole('dialog', { name: 'New Issue' })).toBeInTheDocument();
  });

  it('stays open on an Escape that cancels an input method word', () => {
    useEditorUIStore.setState({
      showIssueDialog: true,
      pendingIssueRegion: { x: 1, y: 2, width: 30, height: 40 },
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <IssueDialog sampleId="s-1" />
      </QueryClientProvider>,
    );
    const box = screen.getByLabelText('Issue description');
    fireEvent.keyDown(box, { key: 'Escape', isComposing: true });
    expect(useEditorUIStore.getState().showIssueDialog).toBe(true);
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(useEditorUIStore.getState().showIssueDialog).toBe(false);
  });

  it('sends one issue for a double click on Submit', async () => {
    let answer: (v: unknown) => void = () => {};
    createReview.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    useEditorUIStore.setState({
      showIssueDialog: true,
      pendingIssueRegion: { x: 1, y: 2, width: 30, height: 40 },
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <IssueDialog sampleId="s-1" />
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByLabelText('Issue description'), {
      target: { value: 'The box misses the wheel' },
    });
    const submit = screen.getByRole('button', { name: 'Submit' });
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(createReview).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(createReview).toHaveBeenCalledTimes(1);
    answer({});
    await waitFor(() => expect(useEditorUIStore.getState().showIssueDialog).toBe(false));
  });
});
