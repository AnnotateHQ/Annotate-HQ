import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import CreateClipsDialog from './CreateClipsDialog';
import { createSample } from '../../api/samples';
import { useAnnotationStore, useEditorUIStore } from '../../stores/editor';
import type { EditorAnnotation } from '../../stores/editor/types';
import type { Sample } from '@/types';
import { useAuthStore } from '../../stores/authStore';

vi.mock('../../api/samples', () => ({ createSample: vi.fn() }));

const sample = { id: 's1', dataset_id: 'd1' } as Sample;

const tag = (
  labelName: string,
  from: number,
  to: number,
  over: Partial<EditorAnnotation> = {},
): EditorAnnotation => ({
  id: `${labelName}-${from}`,
  labelId: `id-${labelName}`,
  labelName,
  labelColor: '#f00',
  frameNumber: from,
  frameStart: from,
  frameEnd: to,
  type: 'tag',
  geometry: [],
  source: 'manual',
  visible: true,
  ...over,
});

function show() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <CreateClipsDialog sample={sample} onClose={onClose} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return onClose;
}

describe('CreateClipsDialog', () => {
  beforeEach(() => {
    vi.mocked(createSample).mockReset();
    useEditorUIStore.setState({ hiddenAnnotatorIds: new Set() });
    useAnnotationStore.setState({
      annotations: [
        tag('Bleeding', 400, 449),
        tag('Bleeding', 100, 199),
        tag('Bleeding', 190, 210),
        tag('Clip applied', 700, 700),
      ],
    });
  });

  it('asks which event, and shows how many clips and frames it covers', () => {
    show();
    const event = screen.getByLabelText<HTMLSelectElement>('Event');
    expect([...event.options].map((o) => o.text)).toEqual(['Bleeding', 'Clip applied']);
    expect(screen.getByText('2 clips, 161 frames')).toBeTruthy();
    fireEvent.change(event, { target: { value: 'id-Clip applied' } });
    expect(screen.getByText('1 clip, 1 frame')).toBeTruthy();
  });

  // Selecting the name with the mouse and letting go past the dialog's edge
  // closed it, and the name typed was lost.
  it('stays open when a text selection is let go outside it', () => {
    const onClose = show();
    const backdrop = screen.getByRole('dialog').parentElement!;
    fireEvent.mouseDown(screen.getByLabelText('Name'));
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();
    // A click on the backdrop itself still closes it.
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape before the editor sees the key', () => {
    useAuthStore.setState({ status: 'authenticated' });
    const onClose = show();
    const editorKeys = vi.fn();
    window.addEventListener('keydown', editorKeys);
    try {
      fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(editorKeys).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', editorKeys);
    }
  });

  it('names the sample after the event until a name is typed', () => {
    show();
    const name = screen.getByLabelText<HTMLInputElement>('Name');
    expect(name.value).toBe('Bleeding clips');
    fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'id-Clip applied' } });
    expect(name.value).toBe('Clip applied clips');
    fireEvent.change(name, { target: { value: 'Mine' } });
    fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'id-Bleeding' } });
    expect(name.value).toBe('Mine');
  });

  it('creates a sample of this dataset from those clips, and leads to it', async () => {
    vi.mocked(createSample).mockResolvedValue({
      id: 's2',
      name: 'Bleeding clips',
      keyframes: {
        clips: [
          [100, 210],
          [400, 449],
        ],
      },
    } as Sample);
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(createSample).toHaveBeenCalled());
    expect(vi.mocked(createSample).mock.calls[0]).toEqual([
      'd1',
      {
        name: 'Bleeding clips',
        sample_type: 'clips',
        clips: [
          [100, 210],
          [400, 449],
        ],
        event: 'Bleeding',
      },
    ]);
    const open = await screen.findByRole('link', { name: 'Open it' });
    expect(open.getAttribute('href')).toBe('/editor/s2');
  });

  // A double click, or Enter pressed twice, made two samples of the same clips.
  it('creates the sample once on a double click or a second Enter', async () => {
    vi.mocked(createSample).mockReturnValue(new Promise(() => {}));
    show();
    const create = screen.getByRole('button', { name: 'Create' });
    fireEvent.click(create);
    fireEvent.click(create);
    fireEvent.submit(screen.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(createSample).toHaveBeenCalled());
    expect(createSample).toHaveBeenCalledTimes(1);
  });

  it('requires a name', () => {
    show();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '   ' } });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create' }).disabled).toBe(true);
  });

  it('says what to do with nothing tagged', () => {
    useAnnotationStore.setState({ annotations: [] });
    show();
    expect(screen.getByText(/No event is tagged on this sample yet/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
  });

  it('leaves out layers hidden on the timeline, except final-set tags', () => {
    useEditorUIStore.setState({ hiddenAnnotatorIds: new Set(['u2']) });
    useAnnotationStore.setState({
      annotations: [
        tag('Bleeding', 10, 20),
        tag('Bleeding', 30, 40, { createdById: 'u2' }),
        tag('Bleeding', 50, 60, { createdById: 'u2', isFinal: true }),
      ],
    });
    show();
    expect(screen.getByText('2 clips, 22 frames')).toBeTruthy();
  });

  it('refuses more clips than a sample can have', () => {
    useAnnotationStore.setState({
      annotations: Array.from({ length: 2001 }, (_, i) => tag('Bleeding', i * 3, i * 3)),
    });
    show();
    expect(screen.getByText(/a sample can have at most 2,000/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create' }).disabled).toBe(true);
  });
});
