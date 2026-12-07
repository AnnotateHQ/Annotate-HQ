import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import SeriesChooser from './SeriesChooser';
import { useToastStore } from '@/stores/toastStore';
import type { ScanSeries, ScanSeriesChoice } from '@/types';

vi.mock('@/api/media', () => ({ chooseScanSeries: vi.fn() }));
import { chooseScanSeries } from '@/api/media';
import { flushPending } from '../../test/render';

const series = (uid: string, over: Partial<ScanSeries>): ScanSeries => ({
  uid,
  number: null,
  description: null,
  modality: 'CT',
  images: 1,
  plane: 'axial',
  thickness: null,
  rows: 512,
  columns: 512,
  ...over,
});

// A typical PACS export: a scout, the thin axial stack and a coronal reformat.
const choice: ScanSeriesChoice = {
  choose_series: [
    series('scout', { number: 1, description: 'Topogram', plane: 'single' }),
    series('thin', { number: 2, description: 'Abdomen 1.0', images: 412, thickness: 1 }),
    series('cor', { number: 4, description: 'Cor 3mm', images: 160, plane: 'coronal' }),
  ],
  suggested: 'thin',
};

const show = (canChoose = true, onChosen = vi.fn(), offered = choice) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SeriesChooser datasetId="ds-1" choice={offered} canChoose={canChoose} onChosen={onChosen} />
    </QueryClientProvider>,
  );

describe('SeriesChooser', () => {
  beforeEach(() => vi.mocked(chooseScanSeries).mockReset());

  it('lists the series by number with the main axial one picked', () => {
    show();
    expect(screen.getByRole('heading', { name: 'This zip has 3 series' })).toBeTruthy();
    const radios = screen.getAllByRole<HTMLInputElement>('radio');
    expect(radios.map((r) => r.checked)).toEqual([false, true, false]);
    expect(screen.getByText('Axial · 412 images · 1 mm · 512×512 · CT')).toBeTruthy();
    expect(screen.getByText('Coronal · 160 images · 512×512 · CT')).toBeTruthy();
    expect(screen.getByText('Main axial')).toBeTruthy();
  });

  it('sends the picked series to be read', async () => {
    vi.mocked(chooseScanSeries).mockResolvedValue(['ds-1']);
    const onChosen = vi.fn();
    show(true, onChosen);
    fireEvent.click(screen.getByLabelText(/Cor 3mm/));
    fireEvent.click(screen.getByRole('button', { name: 'Use this series' }));
    await waitFor(() => expect(onChosen).toHaveBeenCalledWith(['ds-1']));
    expect(chooseScanSeries).toHaveBeenCalledWith('ds-1', { seriesUid: 'cor' });
  });

  it('can make one dataset per series, the main axial one here and no scout', async () => {
    vi.mocked(chooseScanSeries).mockResolvedValue(['ds-1', 'ds-2']);
    const onChosen = vi.fn();
    show(true, onChosen);
    expect(screen.getByText(/this one takes Abdomen 1\.0/)).toBeTruthy();
    expect(screen.getByText(/Series of one image, like a scout, are left out\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'One dataset per series (2)' }));
    await waitFor(() => expect(onChosen).toHaveBeenCalledWith(['ds-1', 'ds-2']));
    expect(chooseScanSeries).toHaveBeenCalledWith('ds-1', { each: true });
  });

  it('does not offer one dataset per series when only scouts are beside the main one', () => {
    show(true, vi.fn(), { ...choice, choose_series: choice.choose_series.slice(0, 2) });
    expect(screen.getByText('Choose the one to annotate.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /One dataset per series/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Use this series' })).toBeTruthy();
  });

  // When the reply is lost, the server may already have made the datasets. Reloading the
  // dataset removes the chooser, so the person does not choose again and get an error.
  it('reads the dataset and the list again when the choice fails', async () => {
    // mockRejectedValueOnce, not mockRejectedValue: the beforeEach above returns the mock
    // (mockReset returns it), so vitest calls it again as a teardown after the test, and a
    // lasting rejection would then go unhandled.
    vi.mocked(chooseScanSeries).mockRejectedValueOnce(new Error('Network Error'));
    const client = new QueryClient();
    const reread = vi.spyOn(client, 'invalidateQueries');
    render(
      <QueryClientProvider client={client}>
        <SeriesChooser datasetId="ds-1" choice={choice} canChoose onChosen={vi.fn()} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'One dataset per series (2)' }));
    await waitFor(() => expect(reread).toHaveBeenCalledWith({ queryKey: ['dataset', 'ds-1'] }));
    expect(reread).toHaveBeenCalledWith({ queryKey: ['datasets'] });
  });

  // When the choice went through but its reply was lost, the scan is being read, so the
  // "server could not be reached" error must go: there is nothing left to try again.
  describe('a choice whose reply was lost', () => {
    const lost = { isAxiosError: true, message: 'Network Error' };
    const waiting = { media_kind: 'ct', video_status: 'pending', scan_meta: choice };
    const reading = {
      media_kind: 'ct',
      video_status: 'uploading',
      scan_meta: { series_uid: 'thin' },
    };

    function Page({ read }: { read: () => Promise<unknown> }) {
      useQuery({ queryKey: ['dataset', 'ds-1'], queryFn: read });
      return <SeriesChooser datasetId="ds-1" choice={choice} canChoose onChosen={vi.fn()} />;
    }
    const open = (read: () => Promise<unknown>) =>
      render(
        <QueryClientProvider client={new QueryClient()}>
          <Page read={read} />
        </QueryClientProvider>,
      );
    const messages = () => useToastStore.getState().toasts.map((t) => t.message);

    beforeEach(() => useToastStore.setState({ toasts: [] }));

    it('removes the error toast when the reloaded dataset shows the choice was made', async () => {
      vi.mocked(chooseScanSeries).mockRejectedValueOnce(lost);
      const read = vi.fn().mockResolvedValueOnce(waiting).mockResolvedValue(reading);
      open(read);
      await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: 'One dataset per series (2)' }));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(messages()).toEqual([]));
    });

    it('keeps the error toast when the dataset is still waiting for a series', async () => {
      vi.mocked(chooseScanSeries).mockRejectedValueOnce(lost);
      const read = vi.fn().mockResolvedValue(waiting);
      open(read);
      await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: 'Use this series' }));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      await flushPending();
      expect(messages()).toEqual([
        'The server could not be reached. Check your connection, then try again.',
      ]);
    });
  });

  it('is read-only for someone who does not manage the dataset', () => {
    show(false);
    expect(screen.getByText('A manager chooses which one to annotate.')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    // The radios are disabled through their fieldset.
    expect(screen.getAllByRole('radio').every((r) => r.matches(':disabled'))).toBe(true);
  });
});
