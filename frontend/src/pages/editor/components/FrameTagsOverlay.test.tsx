import { describe, it, expect, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import FrameTagsOverlay from './FrameTagsOverlay';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '@/stores/editor';
import type { EditorAnnotation } from '@/stores/editor/types';

/** An event over frames 100 to 5,725, the user's own. */
const PHASE: EditorAnnotation = {
  id: 'phase',
  labelId: 'l1',
  labelName: 'Gallbladder packaging',
  labelColor: '#0a0',
  frameNumber: 100,
  frameStart: 100,
  frameEnd: 5725,
  type: 'tag',
  geometry: [],
  source: 'manual',
  visible: true,
  createdById: 'me',
};

// A badge is clicked to look at its event: a plain click must not remove an
// event that may cover thousands of frames.
describe('the event badges on the picture', () => {
  beforeEach(() => {
    usePlaybackStore.setState({ currentFrame: 3000 });
    useEditorUIStore.setState({ workspaceMode: 'events', hiddenAnnotatorIds: new Set() });
    useAnnotationStore.setState({
      annotations: [PHASE],
      selectedAnnotationId: null,
      readOnly: false,
      undoStack: [],
      redoStack: [],
    });
  });

  it('selects the event on a click on its name, opens the Objects tab, and removes nothing', () => {
    // Events mode opens on the Labels tab (the tagging keys).
    useEditorUIStore.setState({ sidebarTab: 'labels' });
    render(<FrameTagsOverlay currentUserId="me" belowStrip={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Gallbladder packaging' }));
    const s = useAnnotationStore.getState();
    expect(s.selectedAnnotationId).toBe('phase');
    expect(s.annotations).toHaveLength(1);
    expect(useEditorUIStore.getState().sidebarTab).toBe('objects');
  });

  it('removes the event with its X, which Ctrl+Z puts back', () => {
    render(<FrameTagsOverlay currentUserId="me" belowStrip={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove "Gallbladder packaging"' }));
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    useAnnotationStore.getState().undo();
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });

  it("offers no X on another person's event", () => {
    useAnnotationStore.setState({ annotations: [{ ...PHASE, createdById: 'someone' }] });
    render(<FrameTagsOverlay currentUserId="me" belowStrip={false} />);
    expect(screen.getByRole('button', { name: 'Gallbladder packaging' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument();
  });

  // A scan's window readout (W and L) is at the top right of the picture.
  it('sits below the window readout on a scan, and at the top otherwise', () => {
    const badges = () =>
      screen.getByRole('button', { name: 'Gallbladder packaging' }).closest('.absolute');
    const { rerender } = render(<FrameTagsOverlay currentUserId="me" belowStrip={false} />);
    expect(badges()).toHaveClass('top-2');
    rerender(<FrameTagsOverlay currentUserId="me" belowStrip={false} belowReadout />);
    expect(badges()).toHaveClass('top-7');
    rerender(<FrameTagsOverlay currentUserId="me" belowStrip belowReadout />);
    expect(badges()).toHaveClass('top-9');
  });
});
