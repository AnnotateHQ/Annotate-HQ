import { useEffect } from 'react';

const APP = 'Annotate HQ';

/** Sets the browser tab's title for this page ("Datasets - Annotate HQ"), or
 *  just the app's name when no page name is given. */
export function useDocumentTitle(page: string | null | undefined): void {
  useEffect(() => {
    document.title = page ? `${page} - ${APP}` : APP;
  }, [page]);
}
