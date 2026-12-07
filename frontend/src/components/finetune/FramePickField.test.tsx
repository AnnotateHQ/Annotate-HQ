import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import FramePickField from './FramePickField';
import { namingFor } from '../../lib/frameNaming';
import { ALL_FRAMES, pickVideoFrames, type FramePick } from '../../lib/framePick';

const frames = Array.from({ length: 300 }, (_, i) => i);
const videos = [{ datasetId: 'a', framesByNumber: new Map(frames.map((f) => [f, null])) }];

function Harness({ kind = 'video' as 'video' | 'ct' }) {
  const [pick, setPick] = useState<FramePick>(ALL_FRAMES);
  const picked = pickVideoFrames(videos, pick)[0]?.framesByNumber.size ?? 0;
  return (
    <>
      <label htmlFor="frames">Frames</label>
      <FramePickField
        id="frames"
        value={pick}
        onChange={setPick}
        naming={namingFor(kind)}
        counts={{ total: frames.length, picked }}
        selectClassName="select"
        inputClassName="input"
        noteClassName="note"
      />
      <output data-testid="pick">{JSON.stringify(pick)}</output>
    </>
  );
}

const pickNow = () => JSON.parse(screen.getByTestId('pick').textContent ?? 'null');

describe('FramePickField', () => {
  it('takes every frame with shapes to begin with, with no box for N', () => {
    render(<Harness />);
    const list = screen.getByLabelText<HTMLSelectElement>('Frames');
    expect(list.value).toBe('all');
    expect(list.selectedOptions[0]!.textContent).toBe('Every frame with shapes');
    expect(screen.queryByRole('spinbutton')).toBeNull();
  });

  it('one in N: a box starting at 10, and the count it takes', () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText('Frames'), { target: { value: 'step' } });
    const box = screen.getByLabelText<HTMLInputElement>('One frame in');
    expect(box.value).toBe('10');
    expect(screen.getByText('30 of the 300 frames with shapes.')).toBeTruthy();
    fireEvent.change(box, { target: { value: '25' } });
    expect(pickNow()).toEqual({ kind: 'step', n: 25 });
    expect(screen.getByText('12 of the 300 frames with shapes.')).toBeTruthy();
  });

  it('N at random: a box starting at 100', () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText('Frames'), { target: { value: 'random' } });
    expect(screen.getByLabelText<HTMLInputElement>('Frames at random').value).toBe('100');
    expect(screen.getByText('100 of the 300 frames with shapes.')).toBeTruthy();
  });

  it('says what N can be while it cannot be used', () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText('Frames'), { target: { value: 'step' } });
    const box = screen.getByLabelText('One frame in');
    for (const typed of ['', '0', '2.5', '100001']) {
      fireEvent.change(box, { target: { value: typed } });
      expect(screen.getByText('N: a whole number from 1 to 100,000.')).toBeTruthy();
      expect(box.getAttribute('aria-invalid')).toBe('true');
    }
    fireEvent.change(box, { target: { value: '3' } });
    expect(screen.queryByText(/a whole number/)).toBeNull();
  });

  it('every frame again: the box goes', () => {
    render(<Harness />);
    const list = screen.getByLabelText('Frames');
    fireEvent.change(list, { target: { value: 'random' } });
    fireEvent.change(list, { target: { value: 'all' } });
    expect(pickNow()).toEqual({ kind: 'all' });
    expect(screen.queryByRole('spinbutton')).toBeNull();
  });

  it('speaks of slices on a CT scan', () => {
    render(<Harness kind="ct" />);
    const list = screen.getByLabelText<HTMLSelectElement>('Frames');
    expect(list.selectedOptions[0]!.textContent).toBe('Every slice with shapes');
    fireEvent.change(list, { target: { value: 'random' } });
    expect(screen.getByLabelText('Slices at random')).toBeTruthy();
    expect(screen.getByText('100 of the 300 slices with shapes.')).toBeTruthy();
  });
});
