import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import TrainingNow from './TrainingNow';
import type { CurrentTraining } from '../../api/ai';
import { useToastStore } from '../../stores/toastStore';
import { useTrainingStopStore } from '../../stores/trainingStopStore';
import { flushPending, renderWithProviders } from '../../test/render';

const api = vi.hoisted(() => ({
  current: vi.fn(),
  cancelDetector: vi.fn(),
  cancelSam2: vi.fn(),
  finish: vi.fn(),
}));
vi.mock('../../api/ai', () => ({
  fetchCurrentTraining: () => api.current(),
  cancelDetectorTraining: (...a: unknown[]) => api.cancelDetector(...a),
  cancelFinetune: (...a: unknown[]) => api.cancelSam2(...a),
  finishTraining: (...a: unknown[]) => api.finish(...a),
}));

const JOB: NonNullable<CurrentTraining['job']> = {
  job_id: 'j1',
  kind: 'detector',
  name: 'Car detector',
  label_name: null,
  model_size: 's',
  status: 'training',
  progress: 0.42,
  epoch: 12,
  epochs: 100,
  message: null,
  created_by: 'Alex Kim',
  workspace_id: 'ws1',
  workspace_name: 'Cars',
  running_for_seconds: 260,
};

function show(props: { workspaceId?: string; hidden?: boolean } = {}) {
  const { queryClient: qc } = renderWithProviders(
    <TrainingNow workspaceId={props.workspaceId ?? 'ws1'} hidden={props.hidden} />,
  );
  return qc;
}

// A person who leaves the page of a training and comes back, or who comes to train while
// another training runs, sees the running training and can stop it.
describe('TrainingNow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.setState({ toasts: [] });
    useTrainingStopStore.setState({ asked: new Set() });
    api.cancelDetector.mockResolvedValue(undefined);
    api.cancelSam2.mockResolvedValue(undefined);
    api.finish.mockResolvedValue(undefined);
  });

  // On a CPU an epoch can take an hour, so the card estimates the time left.
  // A training that keeps frames aside may stop early, so the card says so;
  // one that keeps none aside trains every epoch.
  it.each([
    ['detector', 5, ', less if it stops early'],
    ['sam2', 5, ', less if it stops early'],
    ['detector', null, ''],
    ['sam2', null, ''],
  ] as const)(
    'shows the time left of a %s training (patience %s)',
    async (kind, patience, early) => {
      const clock = vi.spyOn(Date, 'now');
      const at = (progress: number, second: number) => {
        clock.mockReturnValue(1_000_000 + second * 1000);
        api.current.mockResolvedValue({ job: { ...JOB, kind, progress, patience }, busy: null });
      };
      try {
        at(0.1, 0);
        const qc = show();
        const card = await screen.findByRole('status');
        expect(card).toHaveTextContent('10% · epoch 12');
        // The first value is not used for the pace, which is measured from 12% at 1 s to 20%
        // at 61 s.
        for (const [p, t] of [
          [0.12, 1],
          [0.2, 61],
        ] as const) {
          at(p, t);
          await act(() => qc.refetchQueries());
          // Wait for the render at this moment, before the clock moves on.
          await waitFor(() => expect(card).toHaveTextContent(`${Math.round(p * 100)}%`));
        }
        await waitFor(() =>
          expect(card).toHaveTextContent(
            `20%, about 10 minutes left${early} · epoch 12 of up to 100`,
          ),
        );
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('says what trains, who started it and how far it has got, and stops it', async () => {
    api.current.mockResolvedValue({ job: JOB, busy: null });
    show();
    const card = await screen.findByRole('status');
    expect(card.textContent?.replace(/\s+/g, ' ')).toContain(
      'Training now: Car detector (a YOLOX detector), started by Alex Kim 4 minutes ago.',
    );
    expect(card).toHaveTextContent('42% · epoch 12 of up to 100');
    fireEvent.click(screen.getByRole('button', { name: /Stop without saving/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop training' }));
    await waitFor(() => expect(api.cancelDetector).toHaveBeenCalledWith('j1', 'ws1'));
    expect(api.cancelSam2).not.toHaveBeenCalled();
    expect(api.finish).not.toHaveBeenCalled();
  });

  // People using AI from the editor go first: the card says the training waits for them.
  it('says when the training is paused for the people using AI', async () => {
    const message =
      'Paused: AI is in use in the editor. Training goes on after 3 minutes without AI use.';
    api.current.mockResolvedValue({
      job: { ...JOB, waiting: 'pause', pauses: 1, message },
      busy: null,
    });
    show();
    const card = await screen.findByRole('status');
    expect(card).toHaveTextContent(message);
    expect(card).not.toHaveTextContent('left');
  });

  it('shows no waiting line while the training trains', async () => {
    api.current.mockResolvedValue({ job: { ...JOB, message: 'Training YOLOX-s…' }, busy: null });
    show();
    const card = await screen.findByRole('status');
    expect(card).not.toHaveTextContent('Training YOLOX-s…');
    expect(card).not.toHaveTextContent('Paused');
  });

  // A long training can be stopped while keeping the best epoch so far.
  it('stops one and keeps its best epoch so far', async () => {
    api.current.mockResolvedValue({ job: { ...JOB, best_epoch: 21 }, busy: null });
    show();
    expect(await screen.findByRole('status')).toHaveTextContent('best so far: epoch 21');
    fireEvent.click(screen.getByRole('button', { name: /Stop and keep the best so far/ }));
    await waitFor(() => expect(api.finish).toHaveBeenCalledWith('detector', 'j1', 'ws1'));
    expect(api.cancelDetector).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: /Keeping the best so far/ })).toBeDisabled();
    // Its progress no longer measures the time to the end, so no time left is shown.
    expect(useTrainingStopStore.getState().asked.has('j1')).toBe(true);
  });

  it('says why when it cannot keep one now, and the buttons work again', async () => {
    api.current.mockResolvedValue({ job: JOB, busy: null });
    api.finish.mockRejectedValue(
      Object.assign(new Error('Wait until the first epoch ends, or use Stop.'), { status: 409 }),
    );
    show();
    fireEvent.click(await screen.findByRole('button', { name: /Stop and keep the best so far/ }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          message: 'Wait until the first epoch ends, or use Stop.',
        }),
      ),
    );
    expect(screen.getByRole('button', { name: /Stop and keep the best so far/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Stop without saving/ })).toBeEnabled();
    expect(useTrainingStopStore.getState().asked.has('j1')).toBe(false);
  });

  it('shows the best epoch is being kept, with both buttons disabled', async () => {
    api.current.mockResolvedValue({ job: { ...JOB, finishing: true }, busy: null });
    show();
    expect(await screen.findByRole('button', { name: /Keeping the best so far/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Stop without saving/ })).toBeDisabled();
  });

  it("stops a SAM2 training by SAM2's route, and names another workspace", async () => {
    api.current.mockResolvedValue({
      job: { ...JOB, kind: 'sam2', name: 'Wound', workspace_id: 'ws2', workspace_name: 'Cars' },
      busy: null,
    });
    show();
    const card = await screen.findByRole('status');
    expect(card.textContent?.replace(/\s+/g, ' ')).toContain(
      'Wound (a SAM2 model), started by Alex Kim 4 minutes ago, in the workspace Cars.',
    );
    fireEvent.click(screen.getByRole('button', { name: /Stop and keep the best so far/ }));
    await waitFor(() => expect(api.finish).toHaveBeenCalledWith('sam2', 'j1', 'ws2'));
  });

  it("stops a SAM2 training without saving by SAM2's route", async () => {
    api.current.mockResolvedValue({
      job: { ...JOB, kind: 'sam2', workspace_id: 'ws2' },
      busy: null,
    });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /Stop without saving/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop training' }));
    await waitFor(() => expect(api.cancelSam2).toHaveBeenCalledWith('j1', 'ws2'));
  });

  it("says only that one is going when it is someone else's", async () => {
    api.current.mockResolvedValue({ job: null, busy: { running_for_seconds: 30 } });
    show();
    expect(await screen.findByRole('status')).toHaveTextContent(
      'The AI service is training a model for someone else (started less than a minute ago).',
    );
    expect(screen.queryByRole('button', { name: /Stop/ })).toBeNull();
  });

  it('shows nothing when no training runs, or when the view shows its own training', async () => {
    api.current.mockResolvedValue({ job: null, busy: null });
    show();
    await waitFor(() => expect(api.current).toHaveBeenCalled());
    expect(screen.queryByRole('status')).toBeNull();
    api.current.mockClear();
    api.current.mockResolvedValue({ job: JOB, busy: null });
    show({ hidden: true });
    await flushPending();
    expect(api.current).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
