import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import CreateSampleDialog from './CreateSampleDialog';
import { namingFor } from '@/lib/frameNaming';
import { testQueryClient } from '@/test/render';
import type { Dataset } from '@/types';
import { createSample } from '@/api/samples';

vi.mock('@/api/samples', () => ({ createSample: vi.fn(), fetchSamples: vi.fn() }));

const DATASET = {
  id: 'd1',
  workspace_id: 'ws1',
  name: 'Liver 3',
  frame_count: 120,
  fps: 30,
  media_kind: 'video',
} as unknown as Dataset;

// The page can learn that a dataset is a scan after the dialog is mounted (the workspace's
// kind arrives later), and the dialog's choices then follow.
describe('CreateSampleDialog', () => {
  const client = testQueryClient();
  const dialog = (isScan: boolean, dataset: Dataset = DATASET) => (
    <QueryClientProvider client={client}>
      <CreateSampleDialog
        open
        onClose={() => {}}
        dataset={dataset}
        samples={[]}
        isScan={isScan}
        naming={namingFor(isScan ? 'ct' : 'video')}
        refreshSamples={() => {}}
      />
    </QueryClientProvider>
  );

  it('opens on slice 1 for a scan and on frame 0 for a video', () => {
    const view = render(dialog(true));
    fireEvent.click(screen.getByRole('button', { name: 'Slice range' }));
    expect(screen.getByLabelText('Start slice')).toHaveValue(1);
    view.unmount();
    render(dialog(false));
    fireEvent.click(screen.getByRole('button', { name: 'Frame range' }));
    expect(screen.getByLabelText('Start frame')).toHaveValue(0);
  });

  // A video made of clips of other videos takes only the whole video: a
  // range, a lower rate or sampled frames of it would be too hard to follow.
  it('offers only the whole video of a video made of clips', async () => {
    vi.mocked(createSample)
      .mockReset()
      .mockResolvedValue({ id: 's1' } as never);
    const joined = {
      ...DATASET,
      made_from: { event: 'Cut', fps: 30, width: 160, height: 120, parts: [] },
    } as unknown as Dataset;
    render(dialog(false, joined));
    for (const kind of ['Full video', 'Frame range', 'Reduce fps', 'Sampled'])
      expect(screen.queryByRole('button', { name: kind })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Sample name'), { target: { value: 'Second pass' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(createSample).toHaveBeenCalledWith(
        'd1',
        expect.objectContaining({ sample_type: 'full_video', start_frame: 0 }),
      ),
    );
    expect(vi.mocked(createSample).mock.calls[0]![1].sampling_mode).toBeUndefined();
  });

  // Sampled picks frames at random or evenly. A rate is chosen with Reduce fps.
  it('offers no frame rate under Sampled', () => {
    render(dialog(false));
    fireEvent.click(screen.getByRole('button', { name: 'Sampled' }));
    expect(screen.getByRole('button', { name: 'Random' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Target fps' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Frames per second to keep')).not.toBeInTheDocument();
  });

  it('moves to slices when the dataset turns out to be a scan', () => {
    const view = render(dialog(false));
    fireEvent.click(screen.getByRole('button', { name: 'Sampled' }));
    view.rerender(dialog(true));
    fireEvent.click(screen.getByRole('button', { name: 'Slice range' }));
    expect(screen.getByLabelText('Start slice')).toHaveValue(1);
  });

  // A sample at 1 frame a second, or a sampled one, can cover a stretch of the
  // video only: a team annotating one phase does not take the whole video.
  it('takes a reduced-rate sample over a stretch, with the counts of that stretch', async () => {
    vi.mocked(createSample).mockResolvedValue({ id: 's1' } as never);
    render(dialog(false));
    fireEvent.change(screen.getByLabelText('Sample name'), { target: { value: 'Clipping 5 fps' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reduce fps' }));
    fireEvent.change(screen.getByLabelText('Start frame'), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('End frame'), { target: { value: '89' } });
    // 5 fps of a 30 fps video keeps every 6th frame: 10 of the 60 frames.
    expect(
      screen.getByText(/Keeps every 6th frame \(5 fps\): 10 of 60 frames/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(createSample).toHaveBeenCalledWith(
        'd1',
        expect.objectContaining({
          sample_type: 'reduced_fps',
          start_frame: 30,
          end_frame: 89,
          sampling_fps: 5,
        }),
      ),
    );
  });

  it('takes a sampled sample over a stretch too', async () => {
    vi.mocked(createSample).mockClear();
    vi.mocked(createSample).mockResolvedValue({ id: 's2' } as never);
    render(dialog(false));
    fireEvent.change(screen.getByLabelText('Sample name'), { target: { value: 'Some frames' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sampled' }));
    fireEvent.change(screen.getByLabelText('Start frame'), { target: { value: '20' } });
    expect(screen.getByText(/~10 of 100 frames, picked at random/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(createSample).toHaveBeenCalledWith(
        'd1',
        expect.objectContaining({
          sample_type: 'keyframes',
          start_frame: 20,
          end_frame: undefined,
        }),
      ),
    );
  });

  it('keeps a start the person typed when the dataset turns out to be a scan', () => {
    const view = render(dialog(false));
    fireEvent.click(screen.getByRole('button', { name: 'Frame range' }));
    fireEvent.change(screen.getByLabelText('Start frame'), { target: { value: '7' } });
    view.rerender(dialog(true));
    expect(screen.getByLabelText('Start slice')).toHaveValue(7);
  });
});
