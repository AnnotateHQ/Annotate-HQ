import { describe, it, expect } from 'vitest';
import { verdictBadge, verdictMessage, wasNotTested } from './finetuneVerdict';
import type { EvalSummary, FinetuneEvaluation } from '../api/ai';

function summary(over: Partial<EvalSummary> = {}): EvalSummary {
  return {
    frames: 10,
    base_iou: 0.5,
    finetuned_iou: 0.5,
    delta: 0,
    win_rate: 0.5,
    wins: 5,
    ties: 0,
    losses: 5,
    ...over,
  };
}

function evaluation(over: Partial<FinetuneEvaluation> = {}): FinetuneEvaluation {
  return {
    base_model: 'large',
    eval_frames: 10,
    prompted: null,
    propagation: null,
    verdict: {
      beats_base: false,
      recommended: false,
      primary_test: null,
      headline: '',
      min_delta: 0.01,
    },
    ...over,
  };
}

describe('verdictBadge', () => {
  it('is "none" when there is no evaluation', () => {
    expect(verdictBadge(null).tone).toBe('none');
    expect(verdictBadge(undefined).tone).toBe('none');
  });

  it('is "none" when neither test produced a summary', () => {
    expect(verdictBadge(evaluation()).tone).toBe('none');
  });

  it('reports a win without asking to confirm', () => {
    const b = verdictBadge(
      evaluation({
        propagation: summary({
          base_iou: 0.6,
          finetuned_iou: 0.72,
          delta: 0.12,
          win_rate: 0.8,
          wins: 8,
        }),
        verdict: {
          beats_base: true,
          recommended: true,
          primary_test: 'propagation',
          headline: 'x',
          min_delta: 0.01,
        },
      }),
    );
    expect(b.tone).toBe('good');
    expect(b.needsConfirm).toBe(false);
    expect(b.label).toContain('+12.0%');
    expect(b.detail).toContain('propagation');
  });

  it('flags base-is-better and requires confirmation', () => {
    const b = verdictBadge(
      evaluation({
        propagation: summary({
          base_iou: 0.7,
          finetuned_iou: 0.6,
          delta: -0.1,
          win_rate: 0.2,
          wins: 2,
        }),
        verdict: {
          beats_base: false,
          recommended: false,
          primary_test: 'propagation',
          headline: 'x',
          min_delta: 0.01,
        },
      }),
    );
    expect(b.tone).toBe('bad');
    expect(b.needsConfirm).toBe(true);
    expect(b.label).toBe('Base is better');
  });

  it('flags a too-close-to-call result as neutral, still confirming', () => {
    const b = verdictBadge(
      evaluation({
        propagation: summary({ base_iou: 0.7, finetuned_iou: 0.705, delta: 0.005, win_rate: 0.5 }),
        verdict: {
          beats_base: false,
          recommended: false,
          primary_test: 'propagation',
          headline: 'x',
          min_delta: 0.01,
        },
      }),
    );
    expect(b.tone).toBe('neutral');
    expect(b.needsConfirm).toBe(true);
    expect(b.label).toBe('No gain vs base');
  });

  it('calls an average gain that most frames do not share mixed, still confirming', () => {
    const b = verdictBadge(
      evaluation({
        prompted: summary({
          frames: 6,
          base_iou: 0.891,
          finetuned_iou: 0.96,
          delta: 0.069,
          win_rate: 1 / 3,
          wins: 2,
          losses: 4,
        }),
        verdict: {
          beats_base: false,
          recommended: false,
          primary_test: 'prompted',
          headline: 'x',
          min_delta: 0.01,
        },
      }),
    );
    expect(b.tone).toBe('neutral');
    expect(b.needsConfirm).toBe(true);
    expect(b.label).toBe('Mixed vs base');
    expect(b.detail).toContain('won 2/6');
  });

  // With a single test frame, a verdict such as "No gain vs base ... won 0/1"
  // means nothing.
  it('gives no verdict from fewer than 5 test frames, and explains why', () => {
    const one = verdictBadge(
      evaluation({
        prompted: summary({ frames: 1, base_iou: 0.9, finetuned_iou: 0.8, delta: -0.1, wins: 0 }),
        verdict: {
          beats_base: false,
          recommended: false,
          primary_test: 'prompted',
          headline: 'x',
          min_delta: 0.01,
        },
      }),
    );
    expect(one).toEqual({
      tone: 'neutral',
      label: 'Too few to tell',
      detail: 'Checked on 1 frame only: too few to tell whether it beats the base model',
      needsConfirm: true,
      tooFew: true,
    });
    const four = verdictBadge(
      evaluation({
        propagation: summary({ frames: 4, delta: 0.2, wins: 4 }),
        verdict: {
          beats_base: true,
          recommended: true,
          primary_test: 'propagation',
          headline: 'x',
          min_delta: 0.01,
        },
      }),
    );
    expect(four.label).toBe('Too few to tell');
    expect(four.detail).toMatch(/^Checked on 4 frames only/);
    expect(verdictBadge(evaluation({ prompted: summary({ frames: 5 }) })).tooFew).toBe(false);
  });

  it('prefers the propagation summary over prompted for the detail line', () => {
    const b = verdictBadge(
      evaluation({
        prompted: summary({ finetuned_iou: 0.99 }),
        propagation: summary({
          base_iou: 0.5,
          finetuned_iou: 0.55,
          delta: 0.05,
          win_rate: 0.6,
          wins: 6,
        }),
        verdict: {
          beats_base: true,
          recommended: true,
          primary_test: 'propagation',
          headline: 'x',
          min_delta: 0.01,
        },
      }),
    );
    // detail must come from propagation (0.55), not the higher prompted 0.99.
    expect(b.detail).toContain('0.550');
    expect(b.detail).not.toContain('0.990');
  });
});

describe('verdictMessage', () => {
  const won = summary({ frames: 2, base_iou: 0.6, finetuned_iou: 0.8, delta: 0.2, wins: 2 });

  // The toast at the end of a training claimed "Fine-tuned model beats base
  // SAM2" from 2 frames, while the model's badge said "Too few to tell".
  it('claims nothing when the model was checked on too few frames', () => {
    const message = verdictMessage(
      evaluation({
        prompted: won,
        verdict: {
          beats_base: true,
          recommended: true,
          primary_test: 'prompted',
          headline: 'Fine-tuned model beats base SAM2 on prompted segmentation.',
          min_delta: 0.01,
        },
      }),
    );
    expect(message).toEqual({
      tone: 'warning',
      text: 'Model trained. Checked on 2 frames only: too few to tell whether it beats the base model.',
    });
  });

  it("gives the service's headline otherwise, a success only when it beats the base model", () => {
    const verdict = {
      beats_base: true,
      recommended: true,
      primary_test: 'prompted' as const,
      headline: 'Fine-tuned model beats base SAM2.',
      min_delta: 0.01,
    };
    const enough = summary({
      base_iou: 0.6,
      finetuned_iou: 0.8,
      delta: 0.2,
      win_rate: 0.9,
      wins: 9,
    });
    expect(verdictMessage(evaluation({ prompted: enough, verdict }))).toEqual({
      tone: 'success',
      text: 'Fine-tuned model beats base SAM2.',
    });
    expect(
      verdictMessage(
        evaluation({
          prompted: enough,
          verdict: { ...verdict, beats_base: false, headline: 'Too close to call.' },
        }),
      ),
    ).toEqual({ tone: 'warning', text: 'Too close to call.' });
    expect(verdictMessage(evaluation())).toBeNull();
    expect(verdictMessage(null)).toBeNull();
  });
});

describe('wasNotTested', () => {
  it('is true for a model trained here with no test, and false for an uploaded or tested one', () => {
    expect(wasNotTested({ evaluation: null })).toBe(true);
    expect(wasNotTested({})).toBe(true);
    expect(wasNotTested({ uploaded: true })).toBe(false);
    expect(wasNotTested({ evaluation: evaluation({ prompted: summary() }) })).toBe(false);
  });
});
