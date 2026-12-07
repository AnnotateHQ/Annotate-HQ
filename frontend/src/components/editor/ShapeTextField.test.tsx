import { describe, it, expect, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import ShapeTextField from './ShapeTextField';
import { useAnnotationStore, useEditorUIStore, type EditorAnnotation } from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';

/** A short text on a shape, such as "left hand". */

const shape = (id: string, over: Partial<EditorAnnotation> = {}): EditorAnnotation => ({
  id,
  labelId: 'hand',
  labelName: 'Hand',
  labelColor: '#f00',
  frameNumber: 0,
  type: 'polygon',
  geometry: [
    [0, 0],
    [10, 0],
    [10, 10],
  ],
  groupId: 1,
  source: 'manual',
  createdById: 'me',
  visible: true,
  ...over,
});

const held = () => useAnnotationStore.getState().annotations;

function show(readOnly = false) {
  const a = held()[0]!;
  render(<ShapeTextField id="t" shape={a} readOnly={readOnly} />);
  return screen.getByRole('textbox');
}

describe('ShapeTextField', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'me' } } as never);
    useAnnotationStore.setState({
      annotations: [shape('a'), shape('b', { frameNumber: 7 })],
      undoStack: [],
      redoStack: [],
      readOnly: false,
      shapesLocked: null,
      isDirty: false,
    });
    useEditorUIStore.setState({ shapeTextFor: null });
  });

  it('saves on Enter, on every shape of the object', () => {
    const field = show();
    fireEvent.change(field, { target: { value: 'left hand' } });
    // Not yet: typing alone saves nothing.
    expect(held()[0]!.text).toBeUndefined();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(held().map((a) => a.text)).toEqual(['left hand', 'left hand']);
  });

  it('saves when the field is left', () => {
    const field = show();
    fireEvent.change(field, { target: { value: 'right hand' } });
    fireEvent.blur(field);
    expect(held()[1]!.text).toBe('right hand');
  });

  it('takes back what was typed with Esc', async () => {
    const field = show();
    fireEvent.change(field, { target: { value: 'left hand' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(field).toHaveValue('');
    fireEvent.blur(field);
    expect(held().every((a) => !a.text)).toBe(true);
  });

  it('leaves Enter and Esc to an input method composing a word', () => {
    const field = show();
    fireEvent.change(field, { target: { value: 'left hand' } });
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
    expect(field).toHaveValue('left hand');
    expect(held()[0]!.text).toBeUndefined();
  });

  it("shows the object's text and updates when it changes", () => {
    useAnnotationStore.setState({ annotations: [shape('a'), shape('b', { text: 'left hand' })] });
    const field = show();
    expect(field).toHaveValue('left hand');
    act(() => {
      useAnnotationStore.getState().setObjectText('b', 'right hand');
    });
    expect(field).toHaveValue('right hand');
  });

  it('takes the focus when asked from the canvas menu', () => {
    const field = show();
    act(() => useEditorUIStore.getState().setShapeTextFor('a'));
    expect(field).toHaveFocus();
    expect(useEditorUIStore.getState().shapeTextFor).toBeNull();
  });

  it('saves nothing when read-only, as on another user’s shape', () => {
    const field = show(true);
    expect(field).toHaveAttribute('readonly');
    fireEvent.change(field, { target: { value: 'left hand' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(held().every((a) => !a.text)).toBe(true);
  });
});
