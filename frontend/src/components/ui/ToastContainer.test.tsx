import { describe, it, expect, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import ToastContainer from './ToastContainer';
import { useToastStore } from '@/stores/toastStore';

describe('ToastContainer', () => {
  beforeEach(() => useToastStore.setState({ toasts: [] }));

  // All toasts share one fixed container, so a second toast is stacked rather than drawn over
  // the first.
  it('stacks every toast in one placed container', () => {
    const { container } = render(<ToastContainer />);
    act(() => {
      useToastStore.getState().add('success', 'Saved');
      useToastStore.getState().add('warning', 'Careful');
      useToastStore.getState().add('error', 'Refused');
    });
    const placed = container.querySelectorAll('.fixed');
    expect(placed).toHaveLength(1);
    for (const text of ['Saved', 'Careful', 'Refused']) {
      expect(placed[0]).toContainElement(screen.getByText(text));
    }
  });

  it('reads errors out at once and the rest politely, from regions that are always there', () => {
    render(<ToastContainer />);
    // Present before any message: a region added with its first message is
    // often not read out.
    const status = screen.getByRole('status');
    const alert = screen.getByRole('alert');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(alert).toHaveAttribute('aria-live', 'assertive');
    act(() => {
      useToastStore.getState().add('success', 'Saved');
      useToastStore.getState().add('error', 'Refused');
    });
    expect(status).toHaveTextContent('Saved');
    expect(status).not.toHaveTextContent('Refused');
    expect(alert).toHaveTextContent('Refused');
  });
});
