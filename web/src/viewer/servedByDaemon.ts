import { useEffect, useState } from 'react';

import { instanceHere } from '../instanceHere';

// Kept per origin, as localStorage is, so a page reloaded once its daemon is down still knows.
const KEY = 'shit.served-by-daemon';

function remembered(): boolean {
  try {
    return localStorage.getItem(KEY) !== null;
  } catch {
    return false;
  }
}

/** Whether the page's own origin is a daemon, on loopback, rather than a relay: its /instance has
 * answered with an id, on this load or an earlier one. A refused connection looks the same through
 * both, so the page asks while the server still answers, and only its own origin. */
export function useServedByDaemon(ask = instanceHere): boolean {
  const [daemon, setDaemon] = useState(remembered);
  useEffect(() => {
    let cancelled = false;
    void ask().then((here) => {
      if (cancelled || here === undefined) return;
      try {
        localStorage.setItem(KEY, '');
      } catch {
        // Without storage, only this load knows.
      }
      setDaemon(true);
    });
    return () => {
      cancelled = true;
    };
  }, [ask]);
  return daemon;
}
