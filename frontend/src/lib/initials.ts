/** The two letters in a person's round badge: the first letters of a name's first
 *  two words ("Alice Annotator" gives "AA"), else its first two letters ("tester"
 *  gives "TE"). An email address gives the letters of the part before the @. */
export function initials(name: string): string {
  const shown = name.includes('@') ? name.slice(0, name.indexOf('@')) : name;
  const words = shown.match(/[\p{L}\p{N}]+/gu) ?? [];
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? '?').slice(0, 2);
  return letters.toUpperCase();
}
