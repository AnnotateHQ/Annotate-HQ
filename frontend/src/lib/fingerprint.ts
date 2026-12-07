/**
 * A short text that changes when any of `items` changes or they change order (32-bit FNV-1a
 * over them, in base 36). It stands for a long list in a query key, which is hashed at each
 * render. Two different lists sharing one is possible but very unlikely.
 */
export function fingerprint(items: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const item of items) {
    for (let i = 0; i < item.length; i++) {
      hash ^= item.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    // A separator, so ['ab', 'c'] and ['a', 'bc'] differ.
    hash ^= 0x2c;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}
