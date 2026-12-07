import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { TrainingPerson, TrainingSource } from '../api/ai';
import { useOpenedAt, useSelectedSamples, useTrainingPerson } from './useTrainingForm';

const ann = { id: 'a', name: 'Ann', shapes: 3 };
const bob = { id: 'b', name: 'Bob', shapes: 9 };

describe('useTrainingPerson', () => {
  it('starts with the person who drew the most, once the source is one person', () => {
    const { result, rerender } = renderHook(
      ({ source, people }: { source: TrainingSource; people: TrainingPerson[] | null }) =>
        useTrainingPerson(source, people),
      { initialProps: { source: 'auto', people: [ann, bob] } },
    );
    expect(result.current[0]).toBe('');
    rerender({ source: 'person', people: [ann, bob] });
    expect(result.current[0]).toBe('b');
  });

  it('keeps a chosen person who is still listed, and replaces one who is not', () => {
    const { result, rerender } = renderHook(
      ({ people }: { people: TrainingPerson[] | null }) => useTrainingPerson('person', people),
      { initialProps: { people: [ann, bob] } },
    );
    act(() => result.current[1]('a'));
    expect(result.current[0]).toBe('a');
    rerender({ people: [bob] });
    expect(result.current[0]).toBe('b');
    rerender({ people: [] });
    expect(result.current[0]).toBe('');
  });

  it('waits while the list is not known', () => {
    const { result } = renderHook(() => useTrainingPerson('person', null));
    expect(result.current[0]).toBe('');
  });
});

describe('useSelectedSamples', () => {
  type Row = { sampleId: string; n: number };
  const withExamples = (s: Row) => s.n > 0;
  const a = { sampleId: 'a', n: 2 };
  const b = { sampleId: 'b', n: 0 };
  const c = { sampleId: 'c', n: 5 };
  const render = (samples: Row[]) =>
    renderHook(({ samples }: { samples: Row[] }) => useSelectedSamples(samples, withExamples), {
      initialProps: { samples },
    });
  const ticked = (set: Set<string>) => [...set].sort();

  it('ticks every sample with something to train on', () => {
    const { result } = render([a, b, c]);
    expect(ticked(result.current[0])).toEqual(['a', 'c']);
  });

  it('keeps the ticks when the same samples are fetched again', () => {
    const { result, rerender } = render([a, b, c]);
    act(() => result.current[1](new Set(['a'])));
    rerender({ samples: [{ ...a }, { ...b }, { ...c, n: 7 }] });
    expect(ticked(result.current[0])).toEqual(['a']);
  });

  it('keeps an unticked sample unticked while a list loads and through another list', () => {
    const { result, rerender } = render([a, c]);
    act(() => result.current[1](new Set(['a'])));
    rerender({ samples: [] });
    expect(ticked(result.current[0])).toEqual([]);
    rerender({ samples: [a, { ...b, n: 1 }] });
    expect(ticked(result.current[0])).toEqual(['a', 'b']);
    rerender({ samples: [{ ...a }, { ...c }] });
    expect(ticked(result.current[0])).toEqual(['a']);
  });

  it('ticks a sample new to the list', () => {
    const { result, rerender } = render([a]);
    act(() => result.current[1](new Set()));
    rerender({ samples: [a, c] });
    expect(ticked(result.current[0])).toEqual(['c']);
  });

  it('changes only the samples in the list, also through an update function', () => {
    const { result, rerender } = render([a, c]);
    act(() => result.current[1](new Set(['a'])));
    rerender({ samples: [a] });
    act(() => result.current[1]((prev) => new Set([...prev].filter((id) => id !== 'a'))));
    expect(ticked(result.current[0])).toEqual([]);
    rerender({ samples: [a, c] });
    expect(ticked(result.current[0])).toEqual([]);
    act(() => result.current[1]((prev) => new Set([...prev, 'c'])));
    expect(ticked(result.current[0])).toEqual(['c']);
  });
});

describe('useOpenedAt', () => {
  it('takes the time again each time the dialog opens', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T10:00:00'));
      const { result, rerender } = renderHook(({ open }) => useOpenedAt(open), {
        initialProps: { open: false },
      });
      vi.setSystemTime(new Date('2026-01-01T11:30:00'));
      rerender({ open: true });
      expect(result.current.getHours()).toBe(11);
      vi.setSystemTime(new Date('2026-01-01T12:00:00'));
      rerender({ open: true });
      expect(result.current.getMinutes()).toBe(30);
    } finally {
      vi.useRealTimers();
    }
  });
});
