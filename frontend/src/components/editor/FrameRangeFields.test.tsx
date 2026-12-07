import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import FrameRangeFields, { type FrameBox } from './FrameRangeFields';

const box = (over: Partial<FrameBox> = {}): FrameBox => ({
  value: '',
  onChange: vi.fn(),
  onPin: vi.fn(),
  ...over,
});

describe('FrameRangeFields', () => {
  it('names the frames in its labels when asked, and passes on what is typed', () => {
    const from = box({ placeholder: '0' });
    const to = box({ value: '12' });
    render(<FrameRangeFields wordInLabels min={0} max={99} from={from} to={to} />);
    const fromBox = screen.getByLabelText('From frame');
    expect(fromBox).toHaveAttribute('placeholder', '0');
    expect(screen.getByLabelText('To frame')).toHaveValue(12);
    fireEvent.change(fromBox, { target: { value: '7' } });
    expect(from.onChange).toHaveBeenCalledWith('7');
  });

  it('puts the current frame in a box with its pin', () => {
    const from = box();
    const to = box();
    render(<FrameRangeFields compact min={0} from={from} to={to} />);
    fireEvent.click(screen.getByRole('button', { name: 'Set To to the current frame' }));
    expect(to.onPin).toHaveBeenCalledOnce();
    expect(from.onPin).not.toHaveBeenCalled();
    expect(screen.getByLabelText('From')).toBeInTheDocument();
  });

  // Track's From is the frame on screen: the box only shows it.
  it('shows a box with no change and no pin, as wide as the other', () => {
    render(
      <FrameRangeFields
        wordInLabels
        min={0}
        from={{ value: '42', title: 'The current frame' }}
        to={box()}
      />,
    );
    const from = screen.getByLabelText('From frame');
    expect(from).toHaveValue('42');
    expect(from).toHaveAttribute('readonly');
    expect(from).toHaveAttribute('title', 'The current frame');
    expect(screen.queryByRole('button', { name: 'Set From to the current frame' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Set To to the current frame' })).toBeInTheDocument();
  });
});
