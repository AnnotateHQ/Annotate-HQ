import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import {
  formatDurationShort,
  formatDurationDetailed,
  formatClock,
  formatElapsed,
  formatRemaining,
  localDateStamp,
} from './time';

describe('formatDurationShort', () => {
  it('renders a placeholder for zero/absent', () => {
    expect(formatDurationShort(0)).toBe('–');
    expect(formatDurationShort(NaN)).toBe('–');
  });
  // Not rounded down to whole minutes: 119 s is "1m 59s" and 45 s is "45s".
  it('seconds under a minute, then minutes and seconds under an hour', () => {
    expect(formatDurationShort(45)).toBe('45s');
    expect(formatDurationShort(59)).toBe('59s');
    expect(formatDurationShort(119)).toBe('1m 59s');
    expect(formatDurationShort(120)).toBe('2m');
    expect(formatDurationShort(231)).toBe('3m 51s');
  });
  it('never reads 60s: the seconds are rounded before they are split', () => {
    expect(formatDurationShort(119.6)).toBe('2m');
    expect(formatDurationShort(59.7)).toBe('1m');
  });
  it('hours with and without minutes', () => {
    expect(formatDurationShort(3600)).toBe('1h');
    expect(formatDurationShort(8040)).toBe('2h 14m');
  });
});

describe('formatDurationDetailed', () => {
  it('renders a placeholder for zero', () => {
    expect(formatDurationDetailed(0)).toBe('–');
  });
  it('seconds, minutes, hours tiers', () => {
    expect(formatDurationDetailed(45)).toBe('45s');
    expect(formatDurationDetailed(125)).toBe('2m 5s');
    expect(formatDurationDetailed(8045)).toBe('2h 14m 5s');
    expect(formatDurationDetailed(3605)).toBe('1h 5s');
  });
  it('never reads 60s', () => {
    expect(formatDurationDetailed(119.6)).toBe('2m 0s');
  });
});

describe('formatClock', () => {
  it('zero-pads seconds and never rolls minutes into hours', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(187)).toBe('3:07');
    expect(formatClock(3671)).toBe('61:11');
  });
  it('floors fractional seconds (frames / fps input)', () => {
    expect(formatClock(187.9)).toBe('3:07');
  });
});

describe('formatElapsed', () => {
  it('zero-pads seconds in the m/s counter', () => {
    expect(formatElapsed(0)).toBe('0m 00s');
    expect(formatElapsed(187)).toBe('3m 07s');
  });
});

describe('formatRemaining', () => {
  it('refuses false precision under a minute', () => {
    expect(formatRemaining(0)).toBe('less than a minute');
    expect(formatRemaining(59)).toBe('less than a minute');
  });
  it('rounds to whole minutes, singular at one', () => {
    expect(formatRemaining(60)).toBe('about 1 minute');
    expect(formatRemaining(100)).toBe('about 2 minutes');
    expect(formatRemaining(3540)).toBe('about 59 minutes');
  });
  it('rolls over into hours', () => {
    expect(formatRemaining(3600)).toBe('about 1 hour');
    expect(formatRemaining(4800)).toBe('about 1h 20m');
    expect(formatRemaining(7200)).toBe('about 2 hours');
  });
});

describe('localDateStamp', () => {
  const zone = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = 'America/Los_Angeles';
  });
  afterAll(() => {
    process.env.TZ = zone;
  });

  // At 19:59 on Nov 25 in Los Angeles the UTC date is already Nov 26.
  it("gives the day in the browser's time zone, not UTC", () => {
    expect(localDateStamp(new Date('2026-11-26T03:59:00Z'))).toBe('2026-11-25');
    expect(localDateStamp(new Date('2026-01-05T12:00:00Z'))).toBe('2026-01-05');
  });
});
