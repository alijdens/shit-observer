import { useCallback, useSyncExternalStore } from 'react';

import type { ConnectionStatus } from '../api/connection';
import { InstanceOfflineError, relayClosedOr } from '../channel/session';

// When the relay first answered that an instance is offline, with no connection since, by instance id:
// kept across reloads and shared by tabs. Through the relay nobody can tell this browser its instance was
// reset, so a day of it is the hint that it may have been, and nothing more: the relay can make an
// instance look offline.

const PREFIX = 'shit.offline-since.';

export const HINT_AFTER_MS = 24 * 60 * 60_000;

// setTimeout's longest wait; a later due time is waited for in steps.
const MAX_WAIT_MS = 2 ** 31 - 1;

const listeners = new Set<() => void>();

function changed() {
  for (const l of listeners) l();
}

/** Records what a connection's status says of instance: the relay's own "offline" starts the time, unless
 * one is already running; a connection, or the instance answering it hasn't paired this browser, forgets
 * it. Anything else, a relay that can't be reached or no network among them, changes nothing. */
export function recordStatus(instance: string, status: ConnectionStatus, err?: Error) {
  const key = PREFIX + instance;
  try {
    if (status === 'offline' && relayClosedOr(err) instanceof InstanceOfflineError) {
      if (localStorage.getItem(key) !== null) return;
      localStorage.setItem(key, String(Date.now()));
    } else if (status === 'online' || status === 'unpaired') {
      if (localStorage.getItem(key) === null) return;
      localStorage.removeItem(key);
    } else {
      return;
    }
  } catch {
    // Without storage the hint never shows, which costs nothing else.
    return;
  }
  changed();
}

/** When the relay first answered that instance is offline, with no connection since. */
export function offlineSince(instance: string): number | undefined {
  let stored;
  try {
    stored = localStorage.getItem(PREFIX + instance);
  } catch {
    return undefined;
  }
  const at = Number(stored ?? NaN);
  return Number.isFinite(at) ? at : undefined;
}

function hintDue(instance: string): boolean {
  const since = offlineSince(instance);
  return since !== undefined && Date.now() - since >= HINT_AFTER_MS;
}

/** Whether the offline notice of a page on instance adds that shit may have been reset there: the relay
 * has answered "offline" for a day with no connection since. It follows other tabs, and a page left open
 * shows it once the day has passed. */
export function useOfflineForADay(instance: string): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(timer);
        const since = offlineSince(instance);
        if (since === undefined) return;
        const left = since + HINT_AFTER_MS - Date.now();
        if (left > 0) timer = setTimeout(update, Math.min(left, MAX_WAIT_MS));
      };
      const update = () => {
        arm();
        notify();
      };
      const onStorage = (e: StorageEvent) => {
        if (e.key === null || e.key === PREFIX + instance) update();
      };
      arm();
      listeners.add(update);
      window.addEventListener('storage', onStorage);
      return () => {
        clearTimeout(timer);
        listeners.delete(update);
        window.removeEventListener('storage', onStorage);
      };
    },
    [instance],
  );
  return useSyncExternalStore(subscribe, () => hintDue(instance));
}
