import type { EditorAnnotation } from '@/stores/editor/types';

/** One colour per annotator, distinct from each other and from FINAL_COLOR. */
const ANNOTATOR_PALETTE = [
  '#2563eb',
  '#ea580c',
  '#16a34a',
  '#db2777',
  '#0891b2',
  '#ca8a04',
  '#dc2626',
  '#0d9488',
  '#4f46e5',
  '#65a30d',
];

/** The final set's colour, whoever created the annotations in it. */
export const FINAL_COLOR = '#9333ea';

/** An annotation whose author is not known. */
const UNKNOWN_COLOR = '#888888';

type Lab = [number, number, number];

/** CIELAB (D65) of an sRGB colour, channels 0 to 255. */
function toLab(rgb: readonly number[]): Lab {
  const [r, g, b] = rgb.map((c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
  const y = f(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

const hexChannels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const apart = (a: Lab, b: Lab) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** The colours handed out after the palette runs out, in order, computed as
 *  they are needed. */
const past: string[] = [];
/** The colours to choose from, each with its distance to the nearest colour
 *  handed out so far. */
let candidates: { hex: string; lab: Lab; nearest: number }[] | null = null;

/** The colour of the `n`th annotator after the palette's ten.
 *
 *  Among the colours light and saturated enough to show on a video, it picks
 *  the one farthest (by CIELAB distance) from every colour handed out before
 *  it, including the palette, the final set's colour and the grey of an
 *  unknown author. This is how Glasbey's categorical palettes are built.
 *  Simpler schemes, such as spreading hues round the colour wheel by the golden
 *  ratio, put some colours only a few units apart, so two annotators could
 *  appear in the same green. With this method, up to 60 annotators, every two
 *  colours stay at least 20 apart. */
function colorPast(n: number): string {
  if (!candidates) {
    const given = [...ANNOTATOR_PALETTE, FINAL_COLOR, UNKNOWN_COLOR].map((h) =>
      toLab(hexChannels(h)),
    );
    candidates = [];
    for (let r = 0; r < 256; r += 15)
      for (let g = 0; g < 256; g += 15)
        for (let b = 0; b < 256; b += 15) {
          const lab = toLab([r, g, b]);
          if (lab[0] < 40 || lab[0] > 80 || Math.hypot(lab[1], lab[2]) < 25) continue;
          const hex = `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
          candidates.push({ hex, lab, nearest: Math.min(...given.map((c) => apart(c, lab))) });
        }
  }
  while (past.length <= n) {
    let best = candidates[0]!;
    for (const c of candidates) if (c.nearest > best.nearest) best = c;
    past.push(best.hex);
    for (const c of candidates) c.nearest = Math.min(c.nearest, apart(c.lab, best.lab));
  }
  return past[n]!;
}

/** The authors on a sample in a fixed order (by id), so each keeps the same
 *  colour on the canvas and in the layer list. An annotation that is not saved
 *  yet has no author and counts as `self`'s (the person editing). */
export function authorOrder(annotations: readonly EditorAnnotation[], self?: string): string[] {
  const ids = new Set<string>();
  for (const a of annotations) {
    const by = a.createdById ?? self;
    if (by && !a.isFinal) ids.add(by);
  }
  return [...ids].sort();
}

/** The colour of an annotation when colouring by annotator. */
export function annotatorColor(
  ann: Pick<EditorAnnotation, 'createdById' | 'isFinal'>,
  order: readonly string[],
  self?: string,
): string {
  if (ann.isFinal) return FINAL_COLOR;
  const by = ann.createdById ?? self;
  const idx = by ? order.indexOf(by) : -1;
  if (idx < 0) return UNKNOWN_COLOR;
  return ANNOTATOR_PALETTE[idx] ?? colorPast(idx - ANNOTATOR_PALETTE.length);
}
