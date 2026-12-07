import { describe, it, expect } from 'vitest';
import { annotatorColor, authorOrder, FINAL_COLOR } from './annotatorColor';
import type { EditorAnnotation } from '@/stores/editor/types';

const ann = (createdById: string | null, isFinal = false) =>
  ({ createdById, isFinal }) as EditorAnnotation;

/** CIE76: the distance of two "#rrggbb" colours in CIELAB (D65). */
function cie76(p: string, q: string): number {
  const lab = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 / 116) * t + 4 / 29);
    const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
    const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
    const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
  };
  const [a, b] = [lab(p), lab(q)];
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
}

describe('annotatorColor', () => {
  it('gives each annotator their own colour, the same whatever order they come in', () => {
    const order = authorOrder([ann('b'), ann('a'), ann('b')]);
    expect(order).toEqual(['a', 'b']);
    expect(annotatorColor(ann('a'), order)).not.toBe(annotatorColor(ann('b'), order));
    expect(annotatorColor(ann('a'), authorOrder([ann('a'), ann('b')]))).toBe(
      annotatorColor(ann('a'), order),
    );
  });

  it('gives the final set its own colour, whoever created it', () => {
    expect(annotatorColor(ann('a', true), ['a'])).toBe(FINAL_COLOR);
    expect(authorOrder([ann('a', true)])).toEqual([]);
  });

  it('greys an annotation with no known author', () => {
    expect(annotatorColor(ann(null), ['a'])).toBe('#888888');
  });

  it("gives an unsaved annotation its editor's colour", () => {
    const order = authorOrder([ann(null), ann('b')], 'a');
    expect(order).toEqual(['a', 'b']);
    expect(annotatorColor(ann(null), order, 'a')).toBe(annotatorColor(ann('a'), order, 'a'));
  });

  // The palette has ten colours. Annotators after the tenth must not reuse them.
  it('gives each of many annotators a colour of their own, past the first ten', () => {
    const order = Array.from({ length: 200 }, (_, i) => `u${String(i).padStart(3, '0')}`);
    const colors = order.map((id) => annotatorColor(ann(id), order));
    expect(new Set(colors).size).toBe(200);
    for (const c of colors) {
      expect(c).toMatch(/^#[0-9a-f]{6}$/);
      expect(c).not.toBe(FINAL_COLOR);
      expect(c).not.toBe('#888888');
    }
    // The first ten get the palette's colours, in order.
    expect(colors[0]).toBe('#2563eb');
    expect(colors[9]).toBe('#65a30d');
  });

  // Colours fewer than 20 apart (CIE76) are hard to tell apart on the canvas.
  it('keeps every two colours clearly apart, up to 60 annotators', () => {
    const order = Array.from({ length: 60 }, (_, i) => `u${String(i).padStart(2, '0')}`);
    const colors = [
      ...order.map((id) => annotatorColor(ann(id), order)),
      FINAL_COLOR,
      annotatorColor(ann(null), order),
    ];
    let closest = Infinity;
    for (let i = 0; i < colors.length; i++)
      for (let j = i + 1; j < colors.length; j++)
        closest = Math.min(closest, cie76(colors[i]!, colors[j]!));
    expect(closest).toBeGreaterThanOrEqual(20);
  });
});
