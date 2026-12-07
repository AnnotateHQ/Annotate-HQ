import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Tag, Users, Building2 } from 'lucide-react';
import { useState } from 'react';
import Tabs from './Tabs';

function Harness({ onChange }: { onChange?: (k: string) => void }) {
  const [tab, setTab] = useState<'a' | 'b' | 'c'>('a');
  return (
    <Tabs
      label="Sections"
      value={tab}
      onChange={(k) => {
        setTab(k);
        onChange?.(k);
      }}
      tabs={[
        { key: 'a', label: 'Labels', icon: Tag, count: 3 },
        { key: 'b', label: 'Members', icon: Users },
        { key: 'c', label: 'General', icon: Building2 },
      ]}
    />
  );
}

describe('Tabs', () => {
  it('tells screen readers which tab is selected, not only by colour', () => {
    render(<Harness />);
    expect(screen.getByRole('tablist', { name: 'Sections' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Labels/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Members' })).toHaveAttribute('aria-selected', 'false');
    fireEvent.click(screen.getByRole('tab', { name: 'Members' }));
    expect(screen.getByRole('tab', { name: 'Members' })).toHaveAttribute('aria-selected', 'true');
  });

  it('shows a count only when one is given', () => {
    render(<Harness />);
    expect(screen.getByRole('tab', { name: /Labels/ })).toHaveTextContent('Labels3');
    expect(screen.getByRole('tab', { name: 'Members' })).toHaveTextContent(/^Members$/);
  });

  it('moves between the tabs with the arrow keys, Home and End', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const first = screen.getByRole('tab', { name: /Labels/ });
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Members' })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Members' }), { key: 'End' });
    expect(screen.getByRole('tab', { name: 'General' })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('tab', { name: 'General' }), { key: 'ArrowRight' });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'ArrowLeft' });
    expect(onChange.mock.calls.map((c) => c[0])).toEqual(['b', 'c', 'a', 'c']);
    // Only the selected tab is in the page's tab order.
    expect(screen.getByRole('tab', { name: 'General' })).toHaveAttribute('tabindex', '0');
    expect(first).toHaveAttribute('tabindex', '-1');
  });
});
