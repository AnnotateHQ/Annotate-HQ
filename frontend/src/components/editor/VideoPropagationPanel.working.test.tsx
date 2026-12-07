import { describe, it, expect, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// While a propagation runs, the panel tells the user what they can do in the
// meantime.
const state = vi.hoisted(() => ({ step: 'capturing', reset: vi.fn(), start: vi.fn() }));
vi.mock('../../hooks/useVideoPropagation', () => ({
  useVideoPropagation: () => ({
    step: state.step,
    error: null,
    progress: 'Working…',
    usedFinetune: false,
    startFromPolygon: state.start,
    acceptResults: vi.fn(),
    reset: state.reset,
  }),
}));
vi.mock('../../api/ai', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchPropagationLimit: async () => ({ max_frames: 601, ceiling: 601, limiting: 'config' }),
}));

import VideoPropagationPanel from './VideoPropagationPanel';
import { useAnnotationStore, useEditorUIStore, type EditorAnnotation } from '../../stores/editor';

const renderPanel = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <VideoPropagationPanel />
    </QueryClientProvider>,
  );

describe('VideoPropagationPanel while it runs', () => {
  it('says the video stays still while its frames are captured', () => {
    state.step = 'capturing';
    renderPanel();
    expect(
      screen.getByText(
        'The video stays still while its frames are taken. You can annotate this frame meanwhile.',
      ),
    ).toBeInTheDocument();
  });

  it('says other work can continue once the frames are captured', () => {
    state.step = 'propagating';
    renderPanel();
    expect(
      screen.getByText(
        'You can keep working meanwhile: other frames, Events, Text. The shapes are added when it ends.',
      ),
    ).toBeInTheDocument();
  });

  // Propagate asked on a shape while a run is under way stops that run first.
  it('stops the run under way when Propagate is asked on a shape', () => {
    state.step = 'propagating';
    state.reset.mockClear();
    const seed: EditorAnnotation = {
      id: 'ann-1',
      labelId: 'label-1',
      labelName: 'Car',
      labelColor: '#f00',
      frameNumber: 5,
      type: 'polygon',
      geometry: [
        [0, 0],
        [10, 0],
        [10, 10],
      ],
      source: 'manual',
      visible: true,
    };
    useAnnotationStore.setState({ annotations: [seed] });
    renderPanel();
    act(() => useEditorUIStore.getState().setPropagateAnnotationId('ann-1'));
    expect(state.reset).toHaveBeenCalledTimes(1);
    expect(useEditorUIStore.getState().propagateAnnotationId).toBeNull();
  });
});
