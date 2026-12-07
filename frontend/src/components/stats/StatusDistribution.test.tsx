import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import StatusDistribution from './StatusDistribution';

describe('StatusDistribution', () => {
  it('renders the per-status breakdown table with counts and percentages', () => {
    render(
      <StatusDistribution
        statusPieData={[]}
        statusCounts={{ pending: 1, approved: 3 }}
        totalSamples={4}
      />,
    );
    // labels from lib/status are present
    expect(screen.getByText('Pending')).toBeInTheDocument();
    expect(screen.getByText('Approved')).toBeInTheDocument();
    // counts → percentages (1/4 = 25%, 3/4 = 75%)
    expect(screen.getByText('25%')).toBeInTheDocument();
    expect(screen.getByText('75%')).toBeInTheDocument();
    // the badge reflects the total
    expect(screen.getByText('4 samples')).toBeInTheDocument();
  });
});
