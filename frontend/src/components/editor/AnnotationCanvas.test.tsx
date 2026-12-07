import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import AnnotationCanvas from './AnnotationCanvas';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  useViewportStore,
} from '../../stores/editor';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { useAuthStore } from '../../stores/authStore';
import type { TrackedObject } from '../../api/tracking';

// Konva cannot draw in jsdom; these tests check the menus around the canvas.
vi.mock('react-konva', () => {
  const Group = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Mark = () => null;
  return { Stage: Group, Layer: Group, Group, Line: Mark, Rect: Mark, Circle: Mark, Text: Mark };
});
vi.mock('./TrackedShapesLayer', () => ({ default: () => null }));
vi.mock('./AISegmentTool', () => ({ default: () => null }));

const OBJECT: TrackedObject = {
  id: 'o1',
  label_id: 'l1',
  owner_id: 'u1',
  number: 1,
  start_frame: 0,
  end_frame: null,
  step: 1,
  tracked_frames: 10,
  first_frame: 0,
  last_frame: 9,
};

/** The object's tracked shape on `frame`: a square from (100, 100) to (500, 500). */
const square = (frame: number) => ({
  object_id: 'o1',
  frame,
  rings: [
    [
      [100, 100],
      [500, 100],
      [500, 500],
      [100, 500],
    ],
  ],
});

function renderCanvas() {
  return render(
    <MemoryRouter>
      <AnnotationCanvas width={1920} height={1080} />
    </MemoryRouter>,
  );
}

const rightClick = () =>
  fireEvent.contextMenu(screen.getByTestId('annotation-canvas'), { clientX: 300, clientY: 300 });
const trackedMenu = () => screen.queryByRole('button', { name: /Fix this shape on this frame/ });

// With AI Segment, a right click is an exclude point: it opens no menu, even over a shape.
describe('a right click over a shape', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    useViewportStore.setState({
      videoSize: { width: 1920, height: 1080 },
      zoom: 1,
      stagePosition: { x: 0, y: 0 },
    });
    usePlaybackStore.setState({
      currentFrame: 4,
      totalFrames: 100,
      isPlaying: false,
      isSeeking: false,
      clips: null,
    });
    useEditorUIStore.setState({ workspaceMode: 'standard', hiddenAnnotatorIds: new Set() });
    useTrackingStore.setState({ shown: true, objects: [OBJECT], blocks: new Map() });
    useAnnotationStore.setState({
      annotations: [
        {
          id: 'organ',
          labelId: 'l1',
          labelName: 'Liver',
          labelColor: '#0f0',
          frameNumber: 4,
          type: 'polygon',
          geometry: [
            [100, 100],
            [500, 100],
            [500, 500],
            [100, 500],
          ],
          source: 'manual',
          visible: true,
          createdById: 'u1',
        },
      ],
      drawingPoints: [],
      readOnly: false,
    });
  });
  const shapeMenu = () => screen.queryByRole('button', { name: /Delete shape/ });

  it('opens the shape menu with the Select tool', () => {
    useEditorUIStore.setState({ activeTool: 'select' });
    renderCanvas();
    rightClick();
    expect(shapeMenu()).toBeInTheDocument();
  });

  it('opens no menu with AI Segment', () => {
    useEditorUIStore.setState({ activeTool: 'ai_tools' });
    renderCanvas();
    rightClick();
    expect(shapeMenu()).not.toBeInTheDocument();
    expect(trackedMenu()).not.toBeInTheDocument();
  });
});

// A right click on one's own tracked shape opens a menu for that shape, which belongs to the
// frame it was opened on.
describe('the menu of a tracked shape', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    useViewportStore.setState({
      videoSize: { width: 1920, height: 1080 },
      zoom: 1,
      stagePosition: { x: 0, y: 0 },
    });
    usePlaybackStore.setState({
      currentFrame: 4,
      totalFrames: 100,
      isPlaying: false,
      isSeeking: false,
      clips: null,
    });
    useEditorUIStore.setState({
      activeTool: 'select',
      workspaceMode: 'standard',
      hiddenAnnotatorIds: new Set(),
    });
    useAnnotationStore.setState({ annotations: [], drawingPoints: [], readOnly: false });
    useTrackingStore.setState({
      shown: true,
      objects: [OBJECT],
      blocks: new Map([[0, new Map([4, 5].map((f) => [f, [square(f)]]))]]),
    });
  });

  it('opens on a right click on the shape and stays while the frame stays', () => {
    renderCanvas();
    rightClick();
    expect(trackedMenu()).toBeInTheDocument();
    act(() => useViewportStore.setState({ labelOpacity: 40 }));
    expect(trackedMenu()).toBeInTheDocument();
  });

  it('closes when the frame changes', () => {
    renderCanvas();
    rightClick();
    act(() => usePlaybackStore.setState({ currentFrame: 5 }));
    expect(trackedMenu()).not.toBeInTheDocument();
  });

  // While the video seeks, the frame on screen is still the old one, and so is the menu's.
  it('stays open while a seek has not shown the next frame yet', () => {
    renderCanvas();
    rightClick();
    act(() => usePlaybackStore.setState({ currentFrame: 5, isSeeking: true }));
    expect(trackedMenu()).toBeInTheDocument();
    act(() => usePlaybackStore.setState({ isSeeking: false }));
    expect(trackedMenu()).not.toBeInTheDocument();
  });

  // The person who has the final set fixes the final set's tracked shapes, and
  // their own tracked shapes outside it.
  it("opens on the final set's tracked shape in the final set only", () => {
    useTrackingStore.setState({ objects: [{ ...OBJECT, is_final: true }] });
    const { unmount } = renderCanvas();
    rightClick();
    expect(trackedMenu()).not.toBeInTheDocument();
    unmount();
    useAnnotationStore.setState({ finalLayer: true });
    try {
      renderCanvas();
      rightClick();
      expect(trackedMenu()).toBeInTheDocument();
      fireEvent.click(trackedMenu()!);
      expect(useAnnotationStore.getState().annotations).toEqual([
        expect.objectContaining({ trackId: 'o1', frameNumber: 4, isFinal: true }),
      ]);
    } finally {
      useAnnotationStore.setState({ finalLayer: false });
    }
  });
});
