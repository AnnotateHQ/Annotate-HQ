/** How long a saved file's object URL is kept before it is revoked. Some
 *  browsers cancel the download when the URL is revoked at once. */
const REVOKE_AFTER_MS = 60_000;

/** Saves a blob to the person's computer as `name`. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
}
