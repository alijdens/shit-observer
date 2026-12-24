// Keeps a Client connected to its instance: a channel over the transport, served until it ends, then
// another, waiting longer after each failure.
import {
  initiate,
  InstanceOfflineError,
  NotPairedError,
  relayClosedOr,
  RelayLimitedError,
  VersionMismatchError,
  type Session,
  type Transport,
} from '../channel/session';
import type { ReviewCache } from '../cache/reviewCache';
import type { Client } from './client';

// connecting: opening a channel. online: one is served. offline: the instance is unreachable (the
// relay says it isn't connected, among others), or the channel ended, or the connection closed before
// the handshake's answer; another is tried soon. limited: the relay refused or closed the channel
// because this browser went over one of its limits; another is tried later. unpaired: the instance
// answered that it hasn't paired this browser (any more). outdated: the instance speaks another
// protocol version. The last two stop trying.
export type ConnectionStatus = 'connecting' | 'online' | 'offline' | 'limited' | 'unpaired' | 'outdated';

// The status a channel that failed or ended for err leaves the connection in, while it tries again.
function unreachable(err: unknown): 'offline' | 'limited' {
  return relayClosedOr(err) instanceof RelayLimitedError ? 'limited' : 'offline';
}

// Which failure left the connection offline, so the reader is sent where the problem is: this device has
// no network, as the browser says; the relay answered that the instance isn't connected to it; or
// anything else, the server not answering or the connection to it failing. Nothing is asked of another
// site to tell the first from the last, as that would tell it the reader uses shit.
export type OfflineCause = 'device-offline' | 'server-unreachable' | 'instance-offline';

// The cause of an offline status after err, or while an attempt hangs when there is none.
export function offlineCause(err?: unknown, online = typeof navigator === 'undefined' || navigator.onLine): OfflineCause {
  if (relayClosedOr(err) instanceof InstanceOfflineError) return 'instance-offline';
  return online ? 'server-unreachable' : 'device-offline';
}

export interface ConnectionOptions {
  // The browser's static key, and the instance key it pinned.
  key: CryptoKeyPair;
  instanceKey: Uint8Array;
  // The instance's cached reviews.
  cache: ReviewCache;
  // Called with every status, and the error behind it.
  onStatus?: (status: ConnectionStatus, err?: Error) => void;
  // Opens a transport to the instance.
  open: () => Promise<Transport>;
  // The step of the wait after a failure, doubled after each one in a row up to maxRetryMs. The wait
  // itself is a random half to all of its step (equal jitter), so pages that lost the same instance
  // don't try again in step.
  retryMs?: number;
  maxRetryMs?: number;
  // A number in [0, 1) for the jitter.
  random?: () => number;
}

export interface Connection {
  stop: () => void;
  // Tries again at once, ending the wait between attempts. Does nothing while an attempt is under way or
  // a channel is served.
  retry: () => void;
}

// Connects client until stop is called. It also tries again at once when the page becomes visible or the
// browser comes online, as a phone may have frozen the page's timers in the background, or the instance
// may be back.
export function keepConnected(client: Client, opts: ConnectionOptions): Connection {
  const retryMs = opts.retryMs ?? 1000;
  const maxRetryMs = opts.maxRetryMs ?? 30_000;
  const random = opts.random ?? Math.random;
  let stopped = false;
  let current: Session | undefined;
  let wake: () => void = () => {};
  const status = (s: ConnectionStatus, err?: Error) => {
    if (!stopped) opts.onStatus?.(s, err);
  };
  const sleep = (step: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, step / 2 + (random() * step) / 2);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      wake = done;
    });
  const onVisibility = () => {
    if (document.visibilityState === 'visible') wake();
  };
  const onOnline = () => wake();
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  if (typeof window !== 'undefined') window.addEventListener('online', onOnline);

  void (async () => {
    let delay = retryMs;
    while (!stopped) {
      status('connecting');
      let session: Session;
      try {
        session = await initiate(await opts.open(), opts.key, opts.instanceKey);
      } catch (err) {
        if (stopped) return;
        // Only the instance's own answer unpairs: a close of any kind, by the relay or the network,
        // says nothing of this browser's pairing.
        if (err instanceof NotPairedError) {
          // The instance removed this browser: what it showed this browser goes.
          await opts.cache.wipe().catch((e: unknown) => console.error('wiping the cache failed', e));
          status('unpaired', err);
          return;
        }
        if (err instanceof VersionMismatchError) {
          status('outdated', err);
          return;
        }
        status(unreachable(err), err instanceof Error ? err : new Error(String(err)));
        await sleep(delay);
        delay = Math.min(delay * 2, maxRetryMs);
        continue;
      }
      if (stopped) {
        session.close();
        return;
      }
      current = session;
      delay = retryMs;
      const served = client.serve(session);
      status('online');
      const why = await served;
      current = undefined;
      if (stopped) return;
      status(unreachable(why), why);
      await sleep(delay);
    }
  })();

  return {
    stop: () => {
      stopped = true;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      if (typeof window !== 'undefined') window.removeEventListener('online', onOnline);
      current?.close();
      wake();
    },
    retry: () => wake(),
  };
}
