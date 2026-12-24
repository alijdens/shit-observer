// Going to where a passage gone from the doc was, which is marked with the broken link for a moment.
import { useEffect, useState } from 'react';

import type { ShownThread } from './threadsModel';

// The point the doc last went to, by the id the frame reports it under. n tells one time from the next.
export interface Lost {
  id: string;
  n: number;
}

// How long the mark shows, in ms, moving or not: lost-mark's time in styles.css.
const SHOWS_MS = 1200;

// The point to mark now, and how to mark another, or the same again.
export function useLost(): [Lost | undefined, (id: string) => void] {
  const [lost, setLost] = useState<Lost & { over?: boolean }>();
  useEffect(() => {
    if (!lost || lost.over) return;
    const timer = setTimeout(() => setLost({ ...lost, over: true }), SHOWS_MS);
    return () => clearTimeout(timer);
  }, [lost]);
  const [mark] = useState(() => (id: string) => setLost((l) => ({ id, n: (l?.n ?? 0) + 1 })));
  return [lost?.over ? undefined : lost, mark];
}

// A detached thread's passage, for the button that goes to where it was. pulse: the time the doc went there,
// while that is marked.
export interface LostPassage {
  pulse?: number;
}

export const lostPassage = (t: ShownThread, lost: Lost | undefined): LostPassage | undefined =>
  t.where.kind === 'detached' ? { pulse: lost?.id === t.key ? lost.n : undefined } : undefined;

export const goToLabel = (lost?: LostPassage) => (lost ? 'Go to where it was' : 'Go to passage');
