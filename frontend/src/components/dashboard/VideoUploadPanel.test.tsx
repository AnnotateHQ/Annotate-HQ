import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import VideoUploadPanel from './VideoUploadPanel';

// The server's upload size limit, as /api/config reports it.
vi.mock('@/api/config', () => ({
  fetchAppConfig: vi.fn().mockResolvedValue({ max_upload_bytes: 20 * 1024 ** 3 }),
}));

vi.mock('@/api/media', () => ({
  uploadVideo: vi.fn().mockResolvedValue(undefined),
  reprocessVideo: vi.fn(),
  resetVideoStatus: vi.fn(),
}));

// Fetched before each upload, and again when an upload is refused as already being processed.
const fetchDataset = vi.fn();
vi.mock('@/api/datasets', () => ({ fetchDataset: (id: string) => fetchDataset(id) }));

// The panel reads the picked file's resolution in the browser before asking anything. The
// test mocks that function rather than decoding a real video.
const readVideoSize = vi.fn();
vi.mock('@/lib/videoMeta', () => ({ readVideoSize: (f: File) => readVideoSize(f) }));
// The same for its frame rate, read from the file's header (unknown unless a test sets it).
const readVideoFrameRate = vi.fn();
vi.mock('@/lib/videoFrameRate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/videoFrameRate')>()),
  readVideoFrameRate: (f: File) => readVideoFrameRate(f),
}));

import { uploadVideo, resetVideoStatus } from '@/api/media';
import { useToastStore } from '@/stores/toastStore';
import { useUploadStore } from '@/stores/uploadStore';

// Uploads are kept in an app-wide store; each test starts with none in progress.
beforeEach(() => {
  useUploadStore.setState({ sending: {}, ended: {}, failed: {}, interrupted: {} });
  readVideoFrameRate.mockResolvedValue(null);
  // Fetched before each upload: the dataset has no video yet.
  fetchDataset.mockReset().mockResolvedValue({ video_status: 'pending', video_filename: null });
});

const pick = (name = 'clip.mp4') => {
  const file = new File(['x'], name, { type: 'video/mp4' });
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
  return file;
};

/**
 * The upload flow asks about streaming quality only after it has read the video's size and
 * frame rate. It offers the source resolution or smaller ones, never more than the source
 * has.
 */
describe('VideoUploadPanel upload flow', () => {
  beforeEach(() => vi.clearAllMocks());

  const renderPending = () =>
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={0}
        videoStatus="pending"
        onChange={() => {}}
      />,
    );

  it('says how large a video may be before one is picked', async () => {
    renderPending();
    expect(await screen.findByText(/up to 20 GB/)).toBeTruthy();
    expect(screen.getByText(/MP4, MOV, MKV, AVI or WebM/)).toBeTruthy();
  });

  it('offers no resolution choice for a 720p source, but still offers frame rate', async () => {
    readVideoSize.mockResolvedValue({ width: 1280, height: 720 });
    renderPending();
    pick();

    expect(await screen.findByText(/^This video is/)).toHaveTextContent('1280×720');
    // No resolution to choose: the dialog says what the video streams at instead.
    expect(
      screen.getByText(
        'This video streams at its original resolution, 1280×720, the annotation stream. No other quality exists for it.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Frame rate/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[2]).toBe('720p');
  });

  it('sends the chosen frame rate, and nothing when keeping the original', async () => {
    readVideoSize.mockResolvedValue({ width: 1920, height: 1080 });
    renderPending();
    pick();

    fireEvent.change(await screen.findByLabelText(/Frame rate/), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[4]).toBe(15);
  });

  it('keeps the original frame rate by default', async () => {
    readVideoSize.mockResolvedValue({ width: 1920, height: 1080 });
    renderPending();
    pick();

    fireEvent.click(await screen.findByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[4]).toBeNull();
  });

  it('keeps the sound by default', async () => {
    readVideoSize.mockResolvedValue({ width: 1920, height: 1080 });
    renderPending();
    pick();
    expect(await screen.findByRole('checkbox', { name: 'Keep the sound' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[6]).toBe(true);
  });

  it('leaves the sound out when Keep the sound is unticked', async () => {
    readVideoSize.mockResolvedValue({ width: 1920, height: 1080 });
    renderPending();
    pick();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Keep the sound' }));
    expect(screen.getByRole('checkbox', { name: 'Keep the sound' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[6]).toBe(false);
  });

  it('keeps the sound of a video reduced to a lower frame rate', async () => {
    readVideoSize.mockResolvedValue({ width: 1920, height: 1080 });
    renderPending();
    pick();
    fireEvent.change(await screen.findByLabelText(/Frame rate/), { target: { value: '15' } });
    const box = screen.getByRole('checkbox', { name: 'Keep the sound' });
    expect(box).toBeEnabled();
    expect(box).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[4]).toBe(15);
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[6]).toBe(true);
  });

  it('asks a 4K source whether to keep it, showing the detected resolution', async () => {
    readVideoSize.mockResolvedValue({ width: 3840, height: 2160 });
    renderPending();
    pick();

    expect(await screen.findByText(/3840×2160/)).toBeInTheDocument();
    expect(screen.getByText(/Keep 4K \(original\)/)).toBeInTheDocument();
    expect(screen.getByText(/Reduce to 1080p/)).toBeInTheDocument();
    expect(screen.getByText(/Reduce to 720p/)).toBeInTheDocument();
    // Nothing is uploaded until the person answers the dialog.
    expect(uploadVideo).not.toHaveBeenCalled();
  });

  it('keeps the original resolution by default', async () => {
    readVideoSize.mockResolvedValue({ width: 1920, height: 1080 });
    renderPending();
    pick();

    fireEvent.click(await screen.findByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[2]).toBe('1080p');
  });

  it('uploads at the reduced quality when one is chosen', async () => {
    readVideoSize.mockResolvedValue({ width: 1920, height: 1080 });
    renderPending();
    pick();

    fireEvent.click(await screen.findByLabelText(/Reduce to 720p/));
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[2]).toBe('720p');
  });

  it('uploads nothing when the quality dialog is cancelled', async () => {
    readVideoSize.mockResolvedValue({ width: 3840, height: 2160 });
    renderPending();
    pick();

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText(/3840×2160/)).not.toBeInTheDocument());
    expect(uploadVideo).not.toHaveBeenCalled();
  });

  it('refuses a file over the limit before sending any of it', async () => {
    renderPending();
    await screen.findByText(/up to 20 GB/);
    const file = new File(['x'], 'huge.mp4', { type: 'video/mp4' });
    Object.defineProperty(file, 'size', { value: 21 * 1024 ** 3 });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
        'File is too large. Maximum size is 20 GB.',
      ),
    );
    expect(readVideoSize).not.toHaveBeenCalled();
    expect(uploadVideo).not.toHaveBeenCalled();
  });

  // The person starts an upload, goes back to the workspace and opens the dataset again. The
  // server reports "pending" until it has the whole file, so the panel must learn from this
  // tab's upload store that an upload is in progress.
  it('shows an upload still sending when its page is opened again', async () => {
    let report: (pct: number) => void = () => {};
    let finish: () => void = () => {};
    vi.mocked(uploadVideo).mockImplementationOnce(
      (_id, _file, _quality, onProgress) =>
        new Promise<void>((resolve) => {
          report = (pct) => onProgress?.(pct);
          finish = resolve;
        }),
    );
    readVideoSize.mockResolvedValue({ width: 1280, height: 720 });
    const first = renderPending();
    pick();
    fireEvent.click(await screen.findByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    act(() => report(40));
    expect(screen.getByText('Uploading… 40%')).toBeInTheDocument();
    // No second upload into the same dataset while the first is sending.
    expect(
      screen.queryByText('Upload a video or a CT scan to this dataset'),
    ).not.toBeInTheDocument();

    first.unmount();
    act(() => report(65));
    const second = renderPending();
    expect(screen.getByText('Uploading… 65%')).toBeInTheDocument();
    expect(screen.getByText(/Keep this tab open/)).toBeInTheDocument();
    expect(
      screen.queryByText('Upload a video or a CT scan to this dataset'),
    ).not.toBeInTheDocument();

    await act(async () => finish());
    // The toast names the file, as the person may be on another dataset's page by then.
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
      'clip.mp4 uploaded, processing started',
    );
    // The finished upload stays on this page too, until the dataset is fetched again.
    expect(screen.getByText('Uploading… 100%')).toBeInTheDocument();
    second.rerender(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={Date.now() + 1}
        videoStatus="uploading"
        onChange={() => {}}
      />,
    );
    expect(screen.queryByText(/Uploading…/)).not.toBeInTheDocument();
    expect(screen.getByText(/Waiting for the video worker…/)).toBeInTheDocument();
  });

  // At 100%, the upload view stays until a fresh fetch of the dataset shows the video waiting
  // for the worker, so the empty upload zone never flashes in between.
  describe('an upload that has just ended', () => {
    const panel = (videoStatus: string, statusReadAt: number, videoError?: string) => (
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={statusReadAt}
        videoStatus={videoStatus}
        videoError={videoError}
        onChange={() => {}}
      />
    );

    async function uploadEnds(view: ReturnType<typeof render>, before: string) {
      useToastStore.setState({ toasts: [] });
      readVideoSize.mockResolvedValue({ width: 1280, height: 720 });
      pick();
      fireEvent.click(await screen.findByRole('button', { name: 'Upload' }));
      await waitFor(() =>
        expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
          'clip.mp4 uploaded, processing started',
        ),
      );
      // The dataset as fetched before the server had the file.
      view.rerender(panel(before, 0));
    }

    it('keeps its progress, with nothing to cancel, until the processing view replaces it', async () => {
      const view = render(panel('pending', 0));
      await uploadEnds(view, 'pending');
      expect(screen.getByText('Uploading… 100%')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Cancel upload' })).toBeDisabled();
      expect(
        screen.queryByText('Upload a video or a CT scan to this dataset'),
      ).not.toBeInTheDocument();
      view.rerender(panel('uploading', Date.now() + 1));
      expect(screen.queryByText(/Uploading…/)).not.toBeInTheDocument();
      expect(screen.getByText(/Waiting for the video worker…/)).toBeInTheDocument();
    });

    it('is replaced by a failure fetched after it, even after an earlier failure', async () => {
      const view = render(panel('error', 0, 'Not a video.'));
      await uploadEnds(view, 'error');
      expect(screen.getByText('Uploading… 100%')).toBeInTheDocument();
      view.rerender(panel('error', Date.now() + 1, 'Not a video either.'));
      expect(screen.queryByText(/Uploading…/)).not.toBeInTheDocument();
      expect(screen.getByText('Not a video either.')).toBeInTheDocument();
      expect(screen.getByText('Upload a video or a CT scan to this dataset')).toBeInTheDocument();
    });
  });

  it('says on return why an upload failed while its page was closed', async () => {
    let fail: (err: unknown) => void = () => {};
    vi.mocked(uploadVideo).mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    readVideoSize.mockResolvedValue({ width: 1280, height: 720 });
    const first = renderPending();
    pick();
    fireEvent.click(await screen.findByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());

    first.unmount();
    await act(async () =>
      fail({ response: { data: { detail: 'The upload was cut off before it ended.' } } }),
    );
    renderPending();
    expect(screen.getByText('The upload was cut off before it ended.')).toBeInTheDocument();
    expect(screen.getByText('Upload a video or a CT scan to this dataset')).toBeInTheDocument();
  });

  // When the browser cannot decode a file (an audio-only or text file named .mp4, or an MKV or
  // AVI it cannot play), the dialog says it could not read the size and leaves the check to
  // the server. The server reads the size after upload, so the original resolution can still
  // be kept.
  it('says plainly when the browser cannot read the size, and still offers the original', async () => {
    readVideoSize.mockResolvedValue(null);
    renderPending();
    pick('clip.mkv');

    expect(
      await screen.findByText(
        "The browser could not read this video's size. The server reads it once the file is uploaded.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/unreadable resolution/)).not.toBeInTheDocument();
    expect(screen.queryByText(/standard 720p/)).not.toBeInTheDocument();
    // The original is the default: the server makes the tallest stream the file can fill.
    expect(screen.getByLabelText('Keep the original resolution')).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[2]).toBe('2160p');
  });

  it('streams a video of unknown size at 720p only when chosen', async () => {
    readVideoSize.mockResolvedValue(null);
    renderPending();
    pick('clip.avi');

    fireEvent.click(await screen.findByLabelText('720p only'));
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[2]).toBe('720p');
  });

  const rateOptions = () =>
    within(screen.getByLabelText(/Frame rate/))
      .getAllByRole('option')
      .map((o) => o.textContent);

  // The server ignores a rate at or above the source rate, so only lower rates are offered.
  it('offers only frame rates below the source rate', async () => {
    readVideoSize.mockResolvedValue({ width: 1920, height: 1080 });
    readVideoFrameRate.mockResolvedValue({ fps: 30, variable: false });
    renderPending();
    pick();
    expect(await screen.findByText(/This video is/)).toHaveTextContent(
      'This video is 1920×1080 at 30 fps.',
    );
    expect(rateOptions()).toEqual([
      'Keep the original frame rate',
      'Reduce to 25 fps',
      'Reduce to 15 fps',
      'Reduce to 10 fps',
      'Reduce to 5 fps',
      'Reduce to 2 fps',
      'Reduce to 1 fps',
    ]);
  });

  it('does not offer 30 fps to a 29.97 fps source', async () => {
    readVideoSize.mockResolvedValue({ width: 1920, height: 1080 });
    readVideoFrameRate.mockResolvedValue({ fps: 30000 / 1001, variable: false });
    renderPending();
    pick();
    expect(await screen.findByText(/This video is/)).toHaveTextContent('at 29.97 fps');
    expect(rateOptions()).not.toContain('Reduce to 30 fps');
    expect(rateOptions()).toContain('Reduce to 25 fps');
  });

  it('offers every rate when the frame rate cannot be read, and says so', async () => {
    readVideoSize.mockResolvedValue({ width: 1920, height: 1080 });
    renderPending();
    pick();
    await screen.findByLabelText(/Frame rate/);
    expect(rateOptions()).toContain('Reduce to 60 fps');
    expect(screen.getByText(/could not read this video's frame rate/)).toBeInTheDocument();
  });

  // A variable-rate clip is described by its average rate (here about 23 fps), not by its most
  // common frame interval, and only rates below the average are offered.
  it('says a varying frame rate, and offers reductions only below its average', async () => {
    readVideoSize.mockResolvedValue({ width: 320, height: 240 });
    readVideoFrameRate.mockResolvedValue({ fps: 23.2, variable: true });
    renderPending();
    pick();
    expect(await screen.findByText(/variable frame rate/)).toBeInTheDocument();
    expect(screen.getByText(/320×240/).closest('p')).toHaveTextContent(
      'This video is 320×240 at a variable frame rate, about 23 fps on average.',
    );
    const options = Array.from(screen.getByLabelText<HTMLSelectElement>(/Frame rate/).options).map(
      (o) => o.text,
    );
    expect(options).not.toContain('Reduce to 30 fps');
    expect(options).toContain('Reduce to 15 fps');
  });

  // A file moved or deleted after it was picked is reported as such, not as "The server could
  // not be reached".
  it('says a file that can no longer be read was moved or deleted, and sends nothing', async () => {
    readVideoSize.mockResolvedValue({ width: 1280, height: 720 });
    renderPending();
    pick();
    await screen.findByText(/^This video is/);
    const read = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementation(function (
      this: FileReader,
    ) {
      setTimeout(() => {
        this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>);
      });
    });
    useToastStore.setState({ toasts: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
        'clip.mp4: This file could not be read: it may have been moved or deleted. Pick it again.',
      ]),
    );
    expect(uploadVideo).not.toHaveBeenCalled();
    read.mockRestore();
  });

  // When the reply is lost, Chromium sends the upload again by itself, and the server refuses
  // the copy as already being processed. The first copy went in, so this is a success.
  it('treats a copy refused as already being processed as the upload that went in', async () => {
    readVideoSize.mockResolvedValue({ width: 1280, height: 720 });
    vi.mocked(uploadVideo).mockRejectedValueOnce({
      response: {
        status: 409,
        data: { detail: 'Video is already being processed', code: 'already_processing' },
      },
    });
    // Empty when fetched before sending. Fetched again on the refusal, it shows the file under
    // the sanitized name the server stores.
    fetchDataset.mockResolvedValueOnce({ video_status: 'pending', video_filename: null });
    fetchDataset.mockResolvedValueOnce({
      video_status: 'uploading',
      video_filename: 'clip _1_.mp4',
      stream_quality: '720p',
      target_fps: null,
    });
    const onChange = vi.fn();
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={0}
        videoStatus="pending"
        onChange={onChange}
      />,
    );
    pick('clip (1).mp4');
    await screen.findByText(/^This video is/);
    useToastStore.setState({ toasts: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          type: 'success',
          message: 'clip (1).mp4 uploaded, processing started',
        }),
      ]),
    );
    expect(fetchDataset).toHaveBeenCalledWith('ds-1');
    expect(onChange).toHaveBeenCalled();
  });

  // Two people upload to the same empty dataset. The second file is refused as already being
  // processed, and its sender must be told it was not uploaded.
  it("says in red that another upload went in when the dataset's file is not this one", async () => {
    readVideoSize.mockResolvedValue({ width: 1280, height: 720 });
    vi.mocked(uploadVideo).mockRejectedValueOnce({
      response: {
        status: 409,
        data: { detail: 'Video is already being processed', code: 'already_processing' },
      },
    });
    // Both started at once: empty when first fetched, someone else's file after the refusal.
    fetchDataset.mockResolvedValueOnce({ video_status: 'pending', video_filename: null });
    fetchDataset.mockResolvedValueOnce({
      video_status: 'processing',
      video_filename: 'tiny.mp4',
      stream_quality: '720p',
      target_fps: null,
    });
    const onChange = vi.fn();
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={0}
        videoStatus="pending"
        onChange={onChange}
      />,
    );
    pick('other-camera.mp4');
    await screen.findByText(/^This video is/);
    useToastStore.setState({ toasts: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          type: 'error',
          message:
            'other-camera.mp4 was not uploaded: another video, tiny.mp4, was uploaded to this dataset just before.',
        }),
      ]),
    );
    expect(onChange).toHaveBeenCalled();
  });

  // A second person picks a file with the same name (tiny.mp4) on a page opened before the
  // first upload went in.
  it('sends nothing when another upload went in since the page was opened, and says so', async () => {
    readVideoSize.mockResolvedValue({ width: 1280, height: 720 });
    fetchDataset.mockResolvedValueOnce({
      video_status: 'processing',
      video_filename: 'tiny.mp4',
      stream_quality: '720p',
      target_fps: null,
    });
    const onChange = vi.fn();
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={0}
        videoStatus="pending"
        onChange={onChange}
      />,
    );
    pick('tiny.mp4');
    await screen.findByText(/^This video is/);
    useToastStore.setState({ toasts: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          type: 'error',
          message:
            'tiny.mp4 was not uploaded: another video, tiny.mp4, was uploaded to this dataset just before.',
        }),
      ]),
    );
    expect(uploadVideo).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalled();
  });

  it('offers nothing to reduce to for a 1 fps source', async () => {
    readVideoSize.mockResolvedValue({ width: 1280, height: 720 });
    readVideoFrameRate.mockResolvedValue({ fps: 1, variable: false });
    renderPending();
    pick();
    expect(await screen.findByText(/no lower rate to offer/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[4]).toBeNull();
  });

  // A portrait phone video: the server names its streams by the short side, so its 1080p
  // stream is 1080x1920, the original size.
  it("names a portrait video's choices by their stream size", async () => {
    readVideoSize.mockResolvedValue({ width: 1080, height: 1920 });
    renderPending();
    pick();
    expect(await screen.findByLabelText('Keep 1080×1920 (original)')).toBeChecked();
    expect(screen.getByLabelText('Reduce to 406×720')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[2]).toBe('1080p');
  });

  // A 720x1280 video has a short side of 720, so 720p is the only stream and there is nothing
  // to choose.
  it('offers a 720x1280 portrait video no taller stream', async () => {
    readVideoSize.mockResolvedValue({ width: 720, height: 1280 });
    renderPending();
    pick();
    expect(await screen.findByText(/^This video is/)).toHaveTextContent('720×1280');
    // The dialog says it streams at 406x720, with no choice to make.
    expect(
      screen.getByText(
        'This video streams at 406×720, the annotation stream. No higher quality exists for it: a taller stream needs a picture at least 1080 pixels on its shorter side.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[2]).toBe('720p');
  });

  // A 2560x1440 video is capped at 1080p, which is not its original resolution.
  it('says the stream is capped below a 1440p original', async () => {
    readVideoSize.mockResolvedValue({ width: 2560, height: 1440 });
    renderPending();
    pick();
    expect(
      await screen.findByLabelText('1080p, the highest stream available (the original is 1440p)'),
    ).toBeChecked();
    expect(screen.queryByText(/Keep 1080p/)).not.toBeInTheDocument();
  });

  // The session ended in another tab while the file was sending. Once the person is back,
  // the panel says the upload must be started again.
  it('says an upload was interrupted by the session ending, until dismissed', async () => {
    useUploadStore.setState({ interrupted: { 'ds-1': 'long.mp4' } });
    renderPending();
    expect(screen.getByText(/was interrupted when your session ended/)).toHaveTextContent(
      'The upload of long.mp4 was interrupted when your session ended',
    );
    // The upload zone is shown so the upload can be started again.
    expect(screen.getByText('Upload a video or a CT scan to this dataset')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/was interrupted/)).not.toBeInTheDocument();
  });

  // Only managers may upload (the server refuses anyone else), so others are told who
  // uploads the video instead of seeing a drop zone.
  it('offers no upload zone to someone who cannot upload, and says who does', () => {
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={0}
        videoStatus="pending"
        canReset={false}
        onChange={() => {}}
      />,
    );
    expect(
      screen.getByText('This dataset has no video yet. A manager of this organization uploads it.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('Upload a video or a CT scan to this dataset'),
    ).not.toBeInTheDocument();
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it('shows no streaming-quality control once the video is ready', () => {
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={0}
        videoStatus="ready"
        onChange={() => {}}
      />,
    );
    expect(screen.queryByText(/Streaming quality/)).not.toBeInTheDocument();
  });
});

describe('VideoUploadPanel processing progress', () => {
  const panel = (progress?: number | null, videoStatus = 'processing') => (
    <VideoUploadPanel
      datasetId="ds-1"
      statusReadAt={0}
      videoStatus={videoStatus}
      processingProgress={progress}
      onChange={() => {}}
    />
  );

  beforeEach(() => localStorage.clear());

  it('shows the percentage the worker reported', () => {
    render(panel(0.42));
    expect(screen.getByText('42%')).toBeInTheDocument();
  });

  it('shows only the elapsed counter before the worker has reported anything', () => {
    // With an older backend, or in the seconds before ffmpeg reports anything, no bar is shown
    // rather than a bar stuck at zero, which would look like nothing is happening.
    render(panel(null));
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
    expect(screen.getByText(/elapsed/)).toBeInTheDocument();
  });

  it('shows no bar while the file is still uploading, whatever the field says', () => {
    // Progress describes a transcode. During 'uploading', any value on the row is left over
    // from an earlier run, and showing it would suggest the new job is nearly done before it
    // has begun.
    render(panel(0.97, 'uploading'));
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
    expect(screen.queryByText(/left/)).not.toBeInTheDocument();
  });

  describe('with a ticking clock', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('shows no estimate until progress has moved enough', () => {
      // A high value when the page opens is not a pace. Ten seconds at 60% gives no information
      // about when the job will finish.
      const { rerender } = render(panel(0.6));
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      rerender(panel(0.6));
      expect(screen.queryByText(/left/)).not.toBeInTheDocument();
    });

    it('estimates only from progress observed between live polls', () => {
      // The first value (0.25) is not trusted as a starting point. Measurement begins at the
      // first observed change (0.35) and needs further movement after it.
      // 0.35 -> 0.45 over 60s = 0.1/min, with 55% left: ~330s.
      const { rerender } = render(panel(0.25));
      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      rerender(panel(0.35));
      expect(screen.queryByText(/left/)).not.toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      rerender(panel(0.45));
      expect(screen.getByText(/about 6 minutes left/)).toBeInTheDocument();
    });

    it('ignores a stale cached value on remount', () => {
      // react-query renders a minutes-old cached progress synchronously, then the fresh poll
      // jumps far ahead. That jump covers time the page did not observe, so it is not used as
      // a pace (it would give "less than a minute" here).
      const { rerender } = render(panel(0.2));
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      rerender(panel(0.9)); // fresh value, measurement starts HERE
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      rerender(panel(0.92)); // observed pace: 0.02/min, 8% left -> ~4 min
      expect(screen.queryByText(/less than a minute left/)).not.toBeInTheDocument();
      expect(screen.getByText(/about 4 minutes left/)).toBeInTheDocument();
    });

    it('starts a fresh measurement when progress moves backwards', () => {
      // Progress going backwards means a new run started while the page was open.
      const { rerender } = render(panel(0.5));
      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      rerender(panel(0.6));
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      rerender(panel(0.7));
      expect(screen.getByText(/left/)).toBeInTheDocument();
      rerender(panel(0.05));
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      rerender(panel(0.05));
      expect(screen.queryByText(/left/)).not.toBeInTheDocument();
    });

    it('removes the estimate when progress stalls', () => {
      // With the encode stuck, an estimate kept on screen would grow by one second every
      // second, so it is removed instead.
      const { rerender } = render(panel(0.3));
      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      rerender(panel(0.4));
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      rerender(panel(0.5));
      expect(screen.getByText(/left/)).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(121_000);
      });
      rerender(panel(0.5));
      expect(screen.queryByText(/left/)).not.toBeInTheDocument();
    });

    it('shows no estimate rather than "about 48 hours"', () => {
      // When the pace is so slow that the estimate is longer than anyone would wait at the
      // page, no estimate is better than a number nobody can act on.
      const { rerender } = render(panel(0.02));
      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      rerender(panel(0.03));
      act(() => {
        vi.advanceTimersByTime(3_600_000);
      });
      rerender(panel(0.05));
      expect(screen.queryByText(/left/)).not.toBeInTheDocument();
    });
  });
});

/**
 * A worker restarted mid-processing leaves the dataset on "processing" for good. The page
 * must say so instead of showing a spinner forever.
 */
describe('VideoUploadPanel stopped processing', () => {
  beforeEach(() => localStorage.clear());

  const panel = (idle: number, videoStatus = 'processing', canReset = true) => (
    <VideoUploadPanel
      datasetId="ds-1"
      statusReadAt={0}
      videoStatus={videoStatus}
      processingProgress={0.3}
      processingIdleSeconds={idle}
      canReset={canReset}
      onChange={() => {}}
    />
  );

  it('keeps the progress view while the job keeps reporting', () => {
    render(panel(20));
    expect(screen.getByText(/Processing video/)).toBeInTheDocument();
    expect(screen.queryByText(/has stopped/)).not.toBeInTheDocument();
  });

  it('says processing stopped after minutes without an update, and offers Reset', () => {
    render(panel(400));
    expect(screen.getByRole('alert')).toHaveTextContent(/Video processing has stopped/);
    expect(screen.getByRole('alert')).toHaveTextContent(/6m 40s/);
    expect(screen.queryByText(/Processing video/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset' })).toBeInTheDocument();
  });

  it('tells someone who cannot reset whom to ask', () => {
    render(panel(400, 'processing', false));
    expect(screen.getByRole('alert')).toHaveTextContent(/Ask a manager/);
    expect(screen.queryByRole('button', { name: 'Reset' })).not.toBeInTheDocument();
  });

  it('shows a milder message, not "stopped", for a job still waiting for the worker', () => {
    render(panel(20 * 60, 'uploading'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText(/Waiting for the video worker/)).toBeInTheDocument();
    expect(screen.getByText(/Not started after 20 minutes/)).toHaveTextContent(
      /press Reset, then Reprocess/,
    );
  });

  it('a waiting job tells someone who cannot reset whom to ask', () => {
    render(panel(20 * 60, 'uploading', false));
    expect(screen.getByText(/Not started after 20 minutes/)).toHaveTextContent(
      /ask a manager of this organization/,
    );
    expect(screen.queryByRole('button', { name: 'Reset' })).not.toBeInTheDocument();
  });
});

/**
 * The server takes MP4, MOV, MKV, AVI and WebM, by extension. The picker offers only those,
 * and any other type is refused before the quality dialog, rather than by the server once the
 * upload has started.
 */
describe('VideoUploadPanel accepted formats', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.setState({ toasts: [] });
  });

  const renderPending = () =>
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={0}
        videoStatus="pending"
        onChange={() => {}}
      />,
    );
  const toasts = () => useToastStore.getState().toasts.map((t) => t.message);

  it('offers only those in the file picker', () => {
    renderPending();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.accept).toBe('.mp4,.mov,.mkv,.avi,.webm,.zip,.dcm,.nii,.gz');
  });

  it('refuses another video type at once, saying which ones work', async () => {
    renderPending();
    pick('holiday.m4v');
    await waitFor(() => expect(toasts().join(' ')).toMatch(/holiday\.m4v cannot be uploaded/));
    expect(toasts().join(' ')).toMatch(/MP4, MOV, MKV, AVI or WebM/);
    expect(readVideoSize).not.toHaveBeenCalled();
    expect(screen.queryByText('Streaming quality')).not.toBeInTheDocument();
    expect(uploadVideo).not.toHaveBeenCalled();
  });

  it('refuses it when dropped too', async () => {
    renderPending();
    const zone = screen.getByRole('button', {
      name: /Upload a video or a CT scan to this dataset/,
    });
    const file = new File(['x'], 'clip.wmv', { type: 'video/x-ms-wmv' });
    fireEvent.drop(zone, { dataTransfer: { files: [file] } });
    await waitFor(() => expect(toasts().join(' ')).toMatch(/clip\.wmv cannot be uploaded/));
    expect(readVideoSize).not.toHaveBeenCalled();
  });

  // A dataset takes one video, so when several are dropped at once, none is uploaded.
  it('uploads none of several videos dropped at once, and says why', async () => {
    renderPending();
    const zone = screen.getByRole('button', {
      name: /Upload a video or a CT scan to this dataset/,
    });
    const files = [
      new File(['x'], 'a.mp4', { type: 'video/mp4' }),
      new File(['x'], 'b.mp4', { type: 'video/mp4' }),
    ];
    fireEvent.drop(zone, { dataTransfer: { files } });
    await waitFor(() =>
      expect(toasts().join(' ')).toMatch(/2 files were dropped, and a dataset takes one video/),
    );
    expect(readVideoSize).not.toHaveBeenCalled();
    expect(uploadVideo).not.toHaveBeenCalled();
  });

  it('names the file the quality question is about', async () => {
    readVideoSize.mockResolvedValue({ width: 1920, height: 1080 });
    renderPending();
    pick('surgery-04.mp4');
    expect(await screen.findByText('surgery-04.mp4')).toBeInTheDocument();
  });

  it('takes an accepted extension whatever its case', async () => {
    readVideoSize.mockResolvedValue({ width: 1280, height: 720 });
    renderPending();
    pick('CLIP.MOV');
    expect(await screen.findByText(/^This video is/)).toHaveTextContent('1280×720');
  });
});

/** Files can be up to 20 GB, so an upload in progress can be cancelled. */
describe('VideoUploadPanel cancelling an upload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.setState({ toasts: [] });
  });

  async function startStoppableUpload(onChange = () => {}) {
    let signal: AbortSignal | undefined;
    vi.mocked(uploadVideo).mockImplementationOnce(
      (_id, _file, _quality, onProgress, _fps, s) =>
        new Promise<void>((_resolve, reject) => {
          signal = s;
          onProgress?.(30);
          s?.addEventListener('abort', () => reject(new Error('canceled')));
        }),
    );
    readVideoSize.mockResolvedValue({ width: 1280, height: 720 });
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={0}
        videoStatus="pending"
        onChange={onChange}
      />,
    );
    pick('big.mp4');
    fireEvent.click(await screen.findByRole('button', { name: 'Upload' }));
    await screen.findByText('Uploading… 30%');
    return () => signal;
  }

  it('asks first, and keeps uploading when told to', async () => {
    const signal = await startStoppableUpload();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel upload' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(/big\.mp4 is 30% sent/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep uploading' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(signal()?.aborted).toBe(false);
    expect(useUploadStore.getState().sending['ds-1']).toBeTruthy();
  });

  it('stops the request, keeps nothing, and shows the dataset as the server leaves it', async () => {
    const onChange = vi.fn();
    const signal = await startStoppableUpload(onChange);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel upload' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel upload' }),
    );

    expect(signal()?.aborted).toBe(true);
    await waitFor(() => expect(useUploadStore.getState().sending).toEqual({}));
    // Not reported as a failure: nothing was wrong with the file.
    expect(useUploadStore.getState().failed).toEqual({});
    expect(onChange).toHaveBeenCalled();
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
      'Upload of big.mp4 cancelled. Nothing of it was kept.',
    );
    expect(useToastStore.getState().toasts.some((t) => t.type === 'error')).toBe(false);
    // The upload zone is back, for another try.
    expect(
      await screen.findByText('Upload a video or a CT scan to this dataset'),
    ).toBeInTheDocument();
  });
});

/**
 * Reset on a job that is still progressing stops it (the dataset then shows as failed), so it
 * asks for confirmation first. On a job that has stopped, Reset is the way out and asks
 * nothing.
 */
describe('VideoUploadPanel Reset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(resetVideoStatus).mockResolvedValue({ detail: 'Processing can be restarted' });
  });

  const panel = (idle: number) => (
    <VideoUploadPanel
      datasetId="ds-1"
      statusReadAt={0}
      videoStatus="processing"
      processingProgress={0.4}
      processingIdleSeconds={idle}
      canReset
      onChange={() => {}}
    />
  );

  it('asks before stopping a run that is going, saying it stops it', async () => {
    render(panel(10));
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(/stops the processing in progress/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep processing' }));
    expect(resetVideoStatus).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop processing' }),
    );
    await waitFor(() => expect(resetVideoStatus).toHaveBeenCalledWith('ds-1'));
  });

  it('resets a run that has stopped straight away', async () => {
    render(panel(400));
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(resetVideoStatus).toHaveBeenCalledWith('ds-1'));
  });
});

describe('VideoUploadPanel failed processing', () => {
  // The reason must not be broken in the middle of a word ("inco / mplete").
  it('wraps the reason between words, breaking only a word too long for the line', () => {
    const reason =
      'This MP4 file is incomplete (its index is missing): the upload or the recording may have been cut short.';
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={0}
        videoStatus="error"
        videoError={reason}
        onChange={() => {}}
      />,
    );
    const text = screen.getByText(reason);
    expect(text).toHaveClass('break-words');
    expect(text).not.toHaveClass('break-all');
  });
});

/** A file picked with others on the workspace page waits for its turn to upload. */
describe('VideoUploadPanel waiting file', () => {
  beforeEach(() => useUploadStore.setState({ queued: { 'ds-1': { fileName: 'case 2.mp4' } } }));
  afterEach(() => useUploadStore.setState({ queued: {} }));

  it('says the file waits, offers no drop zone, and cancels without asking', () => {
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={0}
        videoStatus="pending"
        onChange={() => {}}
      />,
    );
    expect(screen.getByText('Waiting to upload')).toBeInTheDocument();
    expect(screen.getByText('case 2.mp4')).toBeInTheDocument();
    expect(screen.queryByText('Upload a video to this dataset')).not.toBeInTheDocument();
    expect(screen.queryByText(/Upload a video or a CT scan/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel upload' }));
    expect(useUploadStore.getState().queued).toEqual({});
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
      'Upload of case 2.mp4 cancelled.',
    );
    expect(screen.getByText(/Upload a video or a CT scan/)).toBeInTheDocument();
  });
});

describe('VideoUploadPanel for a video made of clips', () => {
  it('says the clips are being joined while the server makes the video', () => {
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={Date.now()}
        videoStatus="uploading"
        madeFromClips
        onChange={() => {}}
      />,
    );
    expect(screen.getByText(/Joining the clips…/)).toBeInTheDocument();
    expect(
      screen.getByText('Safe to leave this page: it continues in the background.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Waiting for the video worker/)).not.toBeInTheDocument();
  });

  // It has the clips' annotations from the start, on its frames: another file
  // cannot take its place, so a failed join offers Reprocess only.
  it('offers no upload box when the join failed', () => {
    render(
      <VideoUploadPanel
        datasetId="ds-1"
        statusReadAt={Date.now()}
        videoStatus="error"
        videoError="B case is not ready."
        videoErrorRetryable
        madeFromClips
        onChange={() => {}}
      />,
    );
    expect(screen.getByText('B case is not ready.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reprocess' })).toBeInTheDocument();
    expect(screen.queryByText(/Upload a video or a CT scan/)).not.toBeInTheDocument();
  });
});
