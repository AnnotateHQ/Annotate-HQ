import { describe, expect, it } from 'vitest';

import type { DetectorJob, FinetuneJob } from '../api/ai';
import {
  HELD_BACK_COLOR,
  TRAINING_COLOR,
  epochTicks,
  sam2Curves,
  yoloCurves,
} from './trainingCurves';

const sam2 = (over: Partial<FinetuneJob>): FinetuneJob =>
  ({ job_id: 'j', status: 'training', ...over }) as FinetuneJob;
const yolo = (over: Partial<DetectorJob>): DetectorJob =>
  ({ job_id: 'd', status: 'training', ...over }) as DetectorJob;

const history = [
  { epoch: 1, train_loss: 0.9, train_iou: 0.5, val_loss: 0.95, val_iou: 0.48 },
  { epoch: 2, train_loss: 0.7, train_iou: 0.6, val_loss: 0.8, val_iou: 0.55 },
  { epoch: 3, train_loss: 0.6, train_iou: 0.65, val_loss: 0.85, val_iou: 0.54 },
];

describe('sam2Curves', () => {
  it('draws nothing before the first epoch', () => {
    expect(sam2Curves(null)).toBeNull();
    expect(sam2Curves(sam2({ history: [] }))).toBeNull();
  });

  it('shows loss and IoU on both sets, in the same colours', () => {
    const c = sam2Curves(sam2({ history, patience: 5, epochs: 40, best_epoch: 2 }))!;
    expect(c.rows).toHaveLength(3);
    expect(c.charts.map((ch) => ch.title)).toEqual([
      'Loss (lower is better)',
      'Accuracy, IoU (higher is better)',
    ]);
    for (const chart of c.charts) {
      expect(chart.series.map((s) => s.color)).toEqual([TRAINING_COLOR, HELD_BACK_COLOR]);
      expect(chart.series.map((s) => s.name)).toEqual(['Training frames', 'Frames kept aside']);
    }
  });

  it('while running, says the best so far and how it stops', () => {
    const c = sam2Curves(sam2({ history, patience: 5, epochs: 40, best_epoch: 2 }))!;
    expect(c.keptEpoch).toBe(2);
    expect(c.keptLabel).toBe('Best so far');
    expect(c.note).toBe(
      'Best so far: epoch 2. It stops after 5 epochs without gain on the frames kept aside, or at epoch 40.',
    );
  });

  it('once ended, says which epoch was kept', () => {
    const c = sam2Curves(
      sam2({ status: 'done', history, patience: 5, epochs: 40, best_epoch: 2 }),
    )!;
    expect(c.keptLabel).toBe('Kept');
    expect(c.note).toBe('Kept: epoch 2, the best IoU on the frames kept aside, of 3 epochs.');
  });

  // It said "keeps the last", while the AI service keeps the epoch whose IoU
  // on the training frames is best.
  it('with no frames kept aside, draws training only and keeps its best epoch on them', () => {
    const c = sam2Curves(sam2({ history, patience: null, epochs: 15 }))!;
    expect(c.charts.every((ch) => ch.series.length === 1)).toBe(true);
    expect(c.rows.every((r) => r.val_iou == null && r.val_loss == null)).toBe(true);
    expect(c.keptEpoch).toBeNull();
    expect(c.note).toBe(
      'Too few frames to keep any aside: it trains 15 epochs and keeps the epoch with the best IoU on the training frames.',
    );
  });

  // Stopped at epoch 3 of 15, it still said "it trains 15 epochs".
  it('with no frames kept aside, says at the end which epoch was kept', () => {
    const c = sam2Curves(
      sam2({ status: 'done', history, patience: null, epochs: 15, best_epoch: 2 }),
    )!;
    expect(c.keptLabel).toBe('Kept');
    expect(c.note).toBe(
      'Too few frames to keep any aside. Kept: epoch 2, the best IoU on the training frames, of 3 epochs.',
    );
  });
});

describe('yoloCurves', () => {
  const yoloHistory = [
    { epoch: 1, loss: 5.1, map50: 0.1, map50_95: 0.05 },
    { epoch: 2, loss: 4.2, map50: 0.3, map50_95: 0.15 },
  ];

  it('draws nothing before the first epoch', () => {
    expect(yoloCurves(undefined)).toBeNull();
    expect(yoloCurves(yolo({ history: [] }))).toBeNull();
  });

  it('shows the training loss and the score on the frames kept aside', () => {
    const c = yoloCurves(yolo({ history: yoloHistory, patience: 50, epochs: 100, best_epoch: 2 }))!;
    expect(c.charts.map((ch) => ch.title)).toEqual([
      'Loss (lower is better)',
      'mAP50-95 (higher is better)',
    ]);
    expect(c.charts[0]!.series[0]!.color).toBe(TRAINING_COLOR);
    expect(c.charts[1]!.series[0]!.color).toBe(HELD_BACK_COLOR);
    expect(c.rows[1]).toEqual({ epoch: 2, loss: 4.2, map50_95: 0.15 });
    expect(c.note).toContain('It stops after 50 epochs without gain');
  });

  it('with no frames kept aside, has no score chart and keeps the last epoch', () => {
    const c = yoloCurves(yolo({ history: yoloHistory, patience: null, epochs: 100 }))!;
    expect(c.charts).toHaveLength(1);
    expect(c.keptEpoch).toBeNull();
    expect(c.note).toBe(
      'Too few frames to keep any aside: it trains 100 epochs and keeps the last.',
    );
  });

  it('with no frames kept aside, says at the end which epoch was kept', () => {
    const c = yoloCurves(
      yolo({ status: 'done', history: yoloHistory, patience: null, epochs: 100 }),
    )!;
    expect(c.note).toBe('Too few frames to keep any aside. Kept: epoch 2, the last.');
  });

  it('once ended, says which epoch was kept', () => {
    const c = yoloCurves(
      yolo({ status: 'done', history: yoloHistory, patience: 50, epochs: 100, best_epoch: 2 }),
    )!;
    expect(c.note).toBe('Kept: epoch 2, the best score on the frames kept aside, of 2 epochs.');
  });
});

describe('epochTicks', () => {
  it('marks round epochs, at most six', () => {
    expect(epochTicks(1)).toEqual([1]);
    expect(epochTicks(3)).toEqual([1, 2, 3]);
    expect(epochTicks(9)).toEqual([2, 4, 6, 8]);
    expect(epochTicks(12)).toEqual([2, 4, 6, 8, 10, 12]);
    expect(epochTicks(40)).toEqual([10, 20, 30, 40]);
    expect(epochTicks(52)).toEqual([10, 20, 30, 40, 50]);
    expect(epochTicks(100)).toEqual([20, 40, 60, 80, 100]);
  });
});
