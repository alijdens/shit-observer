// The times the version chip works from (VersionChip.tsx). Versions and comments are timed by the
// instance's clock, so they compare with each other; the device's clock only says how long ago.
import { useEffect, useState } from 'react';

import type { DocVersionInfo } from '../api/reviews';
import type { Thread } from '../api/threads';

// The device's time, taken again every everyMs.
export function useNow(everyMs: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

export function recorded(at: Date): string {
  return at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' });

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86400],
  ['month', 30 * 86400],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
];

// How long before now at was: "3 min. ago", or "just now" under a minute, which is also what a device
// whose clock is behind the instance's gets.
export function ago(at: Date, now: number): string {
  const s = (now - at.getTime()) / 1000;
  for (const [unit, size] of UNITS) if (s >= size) return relative.format(-Math.floor(s / size), unit);
  return 'just now';
}

// When the owner last commented, on any thread, resolved ones included. Comments the instance doesn't
// have yet aren't in the threads: they have no time of the instance's clock to compare with versions.
export function lastOwnerComment(threads: Thread[]): Date | undefined {
  let last: Date | undefined;
  for (const t of threads) for (const c of t.comments) if (c.author === 'owner' && (!last || c.createdAt > last)) last = c.createdAt;
  return last;
}

// The version current at a time: the newest recorded by then. versions are oldest first.
export function versionAt(versions: DocVersionInfo[], at: Date): DocVersionInfo | undefined {
  return versions.findLast((v) => v.recordedAt <= at);
}
