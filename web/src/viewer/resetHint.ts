import { useEffect, useState } from 'react';

import type { OfflineHint } from '../ConnectionBanner';
import { instanceHere } from '../instanceHere';

// The hint the offline notice of a page pinned to instance adds: while offline, the page asks its own
// origin which instance it is, when the notice shows and again after each failed attempt (failures
// counts them), and an answer naming another instance says shit was reset on this machine. Any other
// answer adds nothing. The hint changes nothing else: the browser keeps its pairing and its cache, and
// keeps trying.
export function useResetHint(instance: string, offline: boolean, failures: number, ask = instanceHere): OfflineHint | undefined {
  const [reset, setReset] = useState(false);
  useEffect(() => {
    if (!offline) return;
    return () => setReset(false);
  }, [offline]);
  useEffect(() => {
    if (!offline) return;
    let cancelled = false;
    void ask().then((here) => {
      if (!cancelled) setReset(here !== undefined && here !== instance);
    });
    return () => {
      cancelled = true;
    };
  }, [instance, offline, failures, ask]);
  return reset ? 'reset' : undefined;
}
