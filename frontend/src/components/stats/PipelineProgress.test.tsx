import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import PipelineProgress from './PipelineProgress';

const row = {
  pending: 0,
  in_progress: 0,
  completed: 0,
  review: 0,
  approved: 0,
  approvedPct: 0,
};

describe('PipelineProgress', () => {
  it('says "1 sample", and "2 samples"', () => {
    render(
      <PipelineProgress
        progressPerDatasetData={[
          { ...row, name: 'One', pending: 1, total: 1 },
          { ...row, name: 'Two', pending: 2, total: 2 },
        ]}
      />,
    );
    expect(screen.getByText('1 sample')).toBeInTheDocument();
    expect(screen.getByText('2 samples')).toBeInTheDocument();
  });
});
