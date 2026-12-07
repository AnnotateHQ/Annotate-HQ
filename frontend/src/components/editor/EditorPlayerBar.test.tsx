import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import EditorPlayerBar from './EditorPlayerBar';
import { usePlaybackStore, useEditorUIStore } from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';

// The timeline draws on a canvas; these tests check the frame counter.
vi.mock('./FrameTimeline', () => ({ default: () => null }));

describe('the frame counter', () => {
  beforeEach(() => {
    usePlaybackStore.setState({
      totalFrames: 600,
      currentFrame: 599,
      rangeStart: 0,
      rangeEnd: null,
      keyframes: null,
    });
  });

  // Frames are numbered from 0, and after the "/" both a whole video and a
  // frame-range sample show the last frame number, not the frame count.
  it('shows the last frame number of a whole video, not its frame count', () => {
    render(<EditorPlayerBar labels={[]} />);
    expect(screen.getByTestId('frame-counter-max')).toHaveTextContent('/ 599');
    expect(screen.getByRole('button', { name: '599' })).toBeInTheDocument();
  });

  it("shows a frame-range sample's last frame the same way", () => {
    usePlaybackStore.setState({ rangeStart: 100, rangeEnd: 160, currentFrame: 160 });
    render(<EditorPlayerBar labels={[]} />);
    expect(screen.getByTestId('frame-counter-max')).toHaveTextContent('/ 160');
  });

  // A 5 fps sample of a 30 fps, 90-frame video reaches frames 0, 6, ..., 84,
  // so the counter ends at 84, not at 89, which End and typing cannot reach.
  it("shows a reduced frame rate sample's last kept frame", () => {
    usePlaybackStore.setState({
      totalFrames: 90,
      currentFrame: 84,
      keyframes: Array.from({ length: 15 }, (_, i) => i * 6),
      keptOnly: true,
    });
    render(<EditorPlayerBar labels={[]} />);
    expect(screen.getByTestId('frame-counter-max')).toHaveTextContent('/ 84');
    expect(screen.getByTestId('frame-counter-max').getAttribute('title')).toMatch(/last frame 84/);
    usePlaybackStore.setState({ keyframes: null, keptOnly: false });
  });

  it('never shows a range end past the video', () => {
    usePlaybackStore.setState({ rangeStart: 100, rangeEnd: 900, currentFrame: 120 });
    render(<EditorPlayerBar labels={[]} />);
    expect(screen.getByTestId('frame-counter-max')).toHaveTextContent('/ 599');
  });

  // On a CT scan the counter matches the view's "Slice 70 / 112", and a
  // sample of slices 70 to 80 shows its range after it.
  it("on a CT scan, counts the scan's slices and shows the sample's range after them", () => {
    useScanStore.setState({ isScan: true });
    try {
      usePlaybackStore.setState({
        totalFrames: 112,
        rangeStart: 69,
        rangeEnd: 79,
        currentFrame: 69,
        clips: null,
      });
      const view = render(<EditorPlayerBar labels={[]} />);
      expect(screen.getByRole('button', { name: '70' })).toBeInTheDocument();
      expect(screen.getByTestId('frame-counter-max')).toHaveTextContent('/ 112');
      expect(screen.getByTestId('slice-range')).toHaveTextContent('(slices 70 to 80)');
      view.unmount();
      // A sample of the whole scan shows no range.
      usePlaybackStore.setState({ rangeStart: 0, rangeEnd: null });
      render(<EditorPlayerBar labels={[]} />);
      expect(screen.getByTestId('frame-counter-max')).toHaveTextContent('/ 112');
      expect(screen.queryByTestId('slice-range')).toBeNull();
    } finally {
      useScanStore.setState({ isScan: false });
    }
  });
});

// A frame number typed in during playback stops playback on that frame.
describe('typing a frame number', () => {
  it('stops playback and goes to the frame', () => {
    usePlaybackStore.setState({
      totalFrames: 600,
      currentFrame: 40,
      rangeStart: 0,
      rangeEnd: null,
      keyframes: null,
      isPlaying: true,
    });
    render(<EditorPlayerBar labels={[]} />);
    fireEvent.click(screen.getByRole('button', { name: '40' }));
    const field = screen.getByLabelText('Frame:');
    fireEvent.change(field, { target: { value: '120' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(usePlaybackStore.getState()).toMatchObject({ isPlaying: false, currentFrame: 120 });
  });

  // In Text mode, letters typed after the field must reach the text box, not the editor's keys.
  it.each(['Enter', 'Escape'])(
    'in Text mode, gives the keys back to the text box after %s',
    (key) => {
      usePlaybackStore.setState({
        totalFrames: 600,
        currentFrame: 40,
        rangeStart: 0,
        rangeEnd: null,
        keyframes: null,
      });
      useEditorUIStore.setState({ workspaceMode: 'text' });
      const asked = useEditorUIStore.getState().textBoxAsked;
      render(<EditorPlayerBar labels={[]} />);
      fireEvent.click(screen.getByRole('button', { name: '40' }));
      // The key is stopped: an Enter must not reach the text box as a new line.
      expect(fireEvent.keyDown(screen.getByLabelText('Frame:'), { key })).toBe(false);
      expect(useEditorUIStore.getState().textBoxAsked).toBe(asked + 1);
    },
  );

  it('in Shapes mode, asks nothing of the text box', () => {
    usePlaybackStore.setState({
      totalFrames: 600,
      currentFrame: 40,
      rangeStart: 0,
      rangeEnd: null,
      keyframes: null,
    });
    useEditorUIStore.setState({ workspaceMode: 'standard' });
    const asked = useEditorUIStore.getState().textBoxAsked;
    render(<EditorPlayerBar labels={[]} />);
    fireEvent.click(screen.getByRole('button', { name: '40' }));
    fireEvent.keyDown(screen.getByLabelText('Frame:'), { key: 'Enter' });
    expect(useEditorUIStore.getState().textBoxAsked).toBe(asked);
  });
});
