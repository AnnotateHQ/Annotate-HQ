import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import WorkflowActions from './WorkflowActions';

const noop = () => {};

describe('WorkflowActions', () => {
  it('renders nothing when the user is neither annotator nor reviewer', () => {
    const { container } = render(
      <WorkflowActions
        status="pending"
        isAnnotator={false}
        isReviewer={false}
        pending={false}
        onTransition={noop}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('lets an annotator start a pending sample', () => {
    const onTransition = vi.fn();
    render(
      <WorkflowActions
        status="pending"
        isAnnotator
        isReviewer={false}
        pending={false}
        onTransition={onTransition}
      />,
    );
    fireEvent.click(screen.getByText('Start Working'));
    expect(onTransition).toHaveBeenCalledWith('in_progress');
  });

  it('lets an annotator mark an in-progress sample complete', () => {
    const onTransition = vi.fn();
    render(
      <WorkflowActions
        status="in_progress"
        isAnnotator
        isReviewer={false}
        pending={false}
        onTransition={onTransition}
      />,
    );
    fireEvent.click(screen.getByText('Mark Complete'));
    expect(onTransition).toHaveBeenCalledWith('completed');
  });

  // Moving a sample back to Pending would clear the other annotators' Mark
  // Complete, so annotators are not offered it (the server refuses it, and the
  // samples table does not offer it).
  it('never offers an annotator a way back to Pending', () => {
    for (const status of ['in_progress', 'completed'] as const) {
      const { unmount } = render(
        <WorkflowActions
          status={status}
          isAnnotator
          isReviewer={false}
          pending={false}
          onTransition={noop}
        />,
      );
      expect(screen.queryByRole('button', { name: /pending/i })).not.toBeInTheDocument();
      unmount();
    }
  });

  it('does not show annotator actions to a reviewer on a pending sample', () => {
    render(
      <WorkflowActions
        status="pending"
        isAnnotator={false}
        isReviewer
        pending={false}
        onTransition={noop}
      />,
    );
    expect(screen.queryByText('Start Working')).toBeNull();
  });

  it('offers a reviewer approve + request-changes during review', () => {
    const onTransition = vi.fn();
    render(
      <WorkflowActions
        status="review"
        isAnnotator={false}
        isReviewer
        pending={false}
        onTransition={onTransition}
      />,
    );
    fireEvent.click(screen.getByText('Approve'));
    fireEvent.click(screen.getByText('Request Changes'));
    expect(onTransition).toHaveBeenNthCalledWith(1, 'approved');
    expect(onTransition).toHaveBeenNthCalledWith(2, 'in_progress');
  });

  it('disables action buttons while a transition is pending', () => {
    render(
      <WorkflowActions
        status="completed"
        isAnnotator={false}
        isReviewer
        pending
        onTransition={noop}
      />,
    );
    expect(screen.getByText('Start Review')).toBeDisabled();
  });

  // Each annotator marks their own part; the sample is complete once all have.
  it('after marking their part, an annotator sees who is left and can take it back', () => {
    const onTransition = vi.fn();
    render(
      <WorkflowActions
        status="in_progress"
        isAnnotator
        isReviewer={false}
        pending={false}
        onTransition={onTransition}
        progress={{ done: 1, total: 3, mineDone: true }}
      />,
    );
    expect(screen.queryByText('Mark Complete')).toBeNull();
    expect(screen.getByText(/Waiting for 2 other annotators/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Not finished'));
    expect(onTransition).toHaveBeenCalledWith('in_progress');
  });

  // The last annotator's Mark Complete completes the sample; until a
  // reviewer starts the review, any of them can still take theirs back.
  it('offers Not finished once the sample is completed, until the review starts', () => {
    const onTransition = vi.fn();
    render(
      <WorkflowActions
        status="completed"
        isAnnotator
        isReviewer={false}
        pending={false}
        onTransition={onTransition}
        progress={{ done: 2, total: 2, mineDone: true }}
      />,
    );
    expect(
      screen.getByText(
        'Every annotator marked their part complete. Waiting for the review to start.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('Mark Complete')).toBeNull();
    fireEvent.click(screen.getByText('Not finished'));
    expect(onTransition).toHaveBeenCalledWith('in_progress');
  });

  it('offers no Not finished once the sample is in review', () => {
    render(
      <WorkflowActions
        status="review"
        isAnnotator
        isReviewer={false}
        pending={false}
        onTransition={noop}
        progress={{ done: 2, total: 2, mineDone: true }}
      />,
    );
    expect(screen.queryByText('Not finished')).toBeNull();
  });

  it('shows the reviewer how many annotators are done', () => {
    render(
      <WorkflowActions
        status="in_progress"
        isAnnotator={false}
        isReviewer
        pending={false}
        onTransition={noop}
        progress={{ done: 1, total: 2, mineDone: false }}
      />,
    );
    expect(screen.getByText('1 of 2 annotators marked complete')).toBeInTheDocument();
  });

  // The Sample panel offers Re-open Review on an approved sample, as the
  // dataset page does.
  it('offers Re-open Review on an approved sample to whoever may take it back', () => {
    const onTransition = vi.fn();
    render(
      <WorkflowActions
        status="approved"
        isAnnotator={false}
        isReviewer={false}
        mayReopenReview
        pending={false}
        onTransition={onTransition}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Re-open Review' }));
    expect(onTransition).toHaveBeenCalledWith('review');
  });

  it('offers it to nobody else, and on no other status', () => {
    const { unmount } = render(
      <WorkflowActions
        status="approved"
        isAnnotator={false}
        isReviewer
        pending={false}
        onTransition={noop}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Re-open Review' })).toBeNull();
    unmount();
    render(
      <WorkflowActions
        status="review"
        isAnnotator={false}
        isReviewer
        mayReopenReview
        pending={false}
        onTransition={noop}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Re-open Review' })).toBeNull();
  });
});
