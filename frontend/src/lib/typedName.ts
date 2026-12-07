import { isBlankName } from './names';

/**
 * The type-the-name gate on destructive deletions: the name of the workspace,
 * dataset, sample or organization, typed in capital letters.
 *
 * A name is compared the way people read, not byte-for-byte: unicode
 * normalized (an NFD "Café" pasted from a macOS filename renders identically
 * to the NFC one a keyboard types, and must match it), whitespace runs
 * collapsed (HTML collapses them where the name is shown, so the displayed
 * name is the only thing a user can faithfully retype), and invisible format
 * characters dropped: a zero-width space, a joiner or a bidi mark pasted into
 * a name renders as nothing, so the person cannot see it to type it. The same
 * is done to what was typed, so typing a joiner (a Persian keyboard has one)
 * or leaving it out both match.
 */
function forTyping(s: string): string {
  return (
    s
      .trim()
      .normalize('NFC')
      // Every format character (soft hyphen, zero-width space and joiners,
      // word joiner, BOM, LRM/RLM, bidi embeds and isolates) and the blank
      // fillers some scripts have.
      .replace(/[\p{Cf}\u115F\u1160\u2800\u3164\uFFA0]/gu, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * What to type for a name with nothing visible in it (zero-width spaces, for
 * example, in a name saved before such names were refused). Such a name cannot
 * be typed, and since a dataset cannot be renamed, it could never be deleted.
 * Failing open instead (an empty box matching an empty name) would turn the
 * most destructive buttons in the app into a single click, so a fixed word is
 * asked for instead.
 */
export const BLANK_NAME_PHRASE = 'DELETE';

/** True when `typed` is `name` in capital letters (or, for a name with
 *  nothing visible in it, BLANK_NAME_PHRASE). */
export function typedNameMatches(typed: string, name: string): boolean {
  const got = forTyping(typed);
  if (isBlankName(name)) return got === BLANK_NAME_PHRASE;
  const base = forTyping(name);
  // Normalized again after upper-casing: "ΐ" upper-cases to three code
  // points that a keyboard's "Ϊ́" composes into two. Both the plain and the
  // browser locale's capitals count (a Turkish keyboard capitalizes i as İ).
  const expected = new Set(
    [base.toUpperCase(), base.toLocaleUpperCase()].map((s) => s.normalize('NFC')),
  );
  // ß has no single capital in upper-casing (it gives SS); the capital ẞ
  // typed for it counts as SS.
  return expected.has(got) || expected.has(got.replace(/\u1E9E/g, 'SS'));
}

/** True when `typed` is the name, but not in capital letters: the box then
 *  says so, since its label is shown in capitals like every label and the
 *  instruction is easy to read as styling. */
export function typedInOtherCase(typed: string, name: string): boolean {
  if (isBlankName(name) || forTyping(typed) === '' || typedNameMatches(typed, name)) return false;
  return typedNameMatches(forTyping(typed).toUpperCase(), name);
}
