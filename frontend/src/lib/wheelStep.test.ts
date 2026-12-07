import { describe, it, expect } from 'vitest';
import { wheelStep } from './wheelStep';

describe('wheelStep', () => {
  it('takes a notch as one step either way', () => {
    const rest = { current: 0 };
    expect(wheelStep(rest, 100)).toBe(1);
    expect(wheelStep(rest, -40)).toBe(-1);
    expect(rest.current).toBe(0);
  });

  it('adds up small moves until they make a notch', () => {
    const rest = { current: 0 };
    expect(wheelStep(rest, 15)).toBe(0);
    expect(wheelStep(rest, 15)).toBe(0);
    expect(wheelStep(rest, 15)).toBe(1);
    expect(rest.current).toBe(0);
    expect(wheelStep(rest, -39)).toBe(0);
    expect(wheelStep(rest, -2)).toBe(-1);
  });

  it('makes no step for no move', () => {
    const rest = { current: 10 };
    expect(wheelStep(rest, 0)).toBe(0);
    expect(rest.current).toBe(10);
  });
});
