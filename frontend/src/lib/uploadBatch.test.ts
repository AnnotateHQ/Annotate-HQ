import { describe, it, expect, vi, beforeEach } from 'vitest';
import { waitFor } from '@testing-library/react';

vi.mock('@/api/media', () => ({ uploadVideo: vi.fn() }));
const createDataset = vi.fn();
const fetchDataset = vi.fn();
vi.mock('@/api/datasets', () => ({
  createDataset: (ws: string, body: { name: string }) => createDataset(ws, body),
  fetchDataset: (id: string) => fetchDataset(id),
}));

import { uploadVideo } from '@/api/media';
import { useToastStore } from '@/stores/toastStore';
import { useUploadStore } from '@/stores/uploadStore';
import { uploadBatch, uploadUnits, type PickedFile } from './uploadBatch';

const file = (name: string) => new File(['x'], name);
const picked = (path: string): PickedFile => ({ file: file(path.split('/').pop()!), path });
/** One file as one dataset, as the dialog passes it. */
const one = (f: File, name = f.name) => ({ name, zip: false, files: [{ file: f, path: f.name }] });
const names = (files: PickedFile[], dicom = (_: PickedFile) => false, max = 300) =>
  uploadUnits(files, dicom, max).map((u) => u.name);

/** Uploads that end when the test says, in the order they started. */
function heldUploads() {
  const started: { datasetId: string; finish: () => void }[] = [];
  vi.mocked(uploadVideo).mockImplementation(
    (datasetId) =>
      new Promise<void>((resolve) => {
        started.push({ datasetId, finish: resolve });
      }),
  );
  return started;
}

beforeEach(() => {
  vi.clearAllMocks();
  useUploadStore.setState({ sending: {}, ended: {}, failed: {}, interrupted: {}, queued: {} });
  useToastStore.setState({ toasts: [] });
  let n = 0;
  createDataset.mockImplementation(() => Promise.resolve({ id: `ds-${++n}` }));
});

describe('uploadUnits', () => {
  it('names each dataset after its file, without the extension', () => {
    expect(names([picked('case 1.mp4'), picked('scan.nii.gz'), picked('a.b.mov')])).toEqual([
      'a.b',
      'case 1',
      'scan',
    ]);
  });

  it('tells files of the same name apart by their folder', () => {
    expect(names([picked('p1/video.mp4'), picked('p2/video.mp4'), picked('p2/other.mp4')])).toEqual(
      ['p1/video', 'other', 'p2/video'],
    );
  });

  it('leaves out the folder picked, which every path starts with', () => {
    expect(
      names([
        picked('videos/case1/video.mp4'),
        picked('videos/case2/video.mp4'),
        picked('videos/extra.mp4'),
      ]),
    ).toEqual(['case1/video', 'case2/video', 'extra']);
    expect(
      names(
        [
          picked('scans/p1/CT/1.dcm'),
          picked('scans/p1/CT/2.dcm'),
          picked('scans/p2/CT/1.dcm'),
          picked('scans/p2/CT/2.dcm'),
        ],
        () => true,
      ),
    ).toEqual(['p1/CT', 'p2/CT']);
  });

  it('keeps the extension when the path is not enough', () => {
    expect(names([picked('videos/a.mp4'), picked('videos/a.mov')])).toEqual(['a.mov', 'a.mp4']);
  });

  it('names the slices of the folder picked after that folder', () => {
    expect(names([picked('Abdomen/IM1'), picked('Abdomen/IM2')], () => true)).toEqual(['Abdomen']);
  });

  it('lists them in the order of their paths, numbers as numbers', () => {
    expect(
      names([
        picked('v/case10.mp4'),
        picked('v/case2.mp4'),
        picked('v/b/x.mp4'),
        picked('v/a.mp4'),
      ]),
    ).toEqual(['a', 'x', 'case2', 'case10']);
  });

  it('keeps a name within the longest a dataset name may be', () => {
    expect(names([picked(`${'x'.repeat(20)}.mp4`)], undefined, 8)).toEqual(['xxxxxxxx']);
  });

  it('makes the DICOM slices of each folder one scan, named after the folder', () => {
    const dicom = (p: PickedFile) => !p.path.endsWith('.zip');
    const units = uploadUnits(
      [
        picked('patient/CT 2.5mm/IM0001.dcm'),
        picked('patient/CT 2.5mm/IM0002.dcm'),
        picked('patient/Scout/IM0001'),
        picked('patient/Scout/IM0002'),
        picked('liver.zip'),
        picked('lone/one.dcm'),
      ],
      dicom,
      300,
    );
    expect(units.map((u) => [u.name, u.zip, u.files.length])).toEqual([
      ['liver', false, 1],
      // One .dcm file alone is uploaded as it is.
      ['one', false, 1],
      ['CT 2.5mm', true, 2],
      ['Scout', true, 2],
    ]);
    expect(units[2]!.size).toBe(2);
  });

  it('names DICOM files picked with no folder after nothing but what they are', () => {
    const units = uploadUnits([picked('a.dcm'), picked('b.dcm')], () => true, 300);
    expect(units.map((u) => [u.name, u.zip])).toEqual([['DICOM files', true]]);
  });

  it('tells two folders of slices of the same name apart by their path', () => {
    expect(
      names(
        [
          picked('p1/CT/1.dcm'),
          picked('p1/CT/2.dcm'),
          picked('p2/CT/1.dcm'),
          picked('p2/CT/2.dcm'),
        ],
        () => true,
      ),
    ).toEqual(['p1/CT', 'p2/CT']);
  });
});

describe('uploadBatch', () => {
  it('creates every dataset first, then uploads the files one at a time, in order', async () => {
    const started = heldUploads();
    const files = [file('a.mp4'), file('b.mp4'), file('c.mp4')];
    const result = await uploadBatch(
      'ws-1',
      files.map((f, i) => one(f, `n${i}`)),
      { quality: '720p', fps: 15 },
    );
    expect(result.notCreated).toEqual([]);
    expect(createDataset.mock.calls.map((c) => c[1].name)).toEqual(['n0', 'n1', 'n2']);
    await waitFor(() => expect(started).toHaveLength(1));
    expect(useUploadStore.getState().queued).toEqual({
      'ds-2': { fileName: 'b.mp4' },
      'ds-3': { fileName: 'c.mp4' },
    });
    // The quality and frame rate chosen once are sent with every video.
    expect(vi.mocked(uploadVideo).mock.calls[0]?.slice(0, 3)).toEqual(['ds-1', files[0], '720p']);
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[4]).toBe(15);
    // And the sound, kept unless the dialog said otherwise.
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[6]).toBe(true);

    started[0]!.finish();
    await waitFor(() => expect(started).toHaveLength(2));
    expect(started[1]!.datasetId).toBe('ds-2');
    started[1]!.finish();
    await waitFor(() => expect(started).toHaveLength(3));
    started[2]!.finish();
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
        '3 files uploaded, processing started',
      ),
    );
    expect(useUploadStore.getState().queued).toEqual({});
  });

  it('leaves the sound out when asked, and a scan has none', async () => {
    const started = heldUploads();
    await uploadBatch('ws-1', [one(file('a.mp4'), 'a'), one(file('b.nii.gz'), 'b')], {
      quality: '720p',
      fps: null,
      keepSound: false,
    });
    await waitFor(() => expect(started).toHaveLength(1));
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[6]).toBe(false);
    started[0]!.finish();
    await waitFor(() => expect(started).toHaveLength(2));
    expect(vi.mocked(uploadVideo).mock.calls[1]?.[6]).toBe(false);
    started[1]!.finish();
  });

  it('skips a file whose upload was cancelled while it waited', async () => {
    const started = heldUploads();
    await uploadBatch(
      'ws-1',
      ['a.mp4', 'b.mp4', 'c.mp4'].map((n) => one(file(n))),
      { quality: '720p', fps: null },
    );
    await waitFor(() => expect(started).toHaveLength(1));
    useUploadStore.getState().cancel('ds-2');
    expect(useUploadStore.getState().queued).toEqual({ 'ds-3': { fileName: 'c.mp4' } });
    started[0]!.finish();
    await waitFor(() => expect(started).toHaveLength(2));
    expect(started[1]!.datasetId).toBe('ds-3');
    started[1]!.finish();
  });

  it('sends nothing more once the waiting list is emptied, as when the session ends', async () => {
    const started = heldUploads();
    await uploadBatch(
      'ws-1',
      ['a.mp4', 'b.mp4'].map((n) => one(file(n))),
      { quality: '720p', fps: null },
    );
    await waitFor(() => expect(started).toHaveLength(1));
    useUploadStore.getState().stopAll();
    expect(useUploadStore.getState().queued).toEqual({});
    started[0]!.finish();
    // Let the batch run to its end.
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toHaveLength(1);
  });

  it('sends a scan with no resolution or frame rate', async () => {
    vi.mocked(uploadVideo).mockResolvedValue(undefined);
    await uploadBatch('ws-1', [one(file('liver.nii.gz'), 'liver')], {
      quality: '1080p',
      fps: 5,
    });
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[2]).toBe('720p');
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[4]).toBeNull();
  });

  it('sends the slices of a folder as one zip, named after the folder', async () => {
    vi.mocked(uploadVideo).mockResolvedValue(undefined);
    const slices = ['IM0001', 'IM0002'].map((n) => ({ file: file(n), path: `CT/${n}` }));
    await uploadBatch('ws-1', [{ name: 'CT', zip: true, files: slices }], {
      quality: '1080p',
      fps: 5,
    });
    // Waits under the name of its zip.
    expect(useUploadStore.getState().queued).toEqual({ 'ds-1': { fileName: 'CT.zip' } });
    await waitFor(() => expect(uploadVideo).toHaveBeenCalled());
    const [, sent, quality, , fps] = vi.mocked(uploadVideo).mock.calls[0]!;
    expect(sent.name).toBe('CT.zip');
    expect([quality, fps]).toEqual(['720p', null]);
    const bytes = new Uint8Array(await sent.arrayBuffer());
    // A zip: its first local header, and the two slices' names inside.
    expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain('IM0001');
    expect(text).toContain('IM0002');
  });

  it('reports the files whose dataset could not be created, and uploads the others', async () => {
    vi.mocked(uploadVideo).mockResolvedValue(undefined);
    createDataset
      .mockReset()
      .mockRejectedValueOnce(new Error('nope'))
      .mockResolvedValueOnce({ id: 'ds-9' });
    const result = await uploadBatch(
      'ws-1',
      ['a.mp4', 'b.mp4'].map((n) => one(file(n))),
      { quality: '720p', fps: null },
    );
    expect(result.notCreated).toEqual(['a.mp4']);
    await waitFor(() => expect(uploadVideo).toHaveBeenCalledTimes(1));
    expect(vi.mocked(uploadVideo).mock.calls[0]?.[0]).toBe('ds-9');
  });
});
