import { describe, it, expect } from 'vitest';
import { splitPolygonByLine, isPointInPolygon, type Point } from './geometry';

const square: Point[] = [
  [0, 0],
  [10, 0],
  [10, 10],
  [0, 10],
];

describe('isPointInPolygon', () => {
  it('detects points inside and outside a square', () => {
    expect(isPointInPolygon([5, 5], square)).toBe(true);
    expect(isPointInPolygon([15, 5], square)).toBe(false);
    expect(isPointInPolygon([-1, -1], square)).toBe(false);
  });
});

describe('splitPolygonByLine', () => {
  it('splits a square into two valid halves with a crossing line', () => {
    const result = splitPolygonByLine(square, [5, -1], [5, 11]);
    expect(result).not.toBeNull();
    const [left, right] = result!;
    expect(left.length).toBeGreaterThanOrEqual(3);
    expect(right.length).toBeGreaterThanOrEqual(3);
  });

  it('returns null when the line does not cross the polygon', () => {
    expect(splitPolygonByLine(square, [20, -1], [20, 11])).toBeNull();
  });

  // Two clicks on one spot give no line: the shape must not come back twice.
  it('returns null when the two points are the same', () => {
    expect(splitPolygonByLine(square, [5, 5], [5, 5])).toBeNull();
  });

  // A U: two arms (x 0 to 10 and 20 to 30) joined at the bottom, up to y 40.
  const u: Point[] = [
    [0, 0],
    [30, 0],
    [30, 40],
    [20, 40],
    [20, 10],
    [10, 10],
    [10, 40],
    [0, 40],
  ];

  it('cuts only the arm the drawn line is on', () => {
    const result = splitPolygonByLine(u, [-2, 30], [12, 30]);
    expect(result).not.toBeNull();
    const areas = result!.map(area).sort((a, b) => a - b);
    expect(areas).toEqual([100, 800]);
    // The piece cut off is the top of the left arm, and nothing of the right arm.
    const small = result!.find((p) => area(p) === 100)!;
    expect(small.every(([x, y]) => x <= 10 && y >= 30)).toBe(true);
  });

  it('cuts nothing when the middle of the drawn line is between the arms', () => {
    expect(splitPolygonByLine(u, [8, 30], [22, 30])).toBeNull();
  });

  it('keeps the whole area of any shape it cuts', () => {
    let seed = 7;
    const rnd = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    let cuts = 0;
    for (let k = 0; k < 400; k++) {
      // A star-shaped polygon, convex when every radius is the same. The angles
      // are spread round the circle, so no gap reaches half a turn and the
      // outline never crosses itself.
      const n = 3 + Math.floor(rnd() * 12);
      const convex = k % 4 === 0;
      const angles = Array.from({ length: n }, (_, i) => ((i + rnd() * 0.8) * 2 * Math.PI) / n);
      const poly: Point[] = angles.map((t) => {
        const r = convex ? 50 : 10 + rnd() * 40;
        return [100 + r * Math.cos(t), 100 + r * Math.sin(t)];
      });
      const whole = area(poly);
      if (whole < 1) continue;
      // A drawn line whose middle is inside the shape.
      let mid: Point = [0, 0];
      for (let tries = 0; tries < 50; tries++) {
        mid = [50 + rnd() * 100, 50 + rnd() * 100];
        if (isPointInPolygon(mid, poly)) break;
      }
      if (!isPointInPolygon(mid, poly)) continue;
      const t = rnd() * Math.PI;
      const half = 1 + rnd() * 80;
      const a: Point = [mid[0] - half * Math.cos(t), mid[1] - half * Math.sin(t)];
      const b: Point = [mid[0] + half * Math.cos(t), mid[1] + half * Math.sin(t)];
      const result = splitPolygonByLine(poly, a, b);
      if (!result) continue;
      cuts += 1;
      const [p1, p2] = result;
      expect(p1.length).toBeGreaterThanOrEqual(3);
      expect(p2.length).toBeGreaterThanOrEqual(3);
      expect(area(p1) + area(p2)).toBeCloseTo(whole, 6);
      for (const p of [...p1, ...p2]) {
        expect(Number.isFinite(p[0]) && Number.isFinite(p[1])).toBe(true);
      }
    }
    expect(cuts).toBeGreaterThan(300);
  });
});

/** The area of a polygon (shoelace formula). */
function area(poly: Point[]): number {
  let twice = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i]!;
    const [x2, y2] = poly[(i + 1) % poly.length]!;
    twice += x1 * y2 - x2 * y1;
  }
  return Math.abs(twice) / 2;
}
