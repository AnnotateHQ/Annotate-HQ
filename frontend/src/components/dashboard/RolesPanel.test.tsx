import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import RolesPanel from './RolesPanel';

describe('RolesPanel', () => {
  it('lists every organization role and the roles on a sample', () => {
    render(<RolesPanel myRole="manager" />);
    const org = screen.getByRole('table', { name: /each organization role/i });
    for (const role of ['Owner', 'Admin', 'Manager', 'Annotator']) {
      expect(within(org).getByRole('columnheader', { name: new RegExp(role) })).toBeInTheDocument();
    }
    const sample = screen.getByRole('table', { name: /each role on a sample/i });
    expect(
      within(sample).getByRole('columnheader', { name: 'Reviewer of the sample' }),
    ).toBeInTheDocument();
  });

  it('orders the sample roles as the organization roles: most rights first', () => {
    render(<RolesPanel />);
    const sample = screen.getByRole('table', { name: /each role on a sample/i });
    expect(
      within(sample)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual([
      'Action',
      'Owner, admin or manager',
      'Reviewer of the sample',
      'Annotator of the sample',
    ]);
    const row = within(sample).getByRole('row', { name: /See inter-rater agreement/ });
    const cells = within(row).getAllByRole('cell');
    expect(within(cells[0]!).getByLabelText('Yes')).toBeInTheDocument();
    expect(within(cells[2]!).getByLabelText('No')).toBeInTheDocument();
  });

  it("marks the viewer's own column", () => {
    render(<RolesPanel myRole="admin" />);
    const org = screen.getByRole('table', { name: /each organization role/i });
    expect(within(org).getByRole('columnheader', { name: /Admin\s*You/ })).toBeInTheDocument();
  });

  it('says who may delete the organization', () => {
    render(<RolesPanel myRole="annotator" />);
    const row = screen.getByRole('row', { name: /Delete the organization/ });
    // The action is the row's header; the cells are Owner, Admin, Manager, Annotator.
    const cells = within(row).getAllByRole('cell');
    expect(within(cells[0]!).getByLabelText('Yes')).toBeInTheDocument();
    for (const cell of cells.slice(1)) {
      expect(within(cell).getByLabelText('No')).toBeInTheDocument();
    }
  });
});
