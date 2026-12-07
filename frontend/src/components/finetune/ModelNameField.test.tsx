import { describe, it, expect } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import ModelNameField from './ModelNameField';

function Field() {
  const [value, setValue] = useState('');
  return (
    <label>
      Model name
      <ModelNameField value={value} onChange={setValue} suggestion="Blood · Case 4 · 7 Nov 15:04" />
    </label>
  );
}

// The suggested name shown in the empty field can be accepted with Tab and then edited,
// instead of being typed out.
describe('ModelNameField', () => {
  it('puts the suggested name in with Tab, to keep or change', () => {
    render(<Field />);
    const box = screen.getByRole('textbox', { name: /Model name/ });
    expect(box).toHaveAttribute('placeholder', 'Blood · Case 4 · 7 Nov 15:04');
    expect(screen.getByText('Press Tab to use this name and change it.')).toBeInTheDocument();
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(box).toHaveValue('Blood · Case 4 · 7 Nov 15:04');
    expect(screen.queryByText(/Press Tab/)).toBeNull();
    // Once a name has been typed, Tab moves focus as usual and replaces nothing.
    fireEvent.change(box, { target: { value: 'Blood v2' } });
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(box).toHaveValue('Blood v2');
  });

  it('takes the right arrow too, and leaves Shift+Tab alone', () => {
    render(<Field />);
    const box = screen.getByRole('textbox', { name: /Model name/ });
    fireEvent.keyDown(box, { key: 'Tab', shiftKey: true });
    expect(box).toHaveValue('');
    fireEvent.keyDown(box, { key: 'ArrowRight' });
    expect(box).toHaveValue('Blood · Case 4 · 7 Nov 15:04');
  });
});
