import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import EditorPlayerBar from './EditorPlayerBar';
import type { Label } from '../../api/labels';
import { usePlaybackStore, useEditorUIStore } from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';

// The timeline draws on a canvas; these tests check the frame counter, and
// what the bar asks the timeline to write when no label of a kind exists.
vi.mock('./FrameTimeline', () => ({
  default: (p: { emptyText?: string }) => (
    <div data-testid="timeline" data-empty={p.emptyText ?? ''} />
  ),
}));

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

describe('the sound control', () => {
  beforeEach(() => {
    localStorage.clear();
    usePlaybackStore.setState({
      totalFrames: 600,
      currentFrame: 0,
      rangeStart: 0,
      rangeEnd: null,
      keyframes: null,
      soundAvailable: true,
      soundMuted: false,
      soundVolume: 1,
    });
  });

  // Without it, people took the missing sound controls for a fault.
  it('says when the video has no sound, and why on hover', () => {
    usePlaybackStore.setState({
      soundAvailable: false,
      noSound: 'No sound: this video has no sound track.',
    });
    const { rerender } = render(<EditorPlayerBar labels={[]} />);
    expect(screen.getByText('No sound').closest('[title]')).toHaveAttribute(
      'title',
      'No sound: this video has no sound track.',
    );
    usePlaybackStore.setState({ soundAvailable: true });
    rerender(<EditorPlayerBar labels={[]} />);
    expect(screen.queryByText('No sound')).toBeNull();
    usePlaybackStore.setState({ noSound: null });
  });

  it('is there only while the video has sound to play', () => {
    const { rerender } = render(<EditorPlayerBar labels={[]} />);
    expect(screen.getByRole('button', { name: 'Mute' })).toBeInTheDocument();
    expect(screen.getByRole('slider', { name: 'Volume' })).toBeInTheDocument();
    usePlaybackStore.setState({ soundAvailable: false });
    rerender(<EditorPlayerBar labels={[]} />);
    expect(screen.queryByRole('button', { name: 'Mute' })).toBeNull();
    expect(screen.queryByRole('slider', { name: 'Volume' })).toBeNull();
  });

  it('mutes and unmutes, and the browser remembers it', () => {
    render(<EditorPlayerBar labels={[]} />);
    const button = screen.getByRole('button', { name: 'Mute' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    expect(button).toHaveAttribute('title', 'Mute');
    fireEvent.click(button);
    expect(usePlaybackStore.getState().soundMuted).toBe(true);
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(button).toHaveAttribute('title', 'Unmute');
    expect(localStorage.getItem('annotatehq.editor.soundMuted')).toBe('1');
    // Muted, the slider shows no volume.
    expect(screen.getByRole('slider', { name: 'Volume' })).toHaveValue('0');
    fireEvent.click(button);
    expect(usePlaybackStore.getState().soundMuted).toBe(false);
    expect(localStorage.getItem('annotatehq.editor.soundMuted')).toBe('0');
  });

  it('sets the volume, remembered, and turning it up unmutes', () => {
    usePlaybackStore.setState({ soundMuted: true });
    render(<EditorPlayerBar labels={[]} />);
    fireEvent.change(screen.getByRole('slider', { name: 'Volume' }), { target: { value: '0.35' } });
    expect(usePlaybackStore.getState().soundVolume).toBeCloseTo(0.35);
    expect(usePlaybackStore.getState().soundMuted).toBe(false);
    expect(localStorage.getItem('annotatehq.editor.soundVolume')).toBe('0.35');
  });

  it('lets go of the focus after a drag, so the shortcuts work again', () => {
    render(<EditorPlayerBar labels={[]} />);
    const slider = screen.getByRole('slider', { name: 'Volume' });
    slider.focus();
    expect(document.activeElement).toBe(slider);
    fireEvent.pointerUp(slider);
    expect(document.activeElement).not.toBe(slider);
  });
});

describe('the timeline filter', () => {
  const label = (id: string, label_type: string) =>
    ({ id, name: id, color: '#22c55e', label_type }) as unknown as Label;
  afterEach(() => useEditorUIStore.setState({ timelineFilterMode: 'all' }));

  it('says when the workspace has no label of the kind chosen', () => {
    useEditorUIStore.setState({ timelineFilterMode: 'events' });
    const { rerender } = render(<EditorPlayerBar labels={[label('Liver', 'shape')]} />);
    expect(screen.getByTestId('timeline')).toHaveAttribute(
      'data-empty',
      'No events defined in the workspace',
    );
    useEditorUIStore.setState({ timelineFilterMode: 'shapes' });
    rerender(<EditorPlayerBar labels={[label('Cut', 'event')]} />);
    expect(screen.getByTestId('timeline')).toHaveAttribute(
      'data-empty',
      'No shapes defined in the workspace',
    );
    useEditorUIStore.setState({ timelineFilterMode: 'all' });
    rerender(<EditorPlayerBar labels={[]} />);
    expect(screen.getByTestId('timeline')).toHaveAttribute('data-empty', '');
  });

  it('speaks of slice marks on a CT scan', () => {
    useScanStore.setState({ isScan: true });
    try {
      useEditorUIStore.setState({ timelineFilterMode: 'events' });
      render(<EditorPlayerBar labels={[]} />);
      expect(screen.getByTestId('timeline')).toHaveAttribute(
        'data-empty',
        'No slice marks defined in the workspace',
      );
    } finally {
      useScanStore.setState({ isScan: false });
    }
  });
});

// The whole video of clips joined from other videos: each clip says which
// video it comes from.
describe('the clip counter of a video joined from clips', () => {
  afterEach(() => usePlaybackStore.setState({ clips: null, clipSources: null }));

  it('names the video the clip on screen comes from', () => {
    usePlaybackStore.setState({
      totalFrames: 150,
      rangeStart: 0,
      rangeEnd: null,
      currentFrame: 120,
      keyframes: null,
      clips: [
        [0, 99],
        [100, 149],
      ],
      clipSources: [
        { name: 'Case A', first: 10, last: 109 },
        { name: 'Case B', first: 30, last: 79 },
      ],
    });
    render(<EditorPlayerBar labels={[]} />);
    const counter = screen.getByTestId('clip-counter');
    expect(counter).toHaveTextContent('Clip 2 of 2');
    expect(counter).toHaveAttribute('title', 'From Case B, frames 30 to 79');
    expect(screen.getByTestId('clip-source')).toHaveTextContent('· Case B');
  });

  it('names nothing on a sample of clips of one video', () => {
    usePlaybackStore.setState({
      totalFrames: 150,
      currentFrame: 10,
      clips: [
        [0, 20],
        [40, 60],
      ],
      clipSources: null,
    });
    render(<EditorPlayerBar labels={[]} />);
    expect(screen.getByTestId('clip-counter')).toHaveTextContent('Clip 1 of 2');
    expect(screen.getByTestId('clip-counter')).not.toHaveAttribute('title');
    expect(screen.queryByTestId('clip-source')).toBeNull();
  });
});
