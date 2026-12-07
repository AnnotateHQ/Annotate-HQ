import { useEffect, useState } from 'react';
import { fetchThumbnailBlob } from '@/api/media';
import { httpStatus } from '@/lib/apiErrors';

/** How long to wait before requesting a missing thumbnail a second time. */
const RETRY_AFTER_MS = 20_000;

function isNotFound(err: unknown): boolean {
  return httpStatus(err) === 404;
}

/**
 * Fetch a dataset thumbnail via an authenticated request and return
 * an object URL suitable for <img src>.
 *
 * The server returns 404 for a thumbnail that does not exist yet and has the
 * video worker make it, so after a 404 the thumbnail is requested once more a
 * little later. The card shows its placeholder in the meantime.
 */
export function useThumbnail(datasetId: string | undefined, enabled = true) {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    if (!datasetId || !enabled) return;
    let revoked = false;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const load = (again: boolean) => {
      fetchThumbnailBlob(datasetId)
        .then((url) => {
          if (!revoked) setSrc(url);
          else URL.revokeObjectURL(url);
        })
        .catch((err: unknown) => {
          if (revoked) return;
          setSrc(null);
          if (again && isNotFound(err)) retry = setTimeout(() => load(false), RETRY_AFTER_MS);
        });
    };
    load(true);

    return () => {
      revoked = true;
      if (retry) clearTimeout(retry);
      setSrc((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
    };
  }, [datasetId, enabled]);

  return src;
}
