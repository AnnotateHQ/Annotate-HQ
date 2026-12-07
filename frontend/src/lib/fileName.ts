/** Part of a file name made from a dataset or sample name: letters and digits
 *  of any script are kept (a Chinese name stays readable), anything else
 *  becomes "_", and it is cut to 60 characters. */
export function fileNamePart(name: string): string {
  return (name || 'export').replace(/[^\p{L}\p{N}_.-]+/gu, '_').slice(0, 60);
}

/** Cuts a file name made of words joined by "_", "-" or "." to at most `max`
 *  characters, at the end of a word rather than in the middle of one. A first
 *  word longer than `max` is cut at `max`. */
export function cutAtWord(name: string, max = 60): string {
  if (name.length <= max) return name;
  const head = name.slice(0, max + 1);
  const end = Math.max(head.lastIndexOf('_'), head.lastIndexOf('-'), head.lastIndexOf('.'));
  return end > 0 ? name.slice(0, end).replace(/[_.-]+$/, '') : name.slice(0, max);
}
