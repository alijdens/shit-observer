import { useEffect, useState } from 'react';

import { offlineCause, type ConnectionStatus } from '../api/connection';
import type { ConnectionNotice, Unreachable } from '../ConnectionBanner';

// How long the page says it's connecting before it says the instance can't be reached, so a daemon
// restarting or a moment without signal raises no alarm.
export const OFFLINE_AFTER_MS = 5000;

// How long the first attempt goes unannounced, so opening a review over a fast connection doesn't flash
// "connecting".
export const CONNECTING_AFTER_MS = 1000;

// What the review page says of its connection, from its status and why the instance has been unreachable
// since the last connection: "connecting" from a failed attempt, or once the first attempt has taken
// CONNECTING_AFTER_MS; the reason only once the instance is still unreachable offlineAfterMs after the
// page started trying. A first attempt that hangs (no signal, a stalled socket) counts as offline then, as
// the browser may take minutes to fail it, for whichever cause the browser's network says. From a Try
// again press until its attempt settles (retrying), "connecting" again, so the press shows.
export function useConnectionNotice(
  status: ConnectionStatus,
  unreachable: Unreachable | undefined,
  retrying = false,
  offlineAfterMs = OFFLINE_AFTER_MS,
): ConnectionNotice | undefined {
  const down = status === 'connecting' || unreachable !== undefined;
  const [slow, setSlow] = useState(false);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!down) return;
    const timers = [setTimeout(() => setSlow(true), CONNECTING_AFTER_MS), setTimeout(() => setLate(true), offlineAfterMs)];
    return () => {
      timers.forEach(clearTimeout);
      setSlow(false);
      setLate(false);
    };
  }, [down, offlineAfterMs]);
  if (!down) return undefined;
  if (retrying) return 'connecting';
  if (late) return unreachable ?? offlineCause();
  return unreachable || slow ? 'connecting' : undefined;
}
