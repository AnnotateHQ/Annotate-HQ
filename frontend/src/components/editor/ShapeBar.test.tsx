import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Point } from '@/lib/geometry';
import ShapeBar from './ShapeBar';
import { useAuthStore } from '@/stores/authStore';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  type EditorAnnotation,
} from '@/stores/editor';

/** A blob outlined along the pixel grid, with many points, as TotalSegmentator draws it. */
function stairs(cx: number): Point[] {
  const out: Point[] = [];
  for (let a = 0; a < 80; a++) {
    const angle = (a / 80) * 2 * Math.PI;
    out.push([Math.round(cx + 30 * Math.cos(angle)), Math.round(200 + 30 * Math.sin(angle))]);
  }
  return out;
}

function outline(
  id: string,
  frame: number,
  over: Partial<EditorAnnotation> = {},
): EditorAnnotation {
  return {
    id,
    labelId: 'liver',
    labelName: 'Liver',
    labelColor: '#a855f7',
    frameNumber: frame,
    type: 'polygon',
    geometry: stairs(200),
    source: 'segmented',
    visible: true,
    createdById: 'u1',
    ...over,
  };
}

const ann = () => useAnnotationStore.getState();
const byId = (id: string) => ann().annotations.find((a) => a.id === id)!;

function show(id = 'a') {
  return render(<ShapeBar shape={byId(id)} unitsPerPixel={1} />);
}

/** Moves the slider to a step from its right end (every point kept). */
const slide = (step: number) =>
  fireEvent.change(screen.getByRole('slider', { name: 'Points' }), {
    target: { value: String(9 - step) },
  });

describe('ShapeBar', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    usePlaybackStore.setState({ currentFrame: 4 });
    useEditorUIStore.setState({
      activeTool: 'select',
      workspaceMode: 'standard',
      redrawArmed: false,
    });
    useAnnotationStore.setState({
      annotations: [
        outline('a', 4),
        outline('b', 4, { geometry: stairs(400) }),
        outline('c', 9),
        outline('other-label', 4, { labelId: 'kidney', labelName: 'Kidney' }),
        outline('someone-else', 4, { createdById: 'u2' }),
      ],
      selectedAnnotationId: 'a',
      outlinePreview: null,
      undoStack: [],
      redoStack: [],
      readOnly: false,
      shapesLocked: null,
      isDirty: false,
    });
  });

  it('shows the points, and a preview of fewer points that changes nothing until Apply', () => {
    show();
    expect(screen.getByTestId('shape-bar-points')).toHaveTextContent('80 points');
    // At its right end, every point is kept; to the left, fewer.
    const slider = screen.getByRole('slider', { name: 'Points' });
    expect(slider).toHaveValue('9');
    expect(slider).toHaveAttribute('max', '9');
    slide(4); // 1 px
    const preview = ann().outlinePreview!;
    const reduced = preview.get('a')!;
    expect(reduced.length).toBeLessThan(80);
    expect(screen.getByTestId('shape-bar-points')).toHaveTextContent(
      `${reduced.length} of 80 points · up to 1 px from the outline`,
    );
    expect(byId('a').geometry).toHaveLength(80);
    expect(ann().isDirty).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(byId('a').geometry).toEqual(reduced);
    // Changed by hand: a later TotalSegmentator run does not replace it.
    expect(byId('a').source).toBe('manual');
    expect(byId('b').geometry).toHaveLength(80);
    expect(ann().outlinePreview).toBeNull();
    expect(ann().undoStack).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    expect(slider).toHaveValue('9');

    act(() => {
      ann().undo();
    });
    expect(byId('a').geometry).toHaveLength(80);
  });

  it('gives the outline back as it was on Cancel', () => {
    show();
    slide(6);
    expect(ann().outlinePreview).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(ann().outlinePreview).toBeNull();
    expect(byId('a').geometry).toHaveLength(80);
    expect(ann().undoStack).toHaveLength(0);
  });

  it('reduces every outline of the label on this frame, or on every frame, in one step', () => {
    show();
    const scope = screen.getByRole('combobox', { name: 'Outlines changed' });
    expect(screen.getByRole('option', { name: 'Liver on this frame' })).toBeInTheDocument();
    fireEvent.change(scope, { target: { value: 'frame' } });
    slide(4);
    expect([...ann().outlinePreview!.keys()].sort()).toEqual(['a', 'b']);
    expect(screen.getByTestId('shape-bar-points')).toHaveTextContent(/of 160 points on 2 shapes/);

    fireEvent.change(scope, { target: { value: 'every' } });
    expect([...ann().outlinePreview!.keys()].sort()).toEqual(['a', 'b', 'c']);
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    for (const id of ['a', 'b', 'c']) expect(byId(id).geometry.length).toBeLessThan(80);
    // Another label, and someone else's outline, stay as they are.
    expect(byId('other-label').geometry).toHaveLength(80);
    expect(byId('someone-else').geometry).toHaveLength(80);
    expect(ann().undoStack).toHaveLength(1);
  });

  it('changes nothing while the editor is read-only', () => {
    show();
    slide(4);
    act(() => useAnnotationStore.setState({ readOnly: true, readOnlyMessage: 'In review.' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(byId('a').geometry).toHaveLength(80);
  });

  it('arms Redraw part, picks the cut tool, and deletes the outline', () => {
    const view = show();
    const redraw = screen.getByRole('button', { name: 'Redraw part' });
    fireEvent.click(redraw);
    expect(useEditorUIStore.getState().redrawArmed).toBe(true);
    expect(redraw).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Click a dot of the outline to start')).toBeInTheDocument();
    fireEvent.click(redraw);
    expect(useEditorUIStore.getState().redrawArmed).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Cut in two' }));
    expect(useEditorUIStore.getState().activeTool).toBe('slice');

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(ann().annotations.some((a) => a.id === 'a')).toBe(false);
    expect(ann().selectedAnnotationId).toBeNull();
    view.unmount();
  });

  it('clears its preview and Redraw part when it closes', () => {
    const view = show();
    slide(4);
    fireEvent.click(screen.getByRole('button', { name: 'Redraw part' }));
    view.unmount();
    expect(ann().outlinePreview).toBeNull();
    expect(useEditorUIStore.getState().redrawArmed).toBe(false);
  });
});
