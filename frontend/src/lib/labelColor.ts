/**
 * Label colours with an opacity. A colour is made translucent by appending two
 * hex digits to it. That works for "#00ff00" but not for the short form "#0f0",
 * which the API also accepts: "#0f0" + "80" gives "#0f080", a 5-digit value a
 * canvas ignores, so the shape would have no fill. Colours are therefore
 * expanded to "#rrggbb" first.
 */

const SHORT_HEX = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])?$/i;
const LONG_HEX = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i;

/** Returns `color` as "#rrggbb" when it is a hex colour of 3, 4, 6 or 8
 *  digits, else unchanged. Alpha digits in the colour are dropped so that the
 *  caller's opacity applies. */
export function normalizeHex(color: string): string {
  const c = color.trim();
  const short = SHORT_HEX.exec(c);
  if (short) {
    const [, r, g, b] = short;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  if (LONG_HEX.test(c)) return c.slice(0, 7).toLowerCase();
  return color;
}

/** Returns `color` with the opacity `alphaHex` (two hex digits, "00" to
 *  "ff"). A colour that is not hex (a name, rgb()) is returned unchanged, so it
 *  is drawn opaque instead of being made invalid. */
export function withAlpha(color: string, alphaHex: string): string {
  const hex = normalizeHex(color);
  return LONG_HEX.test(hex) ? hex + alphaHex : color;
}
