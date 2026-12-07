import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import SampleAssigneeCell from './SampleAssigneeCell';

const members = [{ user_id: 'u-ann', full_name: 'Ann Smith', email: 'ann@example.com' }];

describe('SampleAssigneeCell', () => {
  it('names a member by their name', () => {
    render(<SampleAssigneeCell members={members} selectedIds={['u-ann']} onChange={vi.fn()} />);
    expect(screen.getByText('Ann Smith')).toBeInTheDocument();
  });

  // An annotator who left the organization stays on a sample under review or approved. They
  // are no longer in the member list, so the chip names them "Former member" rather than
  // showing the start of their id.
  it('names someone who left the organization "Former member"', () => {
    render(
      <SampleAssigneeCell
        members={members}
        selectedIds={['u-ann', '3f2a9c1e-0000-4000-8000-000000000000']}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByText('Former member')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Former member' })).toBeInTheDocument();
    expect(screen.queryByText('3f2a9c1e')).not.toBeInTheDocument();
  });

  it('keeps the chips but offers no change while locked, saying why in words', () => {
    render(
      <SampleAssigneeCell
        members={[...members, { user_id: 'u-bo', full_name: 'Bo', email: null }]}
        selectedIds={['u-ann']}
        onChange={vi.fn()}
        lockedReason="Annotators cannot be changed while the sample is under review."
      />,
    );
    expect(screen.getByText('Ann Smith')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Ann Smith' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Add annotator')).not.toBeInTheDocument();
    // The reason is visible text, because a disabled control's title is not shown in every
    // browser.
    expect(
      screen.getByText('Annotators cannot be changed while the sample is under review.'),
    ).toBeVisible();
  });
});
