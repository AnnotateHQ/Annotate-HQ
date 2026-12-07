/**
 * Names people type: organizations, workspaces, datasets, samples, labels,
 * models, and their own full name.
 *
 * A name has to show something. `trim()` only removes ordinary whitespace, so
 * a name made of zero-width spaces, bidi marks or a soft hyphen would pass a
 * trim-based "is it blank?" check and then render as nothing: an empty card, an
 * empty avatar, and a delete dialog asking to type a name nobody can see.
 */

// Whitespace of every kind, the format characters (zero-width space, joiner and
// non-joiner, word joiner, BOM, soft hyphen, LRM/RLM and the other bidi
// controls), and the blank "letters" some scripts provide (Hangul fillers,
// the braille blank).
const INVISIBLE = /[\s\p{Cf}\u115F\u1160\u2800\u3164\uFFA0]/gu;

/** True when the name would show nothing at all: empty, spaces only, or only
 *  invisible characters. Every form that takes a name treats this as empty. */
export function isBlankName(name: string | null | undefined): boolean {
  return name == null || name.replace(INVISIBLE, '') === '';
}
