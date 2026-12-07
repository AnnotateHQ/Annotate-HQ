import { describe, it, expect, beforeEach } from 'vitest';
import { useAnnotationStore } from './annotationStore';
import { useEditorUIStore } from './editorUIStore';
import { usePlaybackStore } from './playbackStore';
import { useViewportStore } from './viewportStore';
import type { EditorAnnotation } from './types';

const shape: EditorAnnotation = {
  id: 'a1',
  labelId: 'l1',
  labelName: 'Car',
  labelColor: '#0f0',
  frameNumber: 3,
  type: 'polygon',
  geometry: [
    [0, 0],
    [4, 0],
    [4, 4],
  ],
  source: 'manual',
  visible: true,
};

beforeEach(() => {
  usePlaybackStore.setState({
    capturing: false,
    totalFrames: 600,
    rangeStart: 0,
    rangeEnd: null,
    keyframes: null,
    clips: null,
    currentFrame: 0,
  });
});

describe('resetForSample', () => {
  it('empties the annotations, the history and a polygon being extended', () => {
    useAnnotationStore.setState({
      annotations: [shape],
      isDirty: true,
      undoStack: [{ annotations: [] }],
      redoStack: [{ annotations: [shape] }],
      extendSource: shape,
      drawingPoints: [[1, 1]],
    });
    useAnnotationStore.getState().resetForSample();
    expect(useAnnotationStore.getState()).toMatchObject({
      annotations: [],
      isDirty: false,
      undoStack: [],
      redoStack: [],
      extendSource: null,
      drawingPoints: [],
    });
  });

  it("puts the sample's tool and views back, and keeps the person's label and mode", () => {
    useEditorUIStore.setState({
      activeTool: 'polygon',
      activeLabelId: 'l1',
      activeLabelName: 'Car',
      activeLabelColor: '#0f0',
      workspaceMode: 'events',
      eventRangeStart: 12,
      propagateAnnotationId: 'a1',
      propagationPreview: [{ frameIndex: 1, polygon: [[0, 0]], color: '#f00' }],
      propagationPreviewRange: [1, 9],
      propagationReview: { start: 1, end: 9, frontier: 4 },
      hiddenAnnotatorIds: new Set(['someone']),
      finalShowsRaters: true,
    });
    useEditorUIStore.getState().resetForSample();
    const ui = useEditorUIStore.getState();
    expect(ui).toMatchObject({
      activeTool: 'select',
      eventRangeStart: null,
      propagateAnnotationId: null,
      propagationPreview: [],
      propagationPreviewRange: null,
      propagationReview: null,
      finalShowsRaters: false,
      activeLabelId: 'l1',
      workspaceMode: 'events',
      // W picks the polygon tool up again, with its label.
      previousTool: 'polygon',
      previousLabelId: 'l1',
    });
    expect(ui.hiddenAnnotatorIds.size).toBe(0);
    useEditorUIStore.setState({ workspaceMode: 'standard', activeLabelId: null });
  });

  it('shows the whole picture again', () => {
    useViewportStore.setState({ zoom: 3, stagePosition: { x: 40, y: -12 } });
    useViewportStore.getState().resetForSample();
    expect(useViewportStore.getState()).toMatchObject({ zoom: 1, stagePosition: { x: 0, y: 0 } });
  });

  it("forgets the sample's frame window, sampled frames and clips, at frame 0, stopped", () => {
    usePlaybackStore.setState({
      rangeStart: 100,
      rangeEnd: 200,
      keyframes: [100, 150],
      clips: [{ start: 100, end: 120 }] as never,
      currentFrame: 150,
      isPlaying: true,
    });
    usePlaybackStore.getState().resetForSample();
    expect(usePlaybackStore.getState()).toMatchObject({
      rangeStart: 0,
      rangeEnd: null,
      keyframes: null,
      clips: null,
      currentFrame: 0,
      isPlaying: false,
    });
  });
});
