import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useEditorShortcuts } from './useEditorShortcuts';
import { usePlaybackStore, useAnnotationStore, useEditorUIStore } from '../../stores/editor';
import { useToastStore } from '../../stores/toastStore';
import { useAuthStore } from '../../stores/authStore';
import { useScanStore } from '../../stores/editor/scanStore';
import type { EditorAnnotation } from '../../stores/editor';

function press(key: string, opts: Partial<KeyboardEventInit> = {}) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...opts }));
}

function baseParams(over: Partial<Parameters<typeof useEditorShortcuts>[0]> = {}) {
  return {
    labels: [],
    showLabelPopover: null,
    setShowLabelPopover: vi.fn(),
    setShowKeybinds: vi.fn(),
    handleSave: vi.fn(),
    currentUserId: 'u1',
    ...over,
  };
}

beforeEach(() => {
  usePlaybackStore.setState({ totalFrames: 10, currentFrame: 5, isPlaying: false });
  useAnnotationStore.setState({
    annotations: [],
    selectedAnnotationId: null,
    undoStack: [],
    redoStack: [],
    readOnly: false,
  });
  useEditorUIStore.setState({ activeTool: 'select' });
  useAuthStore.setState({ status: 'authenticated' });
});

describe('useEditorShortcuts', () => {
  it('navigates frames with e/q (and arrows)', () => {
    renderHook(() => useEditorShortcuts(baseParams()));
    press('e');
    expect(usePlaybackStore.getState().currentFrame).toBe(6);
    press('q');
    expect(usePlaybackStore.getState().currentFrame).toBe(5);
    press('ArrowRight');
    expect(usePlaybackStore.getState().currentFrame).toBe(6);
  });

  it('steps through a CT with the up and down arrows and Page Up / Page Down, as a PACS does', () => {
    renderHook(() => useEditorShortcuts(baseParams()));
    // A video: up and down do nothing.
    press('ArrowDown');
    expect(usePlaybackStore.getState().currentFrame).toBe(5);
    useScanStore.setState({ datasetId: 'ds1' });
    try {
      press('ArrowDown'); // towards the feet
      expect(usePlaybackStore.getState().currentFrame).toBe(6);
      press('ArrowUp'); // towards the head
      expect(usePlaybackStore.getState().currentFrame).toBe(5);
      press('PageUp');
      expect(usePlaybackStore.getState().currentFrame).toBe(0);
      press('PageDown');
      expect(usePlaybackStore.getState().currentFrame).toBe(9);
    } finally {
      useScanStore.getState().reset();
    }
  });

  it('moves through the side view last clicked or scrolled instead, within the scan', () => {
    renderHook(() => useEditorShortcuts(baseParams()));
    // 10 slices of 20 rows of 30 columns.
    useScanStore.setState({
      datasetId: 'ds1',
      volume: { voxels: new Int16Array(0), shape: [10, 20, 30] },
      cross: { x: 15, y: 10 },
      activeView: 'coronal',
    });
    try {
      press('ArrowDown');
      expect(useScanStore.getState().cross).toEqual({ x: 15, y: 11 });
      press('PageUp');
      expect(useScanStore.getState().cross).toEqual({ x: 15, y: 1 });
      press('PageUp');
      expect(useScanStore.getState().cross).toEqual({ x: 15, y: 0 });
      useScanStore.setState({ activeView: 'sagittal' });
      press('PageDown');
      press('PageDown');
      expect(useScanStore.getState().cross).toEqual({ x: 29, y: 0 });
      press('ArrowUp');
      expect(useScanStore.getState().cross).toEqual({ x: 28, y: 0 });
      // The axial slice stays where it was.
      expect(usePlaybackStore.getState().currentFrame).toBe(5);
    } finally {
      useScanStore.getState().reset();
    }
  });

  it('clamps frame navigation at the bounds', () => {
    usePlaybackStore.setState({ currentFrame: 9 });
    renderHook(() => useEditorShortcuts(baseParams()));
    press('e');
    expect(usePlaybackStore.getState().currentFrame).toBe(9); // maxF = totalFrames-1
  });

  it('a list that keeps focus after a pick (playback speed) does not swallow shortcuts', () => {
    renderHook(() => useEditorShortcuts(baseParams()));
    const speed = document.createElement('select');
    document.body.appendChild(speed);
    speed.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }));
    expect(usePlaybackStore.getState().currentFrame).toBe(6);
    speed.remove();
  });

  it('Space toggles playback', () => {
    renderHook(() => useEditorShortcuts(baseParams()));
    press(' ');
    expect(usePlaybackStore.getState().isPlaying).toBe(true);
  });

  // The page stays mounted, hidden, behind "Your session has ended" while the
  // user signs in again. No key may act on it then (Ctrl+Z, Space, the arrows).
  it('does nothing while the session has ended', () => {
    const a = {
      id: 'a',
      labelId: 'l',
      labelName: 'L',
      labelColor: '#fff',
      frameNumber: 5,
      type: 'point',
      geometry: [[1, 1]],
      groupId: null,
      instanceId: null,
      source: 'manual',
      visible: true,
      createdById: 'u1',
    } as EditorAnnotation;
    useAnnotationStore.setState({ annotations: [a], undoStack: [{ annotations: [] }] });
    const handleSave = vi.fn();
    useAuthStore.setState({ status: 'anonymous' });
    renderHook(() => useEditorShortcuts(baseParams({ handleSave })));
    press('z', { ctrlKey: true });
    press(' ');
    press('ArrowRight');
    press('s', { ctrlKey: true });
    expect(useAnnotationStore.getState().annotations).toEqual([a]);
    expect(usePlaybackStore.getState().isPlaying).toBe(false);
    expect(usePlaybackStore.getState().currentFrame).toBe(5);
    expect(handleSave).not.toHaveBeenCalled();
    useAuthStore.setState({ status: 'authenticated' });
    press(' ');
    expect(usePlaybackStore.getState().isPlaying).toBe(true);
  });

  // Keys pressed while the Sample dialog is open must not change the editor
  // behind it (Delete, Ctrl+Z, Space), where the user cannot see the change.
  it('does nothing while a modal dialog is open over the editor', () => {
    const a = {
      id: 'a',
      labelId: 'l',
      labelName: 'L',
      labelColor: '#fff',
      frameNumber: 5,
      type: 'point',
      geometry: [[1, 1]],
      groupId: null,
      instanceId: null,
      source: 'manual',
      visible: true,
      createdById: 'u1',
    } as EditorAnnotation;
    useAnnotationStore.setState({
      annotations: [a],
      selectedAnnotationId: 'a',
      undoStack: [{ annotations: [] }],
    });
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    renderHook(() => useEditorShortcuts(baseParams()));
    press('Delete');
    press('z', { ctrlKey: true });
    press(' ');
    expect(useAnnotationStore.getState().annotations).toEqual([a]);
    expect(usePlaybackStore.getState().isPlaying).toBe(false);
    dialog.remove();
    press(' ');
    expect(usePlaybackStore.getState().isPlaying).toBe(true);
  });

  // Enter on a focused button (for example "Mark Complete" in the Sample dialog)
  // presses the button instead of finishing a polygon.
  it('leaves Enter on a focused button to the button', () => {
    renderHook(() => useEditorShortcuts(baseParams()));
    const button = document.createElement('button');
    document.body.appendChild(button);
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    button.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
    button.remove();
  });

  it('Ctrl+S triggers save', () => {
    const handleSave = vi.fn();
    renderHook(() => useEditorShortcuts(baseParams({ handleSave })));
    press('s', { ctrlKey: true });
    expect(handleSave).toHaveBeenCalledOnce();
  });

  // A frame that is loading blocks drawing but not saving, because under load a
  // frame can take 20 s. A read-only sample still refuses the save.
  it('Ctrl+S saves while a frame loads, not on a locked sample', () => {
    const handleSave = vi.fn();
    renderHook(() => useEditorShortcuts(baseParams({ handleSave })));
    useAnnotationStore.getState().setReadOnly(true, 'Loading frame 5…', true);
    press('s', { ctrlKey: true });
    expect(handleSave).toHaveBeenCalledOnce();
    useAnnotationStore.getState().setReadOnly(true, 'Under review.');
    // The notice is shown at most once every 3 s. Showing it at time 0 keeps it
    // from suppressing the notice in the next test.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    press('s', { ctrlKey: true });
    clock.mockRestore();
    expect(handleSave).toHaveBeenCalledOnce();
    useAnnotationStore.getState().setReadOnly(false);
  });

  it('Escape returns to the select tool and closes the label popover', () => {
    useEditorUIStore.setState({ activeTool: 'polygon' });
    const setShowLabelPopover = vi.fn();
    renderHook(() => useEditorShortcuts(baseParams({ setShowLabelPopover })));
    press('Escape');
    expect(useEditorUIStore.getState().activeTool).toBe('select');
    expect(setShowLabelPopover).toHaveBeenCalledWith(null);
  });

  it('Escape closes a propagation being set up, and asks nothing when none is', () => {
    renderHook(() => useEditorShortcuts(baseParams()));
    useEditorUIStore.setState({ propagationPreviewRange: null, propagationSetupCancel: false });
    press('Escape');
    expect(useEditorUIStore.getState().propagationSetupCancel).toBe(false);
    useEditorUIStore.setState({ propagationPreviewRange: [5, 50] });
    press('Escape');
    expect(useEditorUIStore.getState().propagationSetupCancel).toBe(true);
    useEditorUIStore.setState({ propagationPreviewRange: null, propagationSetupCancel: false });
  });

  it('Escape leaves the Track panel while its band shows, once a shape being drawn is cancelled', () => {
    renderHook(() => useEditorShortcuts(baseParams()));
    useEditorUIStore.setState({ trackingOpen: true, trackRangePreview: [5, 50] });
    useAnnotationStore.setState({ drawingPoints: [[1, 1]] });
    press('Escape');
    expect(useAnnotationStore.getState().drawingPoints).toEqual([]);
    expect(useEditorUIStore.getState().trackingOpen).toBe(true);
    press('Escape');
    expect(useEditorUIStore.getState().trackingOpen).toBe(false);
    // While a run goes, the panel has no band, and Escape leaves it open.
    useEditorUIStore.setState({ trackingOpen: true, trackRangePreview: null });
    press('Escape');
    expect(useEditorUIStore.getState().trackingOpen).toBe(true);
    useEditorUIStore.setState({ trackingOpen: false });
  });

  it('Delete removes the selected annotation owned by the current user', () => {
    const a = {
      id: 'a',
      labelId: 'l',
      labelName: 'L',
      labelColor: '#fff',
      frameNumber: 5,
      type: 'point',
      geometry: [[1, 1]],
      groupId: null,
      instanceId: null,
      source: 'manual',
      visible: true,
      createdById: 'u1',
    } as EditorAnnotation;
    useAnnotationStore.setState({ annotations: [a], selectedAnnotationId: 'a' });
    renderHook(() => useEditorShortcuts(baseParams()));
    press('Delete');
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    expect(useAnnotationStore.getState().selectedAnnotationId).toBeNull();
  });

  it("does not delete another user's annotation", () => {
    const a = {
      id: 'a',
      labelId: 'l',
      labelName: 'L',
      labelColor: '#fff',
      frameNumber: 5,
      type: 'point',
      geometry: [[1, 1]],
      groupId: null,
      instanceId: null,
      source: 'manual',
      visible: true,
      createdById: 'someone-else',
    } as EditorAnnotation;
    useAnnotationStore.setState({ annotations: [a], selectedAnnotationId: 'a' });
    renderHook(() => useEditorShortcuts(baseParams()));
    press('Delete');
    expect(useAnnotationStore.getState().annotations).toHaveLength(1); // unchanged
  });

  it('Delete while read-only keeps the shape and the selection, and says why', () => {
    const a = {
      id: 'a',
      labelId: 'l',
      labelName: 'L',
      labelColor: '#fff',
      frameNumber: 5,
      type: 'point',
      geometry: [[1, 1]],
      groupId: null,
      instanceId: null,
      source: 'manual',
      visible: true,
      createdById: 'u1',
    } as EditorAnnotation;
    useAnnotationStore.setState({
      annotations: [a],
      selectedAnnotationId: 'a',
      readOnly: true,
      readOnlyMessage: 'Loading a newer version',
    });
    useToastStore.setState({ toasts: [] });
    renderHook(() => useEditorShortcuts(baseParams()));
    press('Delete');
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
    expect(useAnnotationStore.getState().selectedAnnotationId).toBe('a');
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
      'Loading a newer version',
    );
  });

  it('Alt+J turns Cut shape on, also from a Mac, where Option+J types "∆"', () => {
    renderHook(() => useEditorShortcuts(baseParams()));
    press('j', { code: 'KeyJ', altKey: true });
    expect(useEditorUIStore.getState().activeTool).toBe('slice');
    useEditorUIStore.setState({ activeTool: 'select' });
    press('∆', { code: 'KeyJ', altKey: true });
    expect(useEditorUIStore.getState().activeTool).toBe('slice');
    // J alone is not the shortcut.
    useEditorUIStore.setState({ activeTool: 'select' });
    press('j', { code: 'KeyJ' });
    expect(useEditorUIStore.getState().activeTool).toBe('select');
  });

  it('F1 toggles the keybind help', () => {
    const setShowKeybinds = vi.fn();
    renderHook(() => useEditorShortcuts(baseParams({ setShowKeybinds })));
    press('F1');
    expect(setShowKeybinds).toHaveBeenCalledOnce();
  });

  it('ignores shortcuts while typing in an input', () => {
    renderHook(() => useEditorShortcuts(baseParams()));
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }));
    expect(usePlaybackStore.getState().currentFrame).toBe(5); // unchanged
    input.remove();
  });
});

describe('A/D timeline-aware annotation jumps', () => {
  const mkAnn = (id: string, labelId: string, frameNumber: number): EditorAnnotation => ({
    id,
    labelId,
    labelName: labelId,
    labelColor: '#fff',
    frameNumber,
    type: labelId === 'evt' ? 'tag' : 'point',
    geometry: [],
    groupId: null,
    instanceId: null,
    source: 'manual',
    visible: true,
    createdById: 'u1',
  });

  const labels = [
    { id: 'shp', name: 'Box', color: '#00f', label_type: 'shape' },
    { id: 'evt', name: 'Fall', color: '#f00', label_type: 'event' },
  ];

  beforeEach(() => {
    usePlaybackStore.setState({ totalFrames: 50, currentFrame: 10, keyframes: null });
    useAnnotationStore.setState({
      annotations: [mkAnn('s1', 'shp', 4), mkAnn('s2', 'shp', 15), mkAnn('e1', 'evt', 12)],
    });
    useEditorUIStore.setState({
      timelineFilterMode: 'all',
      timelineCustomLabels: new Set(),
      hiddenAnnotatorIds: new Set(),
    });
  });

  it('D jumps to the next visible annotation, A back to the previous', () => {
    renderHook(() => useEditorShortcuts(baseParams({ labels: labels as never })));
    press('d');
    expect(usePlaybackStore.getState().currentFrame).toBe(12);
    press('d');
    expect(usePlaybackStore.getState().currentFrame).toBe(15);
    press('a');
    expect(usePlaybackStore.getState().currentFrame).toBe(12);
  });

  it('with the timeline filtered to shapes, D skips event frames', () => {
    useEditorUIStore.setState({ timelineFilterMode: 'shapes' });
    renderHook(() => useEditorShortcuts(baseParams({ labels: labels as never })));
    press('d');
    expect(usePlaybackStore.getState().currentFrame).toBe(15); // skipped evt@12
  });

  it('with the timeline filtered to events, A/D walk only event frames', () => {
    useEditorUIStore.setState({ timelineFilterMode: 'events' });
    renderHook(() => useEditorShortcuts(baseParams({ labels: labels as never })));
    press('d');
    expect(usePlaybackStore.getState().currentFrame).toBe(12);
    press('d'); // no further event annotation: stays put
    expect(usePlaybackStore.getState().currentFrame).toBe(12);
  });

  it('on a sampled clip, A/D walk the sampled set', () => {
    useAnnotationStore.setState({ annotations: [] });
    usePlaybackStore.setState({ keyframes: [0, 10, 20, 30], currentFrame: 10 });
    renderHook(() => useEditorShortcuts(baseParams({ labels: labels as never })));
    press('d');
    expect(usePlaybackStore.getState().currentFrame).toBe(20);
    press('a');
    expect(usePlaybackStore.getState().currentFrame).toBe(10);
  });

  // On a sampled clip, an annotated frame between two sampled frames must not take
  // over the jump; otherwise the unannotated sampled frames (the ones still needing
  // work) would be skipped.
  it('on a sampled clip, A/D ignore annotations that are not sampled frames', () => {
    useAnnotationStore.setState({ annotations: [mkAnn('mid', 'shp', 15)] });
    usePlaybackStore.setState({ keyframes: [0, 10, 20, 30], currentFrame: 10 });
    renderHook(() => useEditorShortcuts(baseParams({ labels: labels as never })));
    press('d');
    expect(usePlaybackStore.getState().currentFrame).toBe(20); // not 15
  });

  it('on a sampled clip, Q/E still step single frames off the set', () => {
    usePlaybackStore.setState({ keyframes: [0, 10, 20, 30], currentFrame: 10 });
    renderHook(() => useEditorShortcuts(baseParams({ labels: labels as never })));
    press('e');
    expect(usePlaybackStore.getState().currentFrame).toBe(11); // not 20
    press('q');
    expect(usePlaybackStore.getState().currentFrame).toBe(10);
  });

  it('on a sampled clip, C/V step 10 real frames', () => {
    usePlaybackStore.setState({ keyframes: [0, 10, 20, 30], currentFrame: 12 });
    renderHook(() => useEditorShortcuts(baseParams({ labels: labels as never })));
    press('v');
    expect(usePlaybackStore.getState().currentFrame).toBe(22); // not the last sampled frame
    press('c');
    expect(usePlaybackStore.getState().currentFrame).toBe(12);
  });
});

describe('acting on what you can see, and only that', () => {
  const mk = (id: string, frameNumber: number, type: EditorAnnotation['type'] = 'polygon') =>
    ({
      id,
      labelId: 'l1',
      labelName: 'Thing',
      labelColor: '#fff',
      frameNumber,
      type,
      geometry: [],
      source: 'manual',
      visible: true,
      createdById: 'u1',
    }) as EditorAnnotation;

  beforeEach(() => {
    useEditorUIStore.setState({ workspaceMode: 'standard', eventRangeStart: null });
    useAnnotationStore.setState({ hoveredAnnotationId: null, hoveredVertex: null });
  });

  it('stepping to another frame drops the hover, so R deletes nothing', () => {
    // Rest the cursor on a polygon, press E, then press R. The shape unmounts
    // without a mouse event, so the frame change itself must clear the hover;
    // otherwise R would delete the PREVIOUS frame's shape with nothing visible
    // changing.
    useAnnotationStore.setState({ annotations: [mk('p1', 5)], hoveredAnnotationId: 'p1' });
    usePlaybackStore.setState({ currentFrame: 5 });
    renderHook(() => useEditorShortcuts(baseParams()));
    press('e');
    expect(useAnnotationStore.getState().hoveredAnnotationId).toBeNull();
    press('r');
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });

  it('R refuses a hover pointing at another frame even if it somehow survives', () => {
    // A second safeguard besides clearing the hover on a frame change: a hover set
    // directly in the store (no navigation) must still not delete what the frame
    // does not show.
    useAnnotationStore.setState({ annotations: [mk('p1', 5)] });
    usePlaybackStore.setState({ currentFrame: 7 });
    useAnnotationStore.setState({ hoveredAnnotationId: 'p1' });
    renderHook(() => useEditorShortcuts(baseParams()));
    press('r');
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
    expect(useAnnotationStore.getState().hoveredAnnotationId).toBeNull();
  });

  it('R refuses a hover whose annotation the current mode hides', () => {
    useAnnotationStore.setState({ annotations: [mk('t1', 5, 'tag')] });
    usePlaybackStore.setState({ currentFrame: 5 });
    useAnnotationStore.setState({ hoveredAnnotationId: 't1' });
    useEditorUIStore.setState({ workspaceMode: 'standard' });
    renderHook(() => useEditorShortcuts(baseParams()));
    press('r');
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });

  it('R still deletes a genuinely hovered shape on this frame', () => {
    useAnnotationStore.setState({ annotations: [mk('p1', 5)] });
    usePlaybackStore.setState({ currentFrame: 5 });
    useAnnotationStore.setState({ hoveredAnnotationId: 'p1' });
    renderHook(() => useEditorShortcuts(baseParams()));
    press('r');
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });

  it('[ and ] do nothing outside Events mode', () => {
    // Started from Shapes mode, the resulting tags would not be visible, and a user
    // repeating the keys because nothing seemed to happen would create duplicates.
    renderHook(() => useEditorShortcuts(baseParams()));
    press('[');
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
    useEditorUIStore.setState({ workspaceMode: 'events' });
    press('[');
    expect(useEditorUIStore.getState().eventRangeStart).toBe(5);
  });

  // Windows reports AltGr as Ctrl+Alt, and French, German, Spanish and Nordic
  // keyboards type [ and ] with it: they went to the Ctrl shortcuts and did nothing.
  it('takes [ and ] typed with AltGr, and keeps Ctrl+Z an undo', () => {
    useEditorUIStore.setState({ workspaceMode: 'events' });
    const setShowLabelPopover = vi.fn();
    renderHook(() => useEditorShortcuts(baseParams({ setShowLabelPopover })));
    const altGr = { ctrlKey: true, altKey: true, modifierAltGraph: true };
    press('[', altGr);
    expect(useEditorUIStore.getState().eventRangeStart).toBe(5);
    press(']', altGr);
    expect(setShowLabelPopover).toHaveBeenCalledWith('mark_end');
    const undo = vi.spyOn(useAnnotationStore.getState(), 'undo');
    press('z', { ctrlKey: true });
    expect(undo).toHaveBeenCalled();
  });

  // On a CT scan the toast after ] said "Pick an event label".
  it('asks for an event label after ], or a slice mark label on a CT scan', () => {
    useEditorUIStore.setState({ workspaceMode: 'events' });
    const messages = () => useToastStore.getState().toasts.map((t) => t.message);
    renderHook(() => useEditorShortcuts(baseParams()));
    press('[');
    press(']');
    expect(messages()).toContain('Pick an event label (1-9) to tag the range');
    useScanStore.getState().setIsScan(true);
    try {
      useToastStore.setState({ toasts: [] });
      press('[');
      press(']');
      expect(messages()).toContain('Pick a slice mark label (1-9) to mark the range');
    } finally {
      useScanStore.getState().setIsScan(false);
    }
  });

  it('number keys never offer the tag tool in Shapes mode', () => {
    const setShowLabelPopover = vi.fn();
    renderHook(() => useEditorShortcuts(baseParams({ setShowLabelPopover })));
    press('5'); // 5 = the tag tool
    expect(setShowLabelPopover).not.toHaveBeenCalled();
    press('1'); // 1 = polygon, fine in Shapes mode
    expect(setShowLabelPopover).toHaveBeenCalledWith('polygon');
  });

  it('W does not restore a shape tool while Events mode is showing', () => {
    // In Events mode, W must not bring back the polygon tool: a finished shape
    // would not be visible there, but Save would still store it.
    useEditorUIStore.setState({
      workspaceMode: 'events',
      activeTool: 'select',
      previousTool: 'polygon',
    });
    renderHook(() => useEditorShortcuts(baseParams()));
    press('w');
    expect(useEditorUIStore.getState().activeTool).toBe('select');
  });

  // W remembers the brush and the eraser as the previous tool, like any other tool.
  it.each(['paint', 'erase'] as const)(
    'W switches from %s to Select and back again, with its label',
    (tool) => {
      useEditorUIStore.setState({
        workspaceMode: 'standard',
        activeTool: tool,
        activeLabelId: 'kidney',
        activeLabelName: 'Kidney',
        activeLabelColor: '#0f0',
        previousTool: null,
      });
      renderHook(() => useEditorShortcuts(baseParams()));
      press('w');
      expect(useEditorUIStore.getState().activeTool).toBe('select');
      useEditorUIStore.setState({ activeLabelId: null });
      press('w');
      expect(useEditorUIStore.getState().activeTool).toBe(tool);
      expect(useEditorUIStore.getState().activeLabelId).toBe('kidney');
    },
  );

  it('undoing an events-only step while in Shapes mode says so', () => {
    useEditorUIStore.setState({ workspaceMode: 'events' });
    useAnnotationStore.getState().addEventRange({ id: 'l1', name: 'T', color: '#fff' }, 1, 3, null);
    useEditorUIStore.setState({ workspaceMode: 'standard' });
    renderHook(() => useEditorShortcuts(baseParams()));
    useToastStore.setState({ toasts: [] });
    press('z', { ctrlKey: true });
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.message).toMatch(/Undid 1 event tag/);
  });
});

describe("keys on another person's shape", () => {
  // R, Delete and T show why the shape is not changed, as a drag on it does.
  const theirs: EditorAnnotation = {
    id: 'theirs',
    labelId: 'l1',
    labelName: 'Organ',
    labelColor: '#0f0',
    frameNumber: 5,
    type: 'bounding_box',
    geometry: [
      [0, 0],
      [5, 5],
    ],
    groupId: null,
    instanceId: null,
    source: 'manual',
    visible: true,
    createdById: 'u2',
  };
  const said =
    "You can't edit an annotator's shape. The final set is built from it in the Final tab.";

  // Each press happens a minute after the previous one, because the notice is shown
  // at most once every 3 s.
  let later = Date.now();
  it.each([['Delete'], ['t'], ['r']])('%s leaves the shape and shows why', (key) => {
    vi.useFakeTimers();
    later += 60_000;
    vi.setSystemTime(later);
    try {
      useEditorUIStore.setState({ workspaceMode: 'standard' });
      useAnnotationStore.setState({
        annotations: [theirs],
        selectedAnnotationId: key === 'r' ? null : 'theirs',
        hoveredAnnotationId: key === 'r' ? 'theirs' : null,
        hoveredVertex: null,
        finalLayer: false,
      });
      useToastStore.setState({ toasts: [] });
      renderHook(() => useEditorShortcuts(baseParams()));
      press(key);
      expect(useAnnotationStore.getState().annotations).toHaveLength(1);
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([said]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('redo', () => {
  // Ctrl+Y is the usual redo shortcut on Windows and Linux.
  it('Ctrl+Y redoes, as Ctrl+Shift+Z does', () => {
    useEditorUIStore.setState({ workspaceMode: 'standard' });
    const point = {
      id: 'p1',
      labelId: 'l1',
      labelName: 'Ball',
      labelColor: '#0f0',
      frameNumber: 5,
      type: 'point',
      geometry: [[1, 1]],
      groupId: null,
      instanceId: null,
      source: 'manual',
      visible: true,
    } as EditorAnnotation;
    useAnnotationStore.getState().addAnnotation(point);
    renderHook(() => useEditorShortcuts(baseParams()));
    press('z', { ctrlKey: true });
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    press('y', { ctrlKey: true });
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });
});

describe('moving while the video plays', () => {
  // Home, End, Q/E and C/V also work while the video plays: they pause it and move.
  it.each([
    ['home', 0],
    ['end', 9],
    ['q', 4],
    ['e', 6],
    ['c', 0],
    ['v', 9],
  ])('%s stops the video and goes there', (key, frame) => {
    const pause = vi.fn();
    usePlaybackStore.setState({
      currentFrame: 5,
      isPlaying: true,
      videoElement: { pause } as unknown as HTMLVideoElement,
    });
    renderHook(() => useEditorShortcuts(baseParams()));
    press(key === 'home' ? 'Home' : key === 'end' ? 'End' : key);
    expect(usePlaybackStore.getState().isPlaying).toBe(false);
    expect(pause).toHaveBeenCalled();
    expect(usePlaybackStore.getState().currentFrame).toBe(frame);
    usePlaybackStore.setState({ videoElement: null });
  });
});

describe('undo on another frame', () => {
  // Ctrl+Z on frame 55 can remove a box on frame 52, out of sight, so a toast says
  // what was undone and on which frame.
  it('says what it undid and on which frame, and what it redid', () => {
    useEditorUIStore.setState({ workspaceMode: 'standard' });
    usePlaybackStore.setState({ currentFrame: 2 });
    const box: EditorAnnotation = {
      id: 'box',
      labelId: 'l1',
      labelName: 'Organ',
      labelColor: '#0f0',
      frameNumber: 2,
      type: 'bounding_box',
      geometry: [
        [0, 0],
        [5, 5],
      ],
      groupId: null,
      instanceId: null,
      source: 'manual',
      visible: true,
    };
    useAnnotationStore.getState().pushUndo();
    useAnnotationStore.setState({ annotations: [box] });
    usePlaybackStore.setState({ currentFrame: 5 });
    renderHook(() => useEditorShortcuts(baseParams()));
    useToastStore.setState({ toasts: [] });
    press('z', { ctrlKey: true });
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      'Undid 1 shape on frame 2',
    ]);
    press('z', { ctrlKey: true, shiftKey: true });
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
      'Redid 1 shape on frame 2',
    );
  });
});

describe('keys pressed in a list', () => {
  function pressIn(el: HTMLElement, key: string, opts: Partial<KeyboardEventInit> = {}) {
    document.body.appendChild(el);
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...opts }));
    el.remove();
  }

  function ownKeysList() {
    const list = document.createElement('select');
    list.dataset.ownKeys = '';
    return list;
  }

  it('in a list that keeps its own keys, a letter picks an entry instead of running its shortcut', () => {
    renderHook(() => useEditorShortcuts(baseParams()));
    pressIn(ownKeysList(), 'e');
    expect(usePlaybackStore.getState().currentFrame).toBe(5);
  });

  it('Ctrl+S still saves', () => {
    const handleSave = vi.fn();
    renderHook(() => useEditorShortcuts(baseParams({ handleSave })));
    pressIn(ownKeysList(), 's', { ctrlKey: true });
    expect(handleSave).toHaveBeenCalledOnce();
  });
});

describe('finishing a polygon extension with W', () => {
  it('gives back the same annotation with its new outline, and nothing comes back afterwards', () => {
    const original = {
      id: 'poly',
      labelId: 'l1',
      labelName: 'Hand',
      labelColor: '#f00',
      frameNumber: 5,
      type: 'polygon',
      geometry: [
        [0, 0],
        [4, 0],
        [4, 4],
      ],
      groupId: 3,
      instanceId: 1,
      source: 'manual',
      visible: true,
      createdById: 'u1',
    } as EditorAnnotation;
    const s = useAnnotationStore.getState();
    s.setAnnotations([original]);
    // What the canvas does when a click lands on one of the polygon's vertices.
    s.startExtension(original, original.geometry);
    useAnnotationStore.getState().addDrawingPoint([2, 6]);
    useEditorUIStore.setState({ activeTool: 'polygon' });
    renderHook(() => useEditorShortcuts(baseParams()));

    press('w');

    const after = useAnnotationStore.getState();
    expect(after.extendSource).toBeNull();
    expect(after.annotations).toHaveLength(1);
    // The same id, so the save updates the row, and a reviewer's verdict on it or a
    // correction's link to it is kept (a new id would delete both).
    expect(after.annotations[0]!.id).toBe('poly');
    expect(after.annotations[0]!.createdById).toBe('u1');
    expect(after.annotations[0]!.geometry).toHaveLength(4);
    expect(after.annotations[0]!.labelName).toBe('Hand');
    expect(after.annotations[0]!.groupId).toBe(3);
    // A later Escape (or tool switch) must not bring the original back.
    after.clearDrawingPoints();
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
    // One Ctrl+Z restores the polygon as it was, instead of removing it.
    press('z', { ctrlKey: true });
    const undone = useAnnotationStore.getState().annotations;
    expect(undone.map((a) => a.id)).toEqual(['poly']);
    expect(undone[0]!.geometry).toHaveLength(3);
  });
});

describe('Ctrl+Z while a polygon is half drawn', () => {
  it('takes back its last point and leaves the shape before it alone', () => {
    const earlier = {
      id: 'earlier',
      labelId: 'l1',
      labelName: 'Hand',
      labelColor: '#f00',
      frameNumber: 2,
      type: 'point',
      geometry: [[1, 1]],
      source: 'manual',
      visible: true,
      createdById: 'u1',
    } as EditorAnnotation;
    useAnnotationStore.setState({ annotations: [], drawingPoints: [], extendSource: null });
    useAnnotationStore.getState().addAnnotation(earlier);
    useEditorUIStore.setState({ activeTool: 'polygon' });
    useAnnotationStore.getState().addDrawingPoint([10, 10]);
    useAnnotationStore.getState().addDrawingPoint([20, 10]);
    renderHook(() => useEditorShortcuts(baseParams()));
    press('z', { ctrlKey: true });
    expect(useAnnotationStore.getState().drawingPoints).toEqual([[10, 10]]);
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });
});

describe('Ctrl+S while read-only', () => {
  it('sends no save, and says why', () => {
    // On an annotator's sample in review, no save request is sent (the server
    // would refuse it with a 409).
    const handleSave = vi.fn();
    useAnnotationStore.setState({
      readOnly: true,
      readOnlyMessage: 'This sample is read-only while it is under review.',
    });
    useToastStore.setState({ toasts: [] });
    // Move past the notice's three-second interval (an earlier test showed one).
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    renderHook(() => useEditorShortcuts(baseParams({ handleSave })));
    press('s', { ctrlKey: true });
    now.mockRestore();
    expect(handleSave).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
      'This sample is read-only while it is under review.',
    );
  });
});

describe('event keys on a frame that already has the tag', () => {
  const labels = [{ id: 'ev1', name: 'Fall', color: '#f00', label_type: 'event' }];

  beforeEach(() => {
    useAnnotationStore.setState({ annotations: [], drawingPoints: [], extendSource: null });
    useEditorUIStore.setState({
      workspaceMode: 'events',
      eventRangeStart: null,
      autoAdvanceOnTag: false,
    });
    usePlaybackStore.setState({ currentFrame: 5, totalFrames: 10, keyframes: null });
  });

  const tagsOnFrame = () =>
    useAnnotationStore
      .getState()
      .annotations.filter((a) => a.type === 'tag' && a.labelId === 'ev1' && a.frameNumber === 5);

  it('toggles the tag, as the label row in the Labels tab does, never stacking copies', () => {
    // Three presses with auto-advance off add, remove and add again; they never
    // make three identical tags.
    renderHook(() => useEditorShortcuts(baseParams({ labels: labels as never })));
    press('1');
    expect(tagsOnFrame()).toHaveLength(1);
    press('1');
    expect(tagsOnFrame()).toHaveLength(0);
    press('1');
    expect(tagsOnFrame()).toHaveLength(1);
  });

  it('a repeating key (kept pressed) never removes the tag again', () => {
    renderHook(() => useEditorShortcuts(baseParams({ labels: labels as never })));
    press('1');
    press('1', { repeat: true });
    press('1', { repeat: true });
    expect(tagsOnFrame()).toHaveLength(1);
  });

  it('leaves a tag spanning several frames whole', () => {
    useAnnotationStore.setState({
      annotations: [
        {
          id: 'span',
          labelId: 'ev1',
          labelName: 'Fall',
          labelColor: '#f00',
          frameNumber: 2,
          frameStart: 2,
          frameEnd: 8,
          type: 'tag',
          geometry: [],
          source: 'manual',
          visible: true,
          createdById: 'u1',
        },
      ],
    });
    renderHook(() => useEditorShortcuts(baseParams({ labels: labels as never })));
    useToastStore.setState({ toasts: [] });
    press('1');
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['span']);
    // A toast explains how to remove frames from the range.
    const toasts = useToastStore.getState().toasts;
    expect(toasts.map((t) => t.message)).toEqual([
      expect.stringMatching(
        /already tagged .Fall., by your range of frames 2 to 8.*Delete across frames/,
      ),
    ]);
  });

  it('Enter adds no second tag on a frame that has it', () => {
    useEditorUIStore.setState({ activeLabelId: 'ev1', activeLabelName: 'Fall' });
    renderHook(() => useEditorShortcuts(baseParams({ labels: labels as never })));
    press('Enter');
    press('Enter');
    expect(tagsOnFrame()).toHaveLength(1);
  });
});
