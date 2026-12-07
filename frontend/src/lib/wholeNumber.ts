/** The largest number the server stores in a group, instance or frame field
 *  (a 32-bit integer). */
export const MAX_WHOLE_NUMBER = 2_147_483_647;

/**
 * What was typed into a group, instance or frame field: null for an empty
 * field (no value), the number for a whole number from 0 to
 * MAX_WHOLE_NUMBER, and undefined for anything else, which is not stored. A
 * value such as a negative group would make the server refuse every save of
 * the sample, with a 422 that names no field and no shape.
 */
export function parseWholeNumber(text: string): number | null | undefined {
  const t = text.trim();
  if (t === '') return null;
  if (!/^\d+$/.test(t)) return undefined;
  const n = Number(t);
  return n <= MAX_WHOLE_NUMBER ? n : undefined;
}
