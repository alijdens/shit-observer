import { useEffect, useState } from 'react';

import type { ShownThread } from './threadsModel';

// As long as the glow in tokens.css.
export const GLOW_MS = 1000;

// The Resolved count's glow: set for a while when a thread is resolved live, and bumped by another resolve
// meanwhile, which restarts it. Not for the threads the page opens with, nor for resolves replayed after a
// reconnect.
export function useResolvedGlow(threads: ShownThread[], live: boolean): number | undefined {
  const resolved = threads.flatMap((t) => (t.resolved ? [t.key] : []));
  const [known, setKnown] = useState(resolved);
  const [glow, setGlow] = useState(0);
  if (resolved.join() !== known.join()) {
    if (live && resolved.some((k) => !known.includes(k))) setGlow(glow + 1);
    setKnown(resolved);
  }
  useEffect(() => {
    if (!glow) return;
    const t = setTimeout(() => setGlow(0), GLOW_MS);
    return () => clearTimeout(t);
  }, [glow]);
  return glow || undefined;
}
