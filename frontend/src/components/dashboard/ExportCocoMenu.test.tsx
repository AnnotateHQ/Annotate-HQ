import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ExportCocoMenu from './ExportCocoMenu';
import { useAuthStore } from '@/stores/authStore';

const downloadExport = vi.fn(async () => new Blob(['zip']));
vi.mock('@/api/exports', () => ({
  downloadExport: (...args: unknown[]) => downloadExport(...(args as [])),
}));

describe('ExportCocoMenu', () => {
  beforeEach(() => {
    // The Escape handler only acts on signed-in pages (pageTakesKeys), so the test signs in.
    useAuthStore.setState({ status: 'authenticated' });
    downloadExport.mockClear();
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
  });

  it('asks what to export only once the button is clicked', async () => {
    render(<ExportCocoMenu datasetId="d1" datasetName="Clips" />);
    expect(screen.queryByText('Final set only')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Export COCO/ }));
    expect(screen.getByRole('menuitem', { name: /Final set only/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: /All layers \+ final set/ }));
    await waitFor(() => expect(downloadExport).toHaveBeenCalledWith('d1', 'all', 'stored'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  // A 1080p video's shapes are stored at 1280×720.
  it("offers the video's own size when it is not the stored one", async () => {
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    render(
      <ExportCocoMenu
        datasetId="d1"
        datasetName="Clips"
        video={{ width: 1920, height: 1080, media_kind: 'video' }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Export COCO/ }));
    const box = screen.getByRole('checkbox', { name: 'Original video resolution, 1920×1080' });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('menuitem', { name: /Final set only/ }));
    await waitFor(() => expect(downloadExport).toHaveBeenCalledWith('d1', 'final', 'native'));
    await waitFor(() => expect(saved).toEqual(['Clips_final_coco_1920x1080.zip']));
    click.mockRestore();
  });

  it.each([
    ['a video of the stored size', { width: 1280, height: 720, media_kind: 'video' }],
    ['a CT scan', { width: 512, height: 512, media_kind: 'ct' }],
    ['a video not measured yet', { width: null, height: null, media_kind: 'video' }],
  ])('offers no other size for %s', (_what, video) => {
    render(<ExportCocoMenu datasetId="d1" video={video} />);
    fireEvent.click(screen.getByRole('button', { name: /Export COCO/ }));
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('closes on Escape without exporting', () => {
    render(<ExportCocoMenu datasetId="d1" />);
    fireEvent.click(screen.getByRole('button', { name: /Export COCO/ }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(downloadExport).not.toHaveBeenCalled();
  });
});
