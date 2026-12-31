import { useEffect, useState } from 'react';

const sameKeys = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((k) => b.has(k));

// A set of threads that the column and the markers show, such as the threads beside the doc or the cards
// collapsed into circles (threadsModel.ts, besideDoc and collapsing), chosen again only when the reason
// changes (a thread opened or closed, a comment added, the passages moved) and while the cards' heights
// settle after it, so the doc's margin doesn't change while the owner reads or types. choose: the set as the
// threads are.
export function useHeldSet(choose: () => Set<string>, reason: string): ReadonlySet<string> {
  const [held, setHeld] = useState(() => ({ reason, set: choose(), settling: true }));
  const now = held.reason !== reason || held.settling ? choose() : held.set;
  if (held.reason !== reason) setHeld({ reason, set: now, settling: true });
  else if (held.settling && !sameKeys(held.set, now)) setHeld({ ...held, set: now });
  useEffect(() => {
    if (!held.settling) return;
    // Two frames: the cards' new heights are measured after the first one's callbacks.
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setHeld((h) => (h.reason === held.reason ? { ...h, settling: false } : h)));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [held.settling, held.reason]);
  return now;
}
