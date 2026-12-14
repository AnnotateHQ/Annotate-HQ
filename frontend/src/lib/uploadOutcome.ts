import { errorCode, httpStatus } from '@/lib/apiErrors';
import { ErrorCode } from '@/lib/errorCodes';

/** True when the server refused the upload because the dataset is already processing a
 *  video: either an earlier copy of this same upload or someone else's (see startUpload in
 *  VideoUploadPanel). */
export function sentAlready(err: unknown): boolean {
  return httpStatus(err) === 409 && errorCode(err) === ErrorCode.ALREADY_PROCESSING;
}

/** Returns a file's name as the server stores it (media_validation.sanitize_filename): the
 *  last part of the path, with characters other than letters, digits, dots, hyphens,
 *  underscores and spaces replaced by "_", cut to at most 150 bytes with the extension
 *  kept. */
export function storedName(name: string): string {
  const safe = name.slice(name.lastIndexOf('/') + 1).replace(/[^\p{L}\p{N}_.\- ]/gu, '_');
  const bytes = (t: string) => new TextEncoder().encode(t).length;
  // Dots at the start of the name do not begin an extension.
  const dot = safe.lastIndexOf('.');
  const hasExt = dot > safe.length - safe.replace(/^\.+/, '').length;
  let stem = hasExt ? safe.slice(0, dot) : safe;
  let ext = hasExt ? safe.slice(dot) : '';
  if (bytes(ext) > 16) [stem, ext] = [safe, ''];
  const room = 150 - bytes(ext);
  let cut = '';
  for (const ch of stem) {
    if (bytes(cut + ch) > room) break;
    cut += ch;
  }
  return cut || ext ? (cut || 'upload') + ext : 'upload';
}
