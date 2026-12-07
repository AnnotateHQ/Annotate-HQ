import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import StreamQualityDialog from './StreamQualityDialog';

vi.mock('@/api/media', () => ({
  reprocessVideo: vi.fn().mockResolvedValue(undefined),
}));

import { reprocessVideo } from '@/api/media';

/**
 * Changing an existing video's streaming quality. Only resolutions the source can fill are
 * offered, because the transcoder never upscales and silently drops a quality level above
 * the source. An option that does nothing is worse than no option.
 */
describe('StreamQualityDialog', () => {
  beforeEach(() => vi.clearAllMocks());

  const open = (props: Partial<React.ComponentProps<typeof StreamQualityDialog>> = {}) =>
    render(
      <StreamQualityDialog
        open
        onClose={() => {}}
        datasetId="ds-1"
        currentQuality="720p"
        sourceHeight={2160}
        streamFps={59.94}
        sourceFps={59.94}
        onChanged={() => {}}
        {...props}
      />,
    );

  it('offers every resolution a 4K source can fill, framed against the original', () => {
    open();
    expect(screen.getByText(/Keep 4K \(original\)/)).toBeInTheDocument();
    expect(screen.getByText(/Reduce to 1080p/)).toBeInTheDocument();
    expect(screen.getByText(/Reduce to 720p/)).toBeInTheDocument();
  });

  it('offers 1080p but never 4K for a 1080p source', () => {
    open({ sourceHeight: 1080 });
    expect(screen.getByText(/Keep 1080p \(original\)/)).toBeInTheDocument();
    expect(screen.queryByText(/4K/)).not.toBeInTheDocument();
  });

  it('says what a small, slow source streams at, with nothing to choose', () => {
    open({ sourceHeight: 720, sourceFps: 1, streamFps: 1 });
    expect(screen.getByText(/No other quality exists for it/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  });

  // A 720x1280 portrait phone video streams at 406x720. The dialog says so, rather than
  // saying there is "nothing to reduce".
  it('says a portrait video with a short side under 1080 streams at its annotation stream', () => {
    open({ sourceHeight: 1280, sourceWidth: 720, currentQuality: '720p' });
    expect(
      screen.getByText(
        'This video streams at 406×720, the annotation stream. No higher quality exists for it: a taller stream needs a picture at least 1080 pixels on its shorter side.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/nothing to reduce/)).not.toBeInTheDocument();
  });

  it('applies a reduction through reprocess and refreshes the dataset', async () => {
    const onChanged = vi.fn();
    open({ currentQuality: '2160p', onChanged });

    fireEvent.click(screen.getByLabelText(/Reduce to 1080p/));
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    // No third argument: the request must not include target_fps at all, or the backend would
    // treat it as a deliberate change of frame rate.
    await waitFor(() => expect(reprocessVideo).toHaveBeenCalledWith('ds-1', '1080p'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('cannot apply the quality it is already on', () => {
    open({ currentQuality: '720p', sourceHeight: 2160 });
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  });
});

/**
 * The frame rate is chosen at upload and cannot be changed afterwards. Annotations and
 * sampled frame sets are both stored as frame numbers, so changing the frame rate of a
 * processed video would move every one of them. The backend's guard only counts annotations
 * and misses a dataset that has samples but no annotations yet, so the dialog offers no
 * frame-rate control at all. Per-sample fps sampling is a different feature and is not
 * affected: it picks a subset of existing frames rather than changing the video's rate.
 */
describe('StreamQualityDialog frame rate', () => {
  beforeEach(() => vi.clearAllMocks());

  const open = (props: Partial<React.ComponentProps<typeof StreamQualityDialog>> = {}) =>
    render(
      <StreamQualityDialog
        open
        onClose={() => {}}
        datasetId="ds-1"
        currentQuality="720p"
        sourceHeight={1080}
        streamFps={59.94}
        sourceFps={59.94}
        onChanged={() => {}}
        {...props}
      />,
    );

  it('offers no way to change the frame rate', () => {
    open();
    expect(screen.queryByLabelText(/Frame rate/)).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByText(/Reduce to 30 fps/)).not.toBeInTheDocument();
  });

  it('still reports the rate the stream runs at', () => {
    /**
     * The rate is shown but not explained. The upload dialog, where the rate is chosen,
     * explains that it is fixed; this dialog offers no frame-rate control, so the
     * explanation is not needed here.
     */
    open({ streamFps: 15, sourceFps: 59.94 });
    expect(screen.getByText(/15 fps/)).toBeInTheDocument();
    expect(screen.queryByText(/cannot be changed/i)).not.toBeInTheDocument();
  });

  it('never sends a frame rate with a resolution change', async () => {
    open({ currentQuality: '720p', sourceHeight: 1080 });
    fireEvent.click(screen.getByLabelText(/Keep 1080p \(original\)/));
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(reprocessVideo).toHaveBeenCalledWith('ds-1', '1080p'));
    // Exactly two arguments: a third, even undefined, would be a target_fps key.
    expect(vi.mocked(reprocessVideo).mock.calls[0]).toHaveLength(2);
  });
});
