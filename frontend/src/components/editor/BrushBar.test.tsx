import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import BrushBar from './BrushBar';
import { brushLabelPicked } from '../../hooks/editor/scanCorrectAction';
import { useAnnotationStore, useEditorUIStore } from '../../stores/editor';
import type { EditorAnnotation } from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';

const liver = {
  id: 'a1',
  labelId: 'liver',
  labelName: 'Liver',
  labelColor: '#f00',
  frameNumber: 0,
  type: 'polygon',
  geometry: [],
  instanceId: 2,
  source: 'manual',
  visible: true,
} as EditorAnnotation;

beforeEach(() => {
  useAnnotationStore.setState({ annotations: [], selectedAnnotationId: null });
  useEditorUIStore.setState({ activeTool: 'paint', activeLabelId: null });
});

/**
 * The strip shows only the tool and its brush size: the label is picked as for
 * the other tools, and the editor's other shortcuts keep working while Paint
 * or Erase is active.
 */
describe('BrushBar', () => {
  it('shows only the tool and its brush size, with no list of objects or labels', () => {
    useEditorUIStore.setState({
      activeLabelId: 'liver',
      activeLabelName: 'Liver',
      activeLabelColor: '#f00',
    });
    render(<BrushBar />);
    expect(screen.getByTestId('brush-bar')).toHaveTextContent('Paint');
    expect(screen.queryByText(/new object|all of yours|Selected:|Liver/)).toBeNull();
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
  });

  // WebKit draws a native list's white text on its own white box, so the list
  // uses the page's dark style (index.css select-dark).
  it('has a solid background, as the other tool strips', () => {
    render(<BrushBar />);
    const bar = screen.getByTestId('brush-bar');
    expect(bar).toHaveClass('bg-[#1e293b]');
    expect(bar.className).not.toMatch(/bg-\[#1e293b\]\//);
  });

  it('draws its list dark in every browser', () => {
    render(<BrushBar />);
    expect(screen.getByLabelText('Brush size')).toHaveClass('select-dark');
  });

  it('shows the status of a server run at its end, as the Polygon strip does', () => {
    render(<BrushBar status={<span>Your TotalSegmentator 45%</span>} />);
    expect(screen.getByText('Your TotalSegmentator 45%')).toBeInTheDocument();
  });

  it('gives the keys back once a brush size is picked with the mouse', () => {
    render(<BrushBar />);
    const size = screen.getByLabelText('Brush size');
    size.focus();
    fireEvent.pointerDown(size);
    fireEvent.change(size, { target: { value: '10' } });
    expect(useScanStore.getState().brushMm).toBe(10);
    expect(document.activeElement).not.toBe(size);
  });

  it('and after Enter, not after each arrow', async () => {
    render(<BrushBar />);
    const size = screen.getByLabelText('Brush size');
    size.focus();
    fireEvent.keyDown(size, { key: 'ArrowDown' });
    fireEvent.change(size, { target: { value: '20' } });
    expect(document.activeElement).toBe(size);
    fireEvent.keyDown(size, { key: 'Enter' });
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).not.toBe(size);
  });
});

describe('a label picked for Paint or Erase', () => {
  it('keeps a selected object of that label, to paint into it', () => {
    useAnnotationStore.setState({ annotations: [liver], selectedAnnotationId: 'a1' });
    brushLabelPicked('liver');
    expect(useAnnotationStore.getState().selectedAnnotationId).toBe('a1');
  });

  it('deselects an object of another label, so the strokes make a new object', () => {
    useAnnotationStore.setState({ annotations: [liver], selectedAnnotationId: 'a1' });
    brushLabelPicked('kidney');
    expect(useAnnotationStore.getState().selectedAnnotationId).toBeNull();
  });
});
