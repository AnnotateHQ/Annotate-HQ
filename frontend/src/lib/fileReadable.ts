/**
 * Whether the browser can still read a file the person picked, checked by
 * reading its first kilobyte. A file moved or deleted after it was picked (or
 * with a path too long for the system) fails only when its bytes are read, and
 * without this check its upload would fail as "The server could not be
 * reached".
 */
export function fileReadable(file: Blob): Promise<boolean> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(true);
    reader.onerror = () => resolve(false);
    reader.onabort = () => resolve(false);
    try {
      reader.readAsArrayBuffer(file.slice(0, 1024));
    } catch {
      resolve(false);
    }
  });
}

export const FILE_UNREADABLE =
  'This file could not be read: it may have been moved or deleted. Pick it again.';
