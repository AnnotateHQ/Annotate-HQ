import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import UploadModelPanel from './UploadModelPanel';
import type { Label } from '../../api/labels';

const aiStatus = vi.fn();
vi.mock('../../api/ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/ai')>()),
  getAIStatus: () => aiStatus(),
}));
const { wsKind } = vi.hoisted(() => ({ wsKind: vi.fn(() => 'ct') }));
vi.mock('../../api/workspaces', () => ({
  fetchWorkspace: vi.fn(async () => ({ id: 'ws-1', kind: wsKind() })),
}));
vi.mock('../../api/modelUpload', () => ({
  uploadSam2Model: vi.fn(),
  uploadDetectorFile: vi.fn(),
  finishDetectorUpload: vi.fn(),
  cancelDetectorUpload: vi.fn(),
}));
import {
  cancelDetectorUpload,
  finishDetectorUpload,
  uploadDetectorFile,
  uploadSam2Model,
} from '../../api/modelUpload';
import { flushPending } from '../../test/render';

const labels = [
  { id: 'l-person', name: 'Person', label_type: 'shape' },
  { id: 'l-tool', name: 'Tool', label_type: 'shape' },
] as Label[];

function show(onDone = vi.fn()) {
  const view = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <UploadModelPanel workspaceId="ws-1" labels={labels} onDone={onDone} />
    </QueryClientProvider>,
  );
  return { onDone, unmount: view.unmount };
}

const pick = (name: string) => {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File(['weights'], name);
  fireEvent.change(input, { target: { files: [file] } });
  return file;
};

describe('UploadModelPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    aiStatus.mockResolvedValue({
      available: true,
      upload_sizes: ['small', 'large', 'medsam2', 'tiny', 'base_plus'],
    });
  });

  it('uploads a SAM2 file for a label, saying which SAM2 it is', async () => {
    vi.mocked(uploadSam2Model).mockResolvedValue({ model_id: 'm1', name: 'x' });
    const { onDone } = show();
    const file = pick('sam2.1_hiera_base_plus.pt');
    fireEvent.change(screen.getByLabelText('Which SAM2'), { target: { value: 'base_plus' } });
    const upload = screen.getByRole('button', { name: 'Upload' });
    // The category is asked first.
    expect(upload).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'l-tool' } });
    // Used for its label at once unless unticked.
    expect(screen.getByLabelText('Use it for Tool in AI Segment')).toBeChecked();
    fireEvent.change(screen.getByLabelText('Description (optional)'), {
      target: { value: '  Anatomy only ' },
    });
    fireEvent.click(upload);
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('sam2'));
    // The form starts again, empty.
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(vi.mocked(uploadSam2Model).mock.calls[0]!.slice(0, 3)).toEqual([
      'ws-1',
      file,
      {
        size: 'base_plus',
        labelId: 'l-tool',
        name: 'sam2.1_hiera_base_plus',
        description: 'Anatomy only',
        use: 'label',
      },
    ]);
    expect(screen.getByLabelText<HTMLInputElement>('Description (optional)').value).toBe('');
  });

  it('uploads a generalist SAM2 file for every label, its size found from the file', async () => {
    vi.mocked(uploadSam2Model).mockResolvedValue({ model_id: 'm1', name: 'x' });
    const { onDone } = show();
    const file = pick('surgery.pt');
    expect(screen.getByLabelText<HTMLSelectElement>('Which SAM2').value).toBe('auto');
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'generalist' } });
    // A generalist replaces the model of every label only when asked.
    const useIt = screen.getByLabelText('Use it for all labels in AI Segment');
    expect(useIt).not.toBeChecked();
    fireEvent.click(useIt);
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('sam2'));
    expect(vi.mocked(uploadSam2Model).mock.calls[0]!.slice(0, 3)).toEqual([
      'ws-1',
      file,
      { size: 'auto', labelId: null, name: 'surgery', description: '', use: 'all' },
    ]);
  });

  it('uploads a SAM2 file used for nothing yet', async () => {
    vi.mocked(uploadSam2Model).mockResolvedValue({ model_id: 'm1', name: 'x' });
    const { onDone } = show();
    pick('later.pt');
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'generalist' } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('sam2'));
    expect(vi.mocked(uploadSam2Model).mock.calls[0]![2]).toMatchObject({
      labelId: null,
      use: 'none',
    });
  });

  it('uploads a SAM2 file for a label without using it yet', async () => {
    vi.mocked(uploadSam2Model).mockResolvedValue({ model_id: 'm1', name: 'x' });
    const { onDone } = show();
    pick('later.pt');
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'l-tool' } });
    fireEvent.click(screen.getByLabelText('Use it for Tool in AI Segment'));
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('sam2'));
    expect(vi.mocked(uploadSam2Model).mock.calls[0]![2]).toMatchObject({
      labelId: 'l-tool',
      use: 'none',
    });
  });

  it('names every file type the file picker accepts', async () => {
    show();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const hint = screen.getByText(/^A checkpoint/).textContent ?? '';
    for (const type of input.accept.split(',')) expect(hint).toContain(type);
    await flushPending();
  });

  it('offers MedSAM2 only where the AI service does, saying research only', async () => {
    show();
    await screen.findByRole('option', { name: 'MedSAM2 (research only)' });
    fireEvent.change(screen.getByLabelText('Which SAM2'), { target: { value: 'medsam2' } });
    expect(screen.getByText(/research and education only/)).toBeInTheDocument();
  });

  // MedSAM2 has the weights of SAM2 Tiny, so the file alone would make it Tiny.
  it('sends a file named MedSAM2 as MedSAM2 when its size is found from the file', async () => {
    vi.mocked(uploadSam2Model).mockResolvedValue({ model_id: 'm1', name: 'x' });
    const { onDone } = show();
    await screen.findByRole('option', { name: 'MedSAM2 (research only)' });
    pick('MedSAM2_latest.pt');
    expect(screen.getByText(/research and education only/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'generalist' } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('sam2'));
    expect(vi.mocked(uploadSam2Model).mock.calls[0]![2]).toMatchObject({ size: 'medsam2' });
  });

  // MedSAM2 is trained on medical scans, so it is offered in CT scans workspaces only.
  it('does not offer MedSAM2 in a video workspace', async () => {
    wsKind.mockReturnValue('video');
    show();
    await screen.findByRole('option', { name: /Large/ });
    await flushPending();
    expect(screen.queryByRole('option', { name: /MedSAM2/ })).not.toBeInTheDocument();
    // Nor by the file's name.
    vi.mocked(uploadSam2Model).mockResolvedValue({ model_id: 'm1', name: 'x' });
    pick('MedSAM2_latest.pt');
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'generalist' } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(uploadSam2Model).toHaveBeenCalled());
    expect(vi.mocked(uploadSam2Model).mock.calls[0]![2]).toMatchObject({ size: 'auto' });
    wsKind.mockReturnValue('ct');
  });

  it('shows why the server refused a file', async () => {
    vi.mocked(uploadSam2Model).mockRejectedValue(
      Object.assign(new Error('x'), {
        isAxiosError: true,
        response: {
          status: 400,
          data: {
            detail: 'These weights do not fit SAM2 Large (390 missing). They look like SAM2 Small.',
          },
        },
      }),
    );
    show();
    pick('small.pt');
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'l-tool' } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    expect(await screen.findByText(/They look like SAM2 Small/)).toBeInTheDocument();
  });

  it('reads a YOLOX file, then keeps it with the classes matched to labels', async () => {
    vi.mocked(uploadDetectorFile).mockResolvedValue({
      pending_id: 'p1',
      model_size: 's',
      num_classes: 3,
      class_names: ['person', 'bicycle', 'car'],
      names_from: 'coco',
      name: null,
    });
    vi.mocked(finishDetectorUpload).mockResolvedValue({} as never);
    const { onDone } = show();
    fireEvent.click(screen.getByLabelText('YOLOX (boxes, for Detect)'));
    pick('yolox_s.pth');
    fireEvent.click(screen.getByRole('button', { name: 'Upload and read' }));

    // A class named like a label starts matched to it.
    const person = await screen.findByLabelText<HTMLSelectElement>('Label for class 0 (person)');
    expect(person.value).toBe('l-person');
    expect(screen.getByText(/COCO's, in case it was trained on COCO/)).toBeInTheDocument();
    expect(screen.getByText('1 of 3 matched.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Label for class 2 (car)'), {
      target: { value: 'l-tool' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Keep the detector' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('yolo'));
    expect(finishDetectorUpload).toHaveBeenCalledWith(
      'ws-1',
      'p1',
      'yolox_s',
      ['l-person', null, 'l-tool'],
      '',
    );
  });

  it('keeps a detector with the description in the downloaded file, or the one typed', async () => {
    vi.mocked(uploadDetectorFile).mockResolvedValue({
      pending_id: 'p3',
      model_size: 's',
      num_classes: 1,
      class_names: ['Tool'],
      names_from: 'file',
      name: 'Tools',
      description: 'Instruments only',
    });
    vi.mocked(finishDetectorUpload).mockResolvedValue({} as never);
    const { onDone } = show();
    fireEvent.click(screen.getByLabelText('YOLOX (boxes, for Detect)'));
    pick('tools.zip');
    fireEvent.click(screen.getByRole('button', { name: 'Upload and read' }));
    await screen.findByLabelText('Label for class 0 (Tool)');
    const description = screen.getByLabelText<HTMLInputElement>('Description (optional)');
    expect(description.value).toBe('Instruments only');
    fireEvent.change(description, { target: { value: 'Scissors and graspers ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Keep the detector' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('yolo'));
    expect(finishDetectorUpload).toHaveBeenCalledWith(
      'ws-1',
      'p3',
      'Tools',
      ['l-tool'],
      'Scissors and graspers',
    );
  });

  it('keeps no detector with every class left out, and throws a read file away on cancel', async () => {
    vi.mocked(uploadDetectorFile).mockResolvedValue({
      pending_id: 'p2',
      model_size: 'tiny',
      num_classes: 2,
      class_names: null,
      names_from: null,
      name: null,
    });
    vi.mocked(cancelDetectorUpload).mockResolvedValue();
    show();
    fireEvent.click(screen.getByLabelText('YOLOX (boxes, for Detect)'));
    pick('mine.pth');
    fireEvent.click(screen.getByRole('button', { name: 'Upload and read' }));
    await screen.findByLabelText('Label for class 1');
    expect(screen.getByRole('button', { name: 'Keep the detector' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancelDetectorUpload).toHaveBeenCalledWith('ws-1', 'p2');
    // Back to the first step.
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled();
  });

  it('stops an upload still sending when the page is left', async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(uploadSam2Model).mockImplementation((_ws, _file, _opts, _progress, s) => {
      signal = s;
      return new Promise(() => {});
    });
    const { unmount } = show();
    pick('sam2.1_hiera_large.pt');
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'l-tool' } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(signal).toBeDefined());
    unmount();
    expect(signal!.aborted).toBe(true);
  });

  it('throws a read detector file away when the page is left', async () => {
    vi.mocked(uploadDetectorFile).mockResolvedValue({
      pending_id: 'p3',
      model_size: 'tiny',
      num_classes: 1,
      class_names: null,
      names_from: null,
      name: null,
    });
    vi.mocked(cancelDetectorUpload).mockResolvedValue();
    const { unmount } = show();
    fireEvent.click(screen.getByLabelText('YOLOX (boxes, for Detect)'));
    pick('mine.pth');
    fireEvent.click(screen.getByRole('button', { name: 'Upload and read' }));
    await screen.findByLabelText('Label for class 0');
    unmount();
    expect(cancelDetectorUpload).toHaveBeenCalledWith('ws-1', 'p3');
  });
});
