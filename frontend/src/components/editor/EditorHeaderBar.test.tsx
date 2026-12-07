import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import EditorHeaderBar from './EditorHeaderBar';
import { useAnnotationStore, useEditorUIStore } from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import type { Dataset, Sample } from '@/types';

vi.mock('../../api/labels', () => ({ fetchLabels: () => Promise.resolve([]) }));
vi.mock('../../api/exports', () => ({ fetchSampleCoco: vi.fn() }));

const dataset = { id: 'ds-1', name: 'Pole Video', workspace_id: 'ws-1' } as Dataset;
const sample = {
  id: 's-1',
  name: 'a few frames',
  assigned_to_id: 'u-me',
  reviewer_id: null,
  assignments: [],
} as unknown as Sample;

function renderBar(
  handleSave = vi.fn(),
  ds: Dataset = dataset,
  over: { lastSaveTime?: Date; saveError?: string; canManage?: boolean; sample?: Sample } = {},
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter>
      <QueryClientProvider client={qc}>
        <EditorHeaderBar
          dataset={ds}
          sample={over.sample ?? sample}
          handleSave={handleSave}
          lastSaveTime={over.lastSaveTime ?? null}
          saveError={over.saveError ?? null}
          priorSeconds={0}
          canManage={over.canManage ?? false}
          setShowLabelPopover={vi.fn()}
          setShowSampleModal={vi.fn()}
          setShowOntologyModal={vi.fn()}
          setShowKeybinds={vi.fn()}
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return handleSave;
}

describe('EditorHeaderBar', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u-me' } } as never);
    useAnnotationStore.setState({
      readOnly: false,
      readOnlyTransient: false,
      isSaving: false,
      isDirty: false,
      undoStack: [],
      redoStack: [],
    });
  });

  it('saves while the sample can be edited', () => {
    const handleSave = renderBar();
    fireEvent.click(screen.getByTestId('editor-save'));
    expect(handleSave).toHaveBeenCalledOnce();
  });

  it('turns Save off on a read-only sample, saying why', () => {
    // A sample in review is read-only for its annotator; the server would
    // refuse a save with a 409.
    useAnnotationStore.setState({
      readOnly: true,
      readOnlyMessage: 'This sample is read-only while it is under review.',
    });
    const handleSave = renderBar();
    const save = screen.getByTestId('editor-save');
    expect(save).toBeDisabled();
    expect(save).toHaveAttribute('title', 'This sample is read-only while it is under review.');
    fireEvent.click(save);
    expect(handleSave).not.toHaveBeenCalled();
  });

  it('keeps Save enabled while a frame loads, which only blocks drawing', () => {
    useAnnotationStore.setState({
      readOnly: true,
      readOnlyTransient: true,
      readOnlyMessage: 'Loading frame 12… Drawing resumes once it shows.',
    });
    const handleSave = renderBar();
    const save = screen.getByTestId('editor-save');
    expect(save).toBeEnabled();
    expect(save).toHaveAttribute('title', 'Save (Ctrl+S)');
    fireEvent.click(save);
    expect(handleSave).toHaveBeenCalledOnce();
  });

  it('says why Undo does nothing on a read-only sample, as Ctrl+Z does', () => {
    useToastStore.setState({ toasts: [] });
    useAnnotationStore.setState({
      readOnly: true,
      readOnlyMessage: 'This sample is read-only while it is under review.',
      undoStack: [{ annotations: [] }] as never,
    });
    renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'Undo (Ctrl+Z)' }));
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      'This sample is read-only while it is under review.',
    ]);
    expect(useAnnotationStore.getState().undoStack).toHaveLength(1);
  });

  it('keeps the space of the word "idle" while the timer runs, so nothing moves under a click', () => {
    useEditorUIStore.setState({ timerPaused: true });
    renderBar();
    const idle = screen.getByTestId('timer-idle');
    expect(idle.className).not.toContain('invisible');
    act(() => useEditorUIStore.setState({ timerPaused: false }));
    // Still there, taking the same room, only not shown.
    expect(screen.getByTestId('timer-idle')).toBe(idle);
    expect(idle.className).toContain('invisible');
    expect(idle.getAttribute('aria-hidden')).toBe('true');
  });

  // At 768 px wide the Keyboard shortcuts button was cut at the window's
  // edge. The words left out in a narrow window stay in names and tooltips.
  it('keeps what a narrow window leaves out in names and tooltips', () => {
    const saved = new Date(2026, 10, 25, 10, 42, 3);
    renderBar(vi.fn(), dataset, { lastSaveTime: saved, canManage: true });
    expect(screen.getByTitle(`Saved at ${saved.toLocaleTimeString()}`)).toBeInTheDocument();
    expect(screen.getByTitle('Pole Video')).toBeInTheDocument();
    expect(screen.getByTitle('a few frames')).toBeInTheDocument();
  });

  // The reason of a failed save, in the header, squeezed the names to a
  // letter and wrapped a mode's name onto two lines.
  it('says only "Not saved" for a failed save, the reason being told under the header', () => {
    const error = 'The server could not be reached. Check your connection, then try again.';
    renderBar(vi.fn(), dataset, { saveError: error, canManage: true });
    expect(screen.getByText('Not saved')).toHaveAttribute('title', error);
    expect(screen.queryByText(error)).not.toBeInTheDocument();
  });

  // Training is on the Models page only.
  it('has no Fine-tune mode, even for a manager', () => {
    renderBar(vi.fn(), dataset, { canManage: true });
    expect(screen.queryByRole('button', { name: 'Fine-tune' })).not.toBeInTheDocument();
  });

  it('wraps no button and lets only the names give way', () => {
    renderBar(vi.fn(), dataset, { canManage: true });
    const save = screen.getByTestId('editor-save');
    expect(save).toHaveClass('whitespace-nowrap');
    expect(save.parentElement).toHaveClass('flex-shrink-0');
    for (const name of ['Shapes', 'Events', 'Text']) {
      expect(screen.getByRole('button', { name })).toHaveClass('whitespace-nowrap');
    }
    expect(screen.getByRole('button', { name: 'Shapes' }).parentElement!.parentElement).toHaveClass(
      'flex-shrink-0',
    );
    expect(screen.getByTitle('a few frames').parentElement).toHaveClass('min-w-0');
  });

  // A plain leading space at the start of a flex item is not drawn, which
  // showed "Reviewermode" in a wide window.
  it('keeps the space in "Reviewer mode"', () => {
    renderBar(vi.fn(), dataset, { sample: { ...sample, reviewer_id: 'u-me' } });
    const mode = screen.getByText(/mode$/);
    expect(mode.textContent).toBe(' mode');
    expect(mode.parentElement!.textContent).toBe('Reviewer mode');
  });

  it('names the sample button for what it opens', () => {
    // The dialog shows the sample's details and status; it has no notes.
    renderBar();
    expect(screen.getByTitle('Sample details and status')).toBeInTheDocument();
    expect(screen.queryByTitle(/notes/i)).not.toBeInTheDocument();
  });

  // On a CT scan, events are called slice marks.
  it('calls events slice marks on a CT scan', () => {
    renderBar(vi.fn(), { ...dataset, media_kind: 'ct' });
    expect(screen.getByRole('button', { name: 'Slice marks' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Events' })).toBeNull();
  });

  it('calls them events on a video', () => {
    renderBar();
    expect(screen.getByRole('button', { name: 'Events' })).toBeTruthy();
  });
});
