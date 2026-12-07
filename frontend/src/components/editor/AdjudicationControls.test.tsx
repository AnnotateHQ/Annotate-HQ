import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import AdjudicationControls from './AdjudicationControls';
import type { Adjudication } from '@/api/adjudications';

function rejection(over: Partial<Adjudication> = {}): Adjudication {
  return {
    id: 'adj1',
    annotation_id: 'a1',
    reviewer_id: 'u-rev',
    reviewer_name: 'Rev',
    verdict: 'rejected',
    note: null,
    correction_id: null,
    created_at: '2026-01-01T00:00:00Z',
    ...over,
  };
}

function renderControls(over: Partial<React.ComponentProps<typeof AdjudicationControls>> = {}) {
  const props = {
    verdict: undefined,
    corrected: false,
    disabled: false,
    onWithdraw: vi.fn(),
    ...over,
  };
  render(<AdjudicationControls {...props} />);
  return props;
}

describe('AdjudicationControls', () => {
  // Review builds the final set (FinalSetPanel), so no new decision is made
  // here, and an annotation without a recorded decision shows nothing.
  it('an untouched annotation shows nothing, and offers nothing', () => {
    renderControls();
    expect(screen.queryByText(/rejected/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/corrected/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows a correction as soon as one exists, with nothing to click', () => {
    renderControls({ corrected: true });
    expect(screen.getByText('Corrected')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows a rejection, its reviewer and a withdraw button, but no reject button', () => {
    renderControls({ verdict: rejection() });
    expect(screen.getByText(/Rejected · Rev/)).toBeInTheDocument();
    // Anchored: the withdraw control is named "Withdraw this rejection", which
    // an unanchored /reject/i would match.
    expect(screen.queryByRole('button', { name: /^reject$/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /withdraw/i })).toBeInTheDocument();
  });

  it('a rejection outranks a correction in what it reports', () => {
    renderControls({ verdict: rejection(), corrected: true });
    expect(screen.getByText(/Rejected/)).toBeInTheDocument();
    expect(screen.queryByText('Corrected')).not.toBeInTheDocument();
  });

  it('can withdraw a rejection', () => {
    const v = rejection();
    const props = renderControls({ verdict: v });
    fireEvent.click(screen.getByRole('button', { name: /withdraw/i }));
    expect(props.onWithdraw).toHaveBeenCalledWith(v);
  });

  it('surfaces the reviewer note without taking up a row', () => {
    renderControls({ verdict: rejection({ note: 'Off by a frame' }) });
    expect(screen.getByTitle('Off by a frame')).toBeInTheDocument();
  });

  it('goes inert while a withdrawal is in flight', () => {
    renderControls({ verdict: rejection(), disabled: true });
    expect(screen.getByRole('button', { name: /withdraw/i })).toBeDisabled();
  });
});
