import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('@/api/config', () => ({
  fetchAppConfig: vi.fn().mockResolvedValue({ max_upload_bytes: 1024 ** 3 }),
}));
const uploadBatch = vi.fn();
vi.mock('@/lib/uploadBatch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/uploadBatch')>()),
  uploadBatch: (...args: unknown[]) => uploadBatch(...args),
}));

import MultiUploadDialog from './MultiUploadDialog';

const file = (name: string, size?: number) => {
  const f = new File(['x'], name);
  if (size != null) Object.defineProperty(f, 'size', { value: size });
  return f;
};

function pick(label: string, files: File[]) {
  fireEvent.change(screen.getByLabelText(label), { target: { files } });
}

beforeEach(() => {
  uploadBatch.mockReset().mockResolvedValue({ notCreated: [], error: null });
});

describe('MultiUploadDialog', () => {
  it('lists the picked videos, each to become a dataset named after its file', async () => {
    const onClose = vi.fn();
    const onCreated = vi.fn();
    render(
      <MultiUploadDialog
        workspaceId="ws-1"
        kind="video"
        existingNames={new Set(['b'])}
        onClose={onClose}
        onCreated={onCreated}
      />,
    );
    // Nothing picked yet: nothing to upload.
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled();
    const a = file('a.mp4');
    const b = file('b.mp4');
    pick('Video files', [a, b, file('notes.txt'), file('huge.mp4', 3 * 1024 ** 3)]);

    expect(await screen.findByText('Larger than 1 GB')).toBeInTheDocument();
    expect(screen.getByText('1 file of another type left out')).toBeInTheDocument();
    expect(screen.getByLabelText('huge')).toBeDisabled();
    // A dataset of that name is already here: left out unless ticked.
    expect(screen.getByText('A dataset of this name is already here')).toBeInTheDocument();
    expect(screen.getByLabelText('b')).not.toBeChecked();
    expect(screen.getByLabelText('a')).toBeChecked();
    expect(screen.getByRole('button', { name: 'Upload 1 video' })).toBeEnabled();

    fireEvent.click(screen.getByLabelText('b'));
    fireEvent.click(screen.getByLabelText('720p at most'));
    fireEvent.change(screen.getByLabelText('Frame rate'), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload 2 videos' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(uploadBatch).toHaveBeenCalledWith(
      'ws-1',
      [
        expect.objectContaining({ name: 'a', zip: false, files: [{ file: a, path: 'a.mp4' }] }),
        expect.objectContaining({ name: 'b', zip: false, files: [{ file: b, path: 'b.mp4' }] }),
      ],
      { quality: '720p', fps: 15, keepSound: true },
    );
    expect(onCreated).toHaveBeenCalled();
  });

  it('keeps the original resolution, frame rate and sound unless told otherwise', async () => {
    render(
      <MultiUploadDialog
        workspaceId="ws-1"
        kind="video"
        existingNames={new Set()}
        onClose={() => {}}
        onCreated={() => {}}
      />,
    );
    pick('Video files', [file('a.mp4')]);
    fireEvent.click(await screen.findByRole('button', { name: 'Upload 1 video' }));
    await waitFor(() => expect(uploadBatch).toHaveBeenCalled());
    expect(uploadBatch.mock.calls[0]?.[2]).toEqual({
      quality: '2160p',
      fps: null,
      keepSound: true,
    });
  });

  it('leaves the sound out when Keep the sound is unticked', async () => {
    render(
      <MultiUploadDialog
        workspaceId="ws-1"
        kind="video"
        existingNames={new Set()}
        onClose={() => {}}
        onCreated={() => {}}
      />,
    );
    pick('Video files', [file('a.mp4')]);
    const box = await screen.findByRole('checkbox', { name: 'Keep the sound' });
    expect(box).toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Upload 1 video' }));
    await waitFor(() => expect(uploadBatch).toHaveBeenCalled());
    expect(uploadBatch.mock.calls[0]?.[2]).toEqual({
      quality: '2160p',
      fps: null,
      keepSound: false,
    });
  });

  it('names files of a folder after their folder when two have the same name', async () => {
    render(
      <MultiUploadDialog
        workspaceId="ws-1"
        kind="video"
        existingNames={new Set()}
        onClose={() => {}}
        onCreated={() => {}}
      />,
    );
    const one = file('video.mp4');
    const two = file('video.mp4');
    Object.defineProperty(one, 'webkitRelativePath', { value: 'case1/video.mp4' });
    Object.defineProperty(two, 'webkitRelativePath', { value: 'case2/video.mp4' });
    pick('Folder', [one, two]);
    expect(await screen.findByText('case1/video')).toBeInTheDocument();
    expect(screen.getByText('case2/video')).toBeInTheDocument();
  });

  it('takes scans with nothing to choose, and makes the .dcm slices picked together one scan', async () => {
    render(
      <MultiUploadDialog
        workspaceId="ws-1"
        kind="ct"
        existingNames={new Set()}
        onClose={() => {}}
        onCreated={() => {}}
      />,
    );
    pick('Scan files', [file('liver.zip'), file('s1.dcm'), file('s2.dcm'), file('clip.mp4')]);
    expect(await screen.findByText('2 DICOM files')).toBeInTheDocument();
    expect(screen.getByText('1 file of another type left out')).toBeInTheDocument();
    expect(screen.queryByText('Resolution')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Frame rate')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Upload 2 scans' }));
    await waitFor(() => expect(uploadBatch).toHaveBeenCalled());
    expect(
      uploadBatch.mock.calls[0]?.[1].map((u: { name: string; zip: boolean; files: unknown[] }) => [
        u.name,
        u.zip,
        u.files.length,
      ]),
    ).toEqual([
      ['DICOM files', true, 2],
      ['liver', false, 1],
    ]);
  });

  it('finds DICOM slices with no extension in a folder by their content', async () => {
    render(
      <MultiUploadDialog
        workspaceId="ws-1"
        kind="ct"
        existingNames={new Set()}
        onClose={() => {}}
        onCreated={() => {}}
      />,
    );
    // A DICOM file has "DICM" after a 128-byte preamble.
    const slice = (name: string) => {
      const f = new File([new Uint8Array(128), 'DICM', 'rest'], name);
      Object.defineProperty(f, 'webkitRelativePath', { value: `Patient 7/Abdomen/${name}` });
      return f;
    };
    // A disc's DICOMDIR carries the same mark but holds no image.
    const index = new File([new Uint8Array(128), 'DICM', 'index'], 'DICOMDIR');
    Object.defineProperty(index, 'webkitRelativePath', { value: 'Patient 7/DICOMDIR' });
    const notes = new File([new Uint8Array(200)], 'notes');
    Object.defineProperty(notes, 'webkitRelativePath', { value: 'Patient 7/Abdomen/notes' });
    pick('Folder', [index, slice('IM0001'), slice('IM0002'), slice('IM0003'), notes]);
    expect(await screen.findByText('Abdomen')).toBeInTheDocument();
    expect(screen.getByText('3 DICOM files')).toBeInTheDocument();
    expect(screen.getByText('2 files of another type left out')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload 1 scan' })).toBeEnabled();
  });

  it('goes into dropped folders, read in parts as the browser gives them', async () => {
    render(
      <MultiUploadDialog
        workspaceId="ws-1"
        kind="ct"
        existingNames={new Set()}
        onClose={() => {}}
        onCreated={() => {}}
      />,
    );
    const dicom = (name: string) => new File([new Uint8Array(128), 'DICM', name], name);
    const fileEntry = (file: File) => ({
      isFile: true,
      isDirectory: false,
      name: file.name,
      file: (ok: (f: File) => void) => ok(file),
    });
    // A folder gives at most two entries at a time here (Chrome gives 100).
    const folderEntry = (name: string, children: object[]) => ({
      isFile: false,
      isDirectory: true,
      name,
      createReader: () => {
        let at = 0;
        return {
          readEntries: (ok: (part: object[]) => void) => {
            ok(children.slice(at, at + 2));
            at += 2;
          },
        };
      },
    });
    const patient = folderEntry('Patient 7', [
      fileEntry(dicom('DICOMDIR')),
      folderEntry(
        'Abdomen',
        ['IM1', 'IM2', 'IM3'].map((n) => fileEntry(dicom(n))),
      ),
      folderEntry(
        'Chest',
        ['1.dcm', '2.dcm'].map((n) => fileEntry(dicom(n))),
      ),
    ]);
    const liver = fileEntry(file('liver.nii.gz'));
    fireEvent.drop(screen.getByText('Drop files or folders here').parentElement!, {
      dataTransfer: {
        files: [],
        items: [patient, liver].map((entry) => ({ webkitGetAsEntry: () => entry })),
      },
    });
    expect(await screen.findByText('3 DICOM files')).toBeInTheDocument();
    expect(screen.getByText('2 DICOM files')).toBeInTheDocument();
    expect(screen.getByText('1 file of another type left out')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Upload 3 scans' }));
    await waitFor(() => expect(uploadBatch).toHaveBeenCalled());
    expect(
      uploadBatch.mock.calls[0]?.[1].map((u: { name: string; files: { path: string }[] }) => [
        u.name,
        u.files.map((f) => f.path),
      ]),
    ).toEqual([
      ['liver', ['liver.nii.gz']],
      ['Abdomen', ['Patient 7/Abdomen/IM1', 'Patient 7/Abdomen/IM2', 'Patient 7/Abdomen/IM3']],
      ['Chest', ['Patient 7/Chest/1.dcm', 'Patient 7/Chest/2.dcm']],
    ]);
  });
});
