import { formatNumber } from './formatNumber';
import { isScanNow } from './frameNaming';

/**
 * How much one person may have on one sample, as the server checks it
 * (backend annotation_service.MAX_OWN_PER_SAMPLE): a ceiling against a
 * runaway script, not a limit on work. The editor sends only what changed
 * (lib/saveChanges), so a layer of any size up to it can be saved.
 */

/** A count formatted as the limit messages show it ("200,000"). */
const n = formatNumber;

/** Annotations one person may have on a sample, event tags and texts included. */
export const MAX_ANNOTATIONS_PER_PERSON = 200_000;

/** Characters one text may have, in Text mode or on a shape (backend
 *  schemas/annotation.py MAX_TEXT_LENGTH). Over it the server refuses the
 *  whole save. */
export const MAX_TEXT_LENGTH = 4000;

/** The value `addEventRange` returns when the tags would take the person past
 *  MAX_ANNOTATIONS_PER_PERSON on the sample. A range is one tag however long,
 *  so only a keyframe-sampled clip (one tag per frame) can reach the limit. */
export const RANGE_OVER_LIMIT = -2;

/** The message shown when addEventRange refuses an event range (it refuses
 *  only with RANGE_OVER_LIMIT). */
export function eventRangeRefusal(): string {
  const scan = isScanNow();
  return (
    `Not ${scan ? 'marked' : 'tagged'}: you would have more than the ` +
    `${n(MAX_ANNOTATIONS_PER_PERSON)} annotations one person may have on a sample, ` +
    `${scan ? 'slice marks' : 'event tags'} included.`
  );
}
