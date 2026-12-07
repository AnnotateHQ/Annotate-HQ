import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import KeybindModal from './KeybindModal';
import { useScanStore } from '../../stores/editor/scanStore';
import { useAuthStore } from '../../stores/authStore';

afterEach(() => useScanStore.getState().setIsScan(false));

describe('the shortcuts list', () => {
  it('speaks of frames, boxes and points on a video', () => {
    render(<KeybindModal onClose={vi.fn()} />);
    expect(screen.getByText('Previous / next frame')).toBeInTheDocument();
    expect(screen.getByText('Rectangle')).toBeInTheDocument();
    expect(screen.getByText('Point')).toBeInTheDocument();
    expect(screen.queryByText(/slice/i)).not.toBeInTheDocument();
  });

  it('speaks of slices, Paint and Erase on a CT scan', () => {
    useScanStore.getState().setIsScan(true);
    render(<KeybindModal onClose={vi.fn()} />);
    expect(screen.getByText('Previous / next slice')).toBeInTheDocument();
    expect(screen.getByText('First / last slice')).toBeInTheDocument();
    expect(screen.getByText('Paint')).toBeInTheDocument();
    expect(screen.getByText('Erase')).toBeInTheDocument();
    expect(screen.queryByText('Rectangle')).not.toBeInTheDocument();
    expect(screen.queryByText(/\bframes?\b/i)).not.toBeInTheDocument();
  });

  // On a CT scan the wheel moves through the slices and zooms with Ctrl; on a
  // video it zooms alone. The views' mouse and keys have their own section.
  it('lists Ctrl+wheel for the zoom and the views of a CT scan', () => {
    useScanStore.getState().setIsScan(true);
    render(<KeybindModal onClose={vi.fn()} />);
    const zoom = screen.getByText('Zoom in / out at the mouse').parentElement!;
    expect(zoom).toHaveTextContent(/Ctrl\+Wheel$/);
    expect(screen.getByText('Views')).toBeInTheDocument();
    for (const action of [
      'Previous / next slice of the active view',
      'Back / forward 10 slices of the active view',
      'On a side view: go to that point',
      'Measure a length',
      'Window level and width (Select tool)',
    ])
      expect(screen.getByText(action)).toBeInTheDocument();
  });

  it('lists the wheel alone for the zoom on a video, and no Views section', () => {
    render(<KeybindModal onClose={vi.fn()} />);
    const zoom = screen.getByText('Zoom in / out at the mouse').parentElement!;
    expect(zoom).toHaveTextContent(/Wheel$/);
    expect(zoom).not.toHaveTextContent(/Ctrl/);
    expect(screen.queryByText('Views')).not.toBeInTheDocument();
  });

  // The header says "Press F1 or ? to toggle", so both keys close the list, as
  // Escape does.
  it.each(['F1', '?'])('closes on %s, as it says', (key) => {
    useAuthStore.setState({ status: 'authenticated' });
    const onClose = vi.fn();
    render(<KeybindModal onClose={onClose} />);
    const press = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    fireEvent(screen.getByRole('dialog'), press);
    expect(onClose).toHaveBeenCalledTimes(1);
    // F1 is also the browser's help key, so its default action is prevented.
    expect(press.defaultPrevented).toBe(true);
  });

  // The list shows only keys that work: there is no Tag tool, and the Events
  // mode keys, R on a vertex, Alt+click and Alt+J are all listed.
  it('lists the keys that work, Events mode included, and no Tag tool', () => {
    render(<KeybindModal onClose={vi.fn()} />);
    expect(screen.queryByText('Tag')).not.toBeInTheDocument();
    expect(screen.queryByText('5')).not.toBeInTheDocument();
    expect(screen.getByText('Events mode')).toBeInTheDocument();
    expect(
      screen.getByText('Tag this frame with an event label (0 is the tenth)'),
    ).toBeInTheDocument();
    expect(screen.getByText('Start / end an event range, then pick its label')).toBeInTheDocument();
    expect(screen.getByText('Delete hovered vertex or shape')).toBeInTheDocument();
    expect(screen.getByText('Delete a vertex')).toBeInTheDocument();
    expect(screen.getByText('Cut a shape in two')).toBeInTheDocument();
  });
});
