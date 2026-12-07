import type { DetectorJob, FinetuneJob } from '../api/ai';
import { frameNaming } from './frameNaming';
import { formatRemaining } from './time';

/** A training's time left, to its last epoch: "about 12 minutes left", plus
 *  ", less if it stops early" when it may stop sooner (frames are kept aside to
 *  check it, or its epoch count is a maximum, shown as "up to"). */
export function trainingLeft(seconds: number, mayStopEarly: boolean): string {
  return `${formatRemaining(seconds)} left${mayStopEarly ? ', less if it stops early' : ''}`;
}

/** The two sets a training uses, in the same colours on every chart: the
 *  frames it learns from, and the frames kept aside to check it after each
 *  epoch (a validated palette: blue and orange pass every colour-blind check). */
export const TRAINING_COLOR = '#2a78d6';
export const HELD_BACK_COLOR = '#eb6834';

interface CurveSeries {
  key: string;
  name: string;
  color: string;
}

export interface CurveChart {
  title: string;
  series: CurveSeries[];
}

export interface Curves {
  rows: Record<string, number | null | undefined>[];
  charts: CurveChart[];
  keptEpoch: number | null;
  keptLabel: string;
  note: string;
}

/** Round epochs to mark on the axis, at most six: 2, 4, 6, 8 or 10, 20, 30
 *  rather than wherever the chart would put them (1, 16, 31, 46). */
export function epochTicks(last: number): number[] {
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500].find((s) => last / s <= 6) ?? 1000;
  const ticks: number[] = [];
  for (let t = step; t <= last; t += step) ticks.push(t);
  return ticks.length > 0 ? ticks : [last];
}

// The series names, worded for a scan's slices or a video's frames.
const training = () => `Training ${frameNaming().words}`;
const heldBackName = () => `${frameNaming().Words} kept aside`;
const ENDED = new Set(['evaluating', 'done']);

/** Which epoch a training keeps when no frames are kept aside: the AI service
 *  keeps a SAM2 model's best epoch on its training frames, and a detector's
 *  last. `rule` says it before the end, `ending` names the epoch kept after. */
interface NoneAside {
  rule: string;
  ending: (kept: number | null, ran: number) => string;
}

/** A sentence on how the training stops and which epoch it keeps. */
function stoppingWords(
  ended: boolean,
  kept: number | null,
  ran: number,
  epochs: number | undefined,
  patience: number | null | undefined,
  what: string,
  noneAside: NoneAside,
): string {
  if (patience == null) {
    const tooFew = `Too few ${frameNaming().words} to keep any aside`;
    // A stopped training ends before the epochs planned, so the end names the epoch kept.
    if (ended) return `${tooFew}. Kept: ${noneAside.ending(kept, ran)}.`;
    return `${tooFew}: it trains ${epochs ?? ran} epochs and keeps ${noneAside.rule}.`;
  }
  if (ended) {
    return `Kept: epoch ${kept ?? ran}, the best ${what} on the ${frameNaming().words} kept aside, of ${ran} epochs.`;
  }
  return (
    `${kept != null ? `Best so far: epoch ${kept}. ` : ''}It stops after ${patience} epochs ` +
    `without gain on the ${frameNaming().words} kept aside${epochs ? `, or at epoch ${epochs}` : ''}.`
  );
}

/** A SAM2 fine-tune's curves: loss and IoU on both sets. */
export function sam2Curves(job: FinetuneJob | null | undefined): Curves | null {
  const history = job?.history ?? [];
  if (!job || history.length === 0) return null;
  const heldBack = job.patience != null;
  const ended = ENDED.has(job.status);
  const kept = job.best_epoch ?? null;
  return {
    rows: history.map((h) => ({
      epoch: h.epoch,
      train_loss: h.train_loss,
      train_iou: h.train_iou,
      val_loss: heldBack ? h.val_loss : null,
      val_iou: heldBack ? h.val_iou : null,
    })),
    charts: [
      {
        title: 'Loss (lower is better)',
        series: [
          { key: 'train_loss', name: training(), color: TRAINING_COLOR },
          ...(heldBack ? [{ key: 'val_loss', name: heldBackName(), color: HELD_BACK_COLOR }] : []),
        ],
      },
      {
        title: 'Accuracy, IoU (higher is better)',
        series: [
          { key: 'train_iou', name: training(), color: TRAINING_COLOR },
          ...(heldBack ? [{ key: 'val_iou', name: heldBackName(), color: HELD_BACK_COLOR }] : []),
        ],
      },
    ],
    keptEpoch: heldBack ? kept : null,
    keptLabel: ended ? 'Kept' : 'Best so far',
    note: stoppingWords(ended, kept, history.length, job.epochs, job.patience, 'IoU', {
      rule: `the epoch with the best IoU on the ${training().toLowerCase()}`,
      ending: (best, ran) =>
        `epoch ${best ?? ran}, the best IoU on the ${training().toLowerCase()}, of ${ran} epochs`,
    }),
  };
}

/** A detector's curves: its loss on the training frames, and how well it
 *  finds the objects on the frames kept aside (mAP50-95, which mostly decides
 *  the epoch kept). */
export function yoloCurves(job: DetectorJob | null | undefined): Curves | null {
  const history = job?.history ?? [];
  if (!job || history.length === 0) return null;
  const heldBack = job.patience != null;
  const ended = ENDED.has(job.status);
  const kept = job.best_epoch ?? null;
  return {
    rows: history.map((h) => ({ epoch: h.epoch, loss: h.loss, map50_95: h.map50_95 })),
    charts: [
      {
        title: 'Loss (lower is better)',
        series: [{ key: 'loss', name: training(), color: TRAINING_COLOR }],
      },
      ...(heldBack
        ? [
            {
              title: 'mAP50-95 (higher is better)',
              series: [{ key: 'map50_95', name: heldBackName(), color: HELD_BACK_COLOR }],
            },
          ]
        : []),
    ],
    keptEpoch: heldBack ? kept : null,
    keptLabel: ended ? 'Kept' : 'Best so far',
    note: stoppingWords(ended, kept, history.length, job.epochs, job.patience, 'score', {
      rule: 'the last',
      ending: (_best, ran) => `epoch ${ran}, the last`,
    }),
  };
}
