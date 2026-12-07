import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import SegmentPanel from './SegmentPanel';
import { useAnnotationStore } from '../../stores/editor';
import { useToastStore } from '../../stores/toastStore';
import type { Label } from '../../api/labels';
import type { SegmentRun } from '../../api/segment';
import type { Sample } from '@/types';

const api = vi.hoisted(() => ({
  fetchSegmentStructures: vi.fn(),
  startSegmentRun: vi.fn(),
  stopSegmentRun: vi.fn(),
}));
vi.mock('../../api/segment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/segment')>()),
  ...api,
}));
const { refreshSegment } = vi.hoisted(() => ({ refreshSegment: vi.fn() }));
vi.mock('../../hooks/useSegment', () => ({ refreshSegment }));

const label = (id: string, name: string, extra: Partial<Label> = {}) =>
  ({ id, name, color: '#f00', label_type: 'shape', ...extra }) as Label;
const labels = [
  label('l-liver', 'Liver'),
  label('l-kidney', 'Kidney'),
  label('l-tumour', 'Tumour'),
  label('l-phase', 'Phase', { label_type: 'event' }),
];
const sample = { id: 's1' } as Sample;

function show(run: SegmentRun | null = null, save = vi.fn(async () => true)) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SegmentPanel
        sample={sample}
        labels={labels}
        run={run}
        save={save}
        unseenShapes={null}
        onShowShapes={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return save;
}

beforeEach(() => {
  vi.clearAllMocks();
  useAnnotationStore.setState({ isDirty: false, readOnly: false, readOnlyMessage: '' });
  api.fetchSegmentStructures.mockResolvedValue({
    available: true,
    structures: ['spleen', 'kidney_right', 'kidney_left', 'liver'],
  });
});

describe('SegmentPanel', () => {
  it('says what it finds and that a new run replaces the last one', async () => {
    show();
    expect(
      await screen.findByText(
        'Finds organs, bones and vessels on every slice of this sample. If you run it again, the shapes it added previously for the same labels and that were not modified will be replaced.',
      ),
    ).toBeInTheDocument();
  });

  // It stayed usable while a Track run locked shapes, and would have mixed its outlines into the
  // run's labels.
  it("waits for the person's Track run when it would write one of the tracked labels", async () => {
    useAnnotationStore.setState({ shapesLocked: 'Liver locked.', lockedLabelIds: ['l-liver'] });
    try {
      show();
      const find = await screen.findByRole('button', { name: 'Find 3 structures' });
      expect(find).toBeDisabled();
      expect(screen.getByText('Liver locked.')).toBeInTheDocument();
      // Tumour finds nothing, so a run of Tumour locks nothing it writes.
      useAnnotationStore.setState({ shapesLocked: 'Tumour locked.', lockedLabelIds: ['l-tumour'] });
      await waitFor(() => expect(find).toBeEnabled());
      expect(screen.queryByText('Tumour locked.')).toBeNull();
    } finally {
      useAnnotationStore.setState({ shapesLocked: null, lockedLabelIds: null });
    }
  });

  it('cannot start on a sample the page shows read-only, and says why', async () => {
    const why = 'This sample is approved, so it is read-only.';
    useAnnotationStore.setState({ readOnly: true, readOnlyMessage: why });
    show();
    const find = await screen.findByRole('button', { name: 'Find 3 structures' });
    expect(find).toBeDisabled();
    expect(find).toHaveAttribute('title', why);
    fireEvent.click(find);
    expect(api.startSegmentRun).not.toHaveBeenCalled();
  });

  it('sets each shape label to the structures its name stands for, and runs them', async () => {
    api.startSegmentRun.mockResolvedValue({ id: 'r1', status: 'queued' });
    show();
    expect((await screen.findAllByRole('option', { name: 'Liver' })).length).toBeGreaterThan(0);
    expect(
      screen.getByLabelText<HTMLSelectElement>('What Kidney finds').selectedOptions[0]!.textContent,
    ).toBe('Kidney left + Kidney right');
    expect(screen.getByLabelText<HTMLSelectElement>('What Tumour finds').value).toBe('none');
    expect(screen.queryByLabelText('What Phase finds')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Find 3 structures' }));
    await waitFor(() => expect(api.startSegmentRun).toHaveBeenCalled());
    expect(api.startSegmentRun).toHaveBeenCalledWith('s1', {
      structures: [
        { structure: 'liver', label_id: 'l-liver' },
        { structure: 'kidney_left', label_id: 'l-kidney' },
        { structure: 'kidney_right', label_id: 'l-kidney' },
      ],
      fast: true,
    });
  });

  // A start whose reply was lost may still have gone through: the run is
  // asked for again, and the error goes once that run shows, as in Track and
  // Detect.
  it('asks for the run again after a lost reply, and takes the error down once it shows', async () => {
    useToastStore.setState({ toasts: [] });
    api.startSegmentRun.mockRejectedValueOnce({ isAxiosError: true, message: 'Network Error' });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = (run: SegmentRun | null) => (
      <QueryClientProvider client={client}>
        <SegmentPanel
          sample={sample}
          labels={labels}
          run={run}
          save={vi.fn(async () => true)}
          unseenShapes={null}
          onShowShapes={vi.fn()}
        />
      </QueryClientProvider>
    );
    const view = render(panel(null));
    await screen.findAllByRole('option', { name: 'Liver' });
    fireEvent.click(screen.getByRole('button', { name: /Find/ }));
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(refreshSegment).toHaveBeenCalledWith('s1', undefined);
    view.rerender(panel({ id: 'r9', status: 'running', progress: 0 } as SegmentRun));
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(0));
  });

  it('will not choose one structure for two labels', async () => {
    show();
    await screen.findAllByRole('option', { name: 'Liver' });
    fireEvent.change(screen.getByLabelText('What Tumour finds'), { target: { value: 'liver' } });
    expect(screen.getByText(/Liver is chosen for two labels/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Find/ }).disabled).toBe(true);
  });

  it('saves unsaved work first, and asks for the finer model when chosen', async () => {
    useAnnotationStore.setState({ isDirty: true });
    api.startSegmentRun.mockResolvedValue({ id: 'r1', status: 'queued' });
    const save = show();
    await screen.findAllByRole('option', { name: 'Liver' });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /Find/ }));
    await waitFor(() => expect(api.startSegmentRun).toHaveBeenCalled());
    expect(save).toHaveBeenCalled();
    expect(api.startSegmentRun.mock.calls[0]![1].fast).toBe(false);
  });

  it('shows the progress of a running job, and stops it', async () => {
    api.stopSegmentRun.mockResolvedValue({ id: 'r1', status: 'stopped' });
    show({
      id: 'r1',
      status: 'running',
      stage: 'Finding the organs',
      progress: 0.3,
      seconds: 12,
      waiting_for: null,
      stop_requested: false,
    } as SegmentRun);
    expect(await screen.findByText('Finding the organs (12 s)')).toBeTruthy();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '30');
    expect(screen.getByText('30%')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(api.stopSegmentRun).toHaveBeenCalledWith('r1'));
  });

  it('shows the time left beside the percent once the server reports it', async () => {
    show({
      id: 'r1',
      status: 'running',
      stage: 'Finding the organs',
      progress: 0.3,
      seconds_left: 150,
      seconds: 12,
      waiting_for: null,
      stop_requested: false,
    } as SegmentRun);
    expect(await screen.findByText('30%, about 3 minutes left')).toBeTruthy();
  });

  // A list that stays focused after a pick would take editor keys: E (next
  // slice) would change "What Liver finds" to Esophagus.
  it('gives focus back to the editor after a pick with the mouse or Escape', async () => {
    show();
    await screen.findAllByRole('option', { name: 'Liver' });
    const liver = screen.getByLabelText('What Liver finds');
    liver.focus();
    fireEvent.pointerDown(liver);
    fireEvent.change(liver, { target: { value: 'spleen' } });
    expect(document.activeElement).not.toBe(liver);
    liver.focus();
    fireEvent.keyDown(liver, { key: 'Escape' });
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).not.toBe(liver);
  });

  // A list opened and closed again without a change (Escape, Enter or a
  // second click on the open list) sends the page no key and no change event,
  // so it keeps the focus. A letter, digit or space typed next must not
  // change the list: the list gives up the focus and passes the key on.
  it('blurs on a letter after the list is opened and closed unchanged', async () => {
    show();
    await screen.findAllByRole('option', { name: 'Liver' });
    const liver = screen.getByLabelText('What Liver finds');
    liver.focus();
    fireEvent.pointerDown(liver);
    // Closing the open list fires no event on the page, so the focus stays.
    expect(document.activeElement).toBe(liver);
    expect(fireEvent.keyDown(liver, { key: 'e' })).toBe(false);
    expect(document.activeElement).not.toBe(liver);
    liver.focus();
    expect(fireEvent.keyDown(liver, { key: '3' })).toBe(false);
    expect(document.activeElement).not.toBe(liver);
    liver.focus();
    expect(fireEvent.keyDown(liver, { key: ' ' })).toBe(false);
    expect(document.activeElement).not.toBe(liver);
    // Arrows still move through the list.
    liver.focus();
    expect(fireEvent.keyDown(liver, { key: 'ArrowDown' })).toBe(true);
    expect(document.activeElement).toBe(liver);
    // A shortcut with Ctrl is left alone.
    expect(fireEvent.keyDown(liver, { key: 'z', ctrlKey: true })).toBe(true);
  });

  it('gives focus back to the editor once "Finer outlines" is clicked', async () => {
    show();
    await screen.findAllByRole('option', { name: 'Liver' });
    const fine = screen.getByRole('checkbox', { name: /Finer outlines/ });
    fine.focus();
    fireEvent.click(screen.getByText(/Finer outlines/), { detail: 1 });
    await new Promise((r) => setTimeout(r, 0));
    expect(fine).toBeChecked();
    expect(document.activeElement).not.toBe(fine);
  });

  it('shows a notice when TotalSegmentator is not running', async () => {
    api.fetchSegmentStructures.mockResolvedValue({ available: false, structures: [] });
    show();
    expect(await screen.findByText(/TotalSegmentator is not running on this server/)).toBeTruthy();
  });
});
