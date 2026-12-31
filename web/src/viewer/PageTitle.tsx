import { useEffect } from 'react';

import { docTitle } from './docTitle';

// The title of every page that shows no doc, as index.html has it.
const APP_TITLE = 'S.H.I.T.';

// Titles the page by the doc at path while mounted. markdown is its source, unset for a file that is none.
export function PageTitle({ path, markdown }: { path: string; markdown?: string }) {
  useEffect(() => {
    document.title = `${docTitle(path, markdown)} · ${APP_TITLE}`;
    return () => {
      document.title = APP_TITLE;
    };
  }, [path, markdown]);
  return null;
}
