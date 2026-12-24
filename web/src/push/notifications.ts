// The "Notify me" switch's state, for the browser as a whole: while it's on, the browser holds a push
// subscription to the relay's sender key, and registers it with every instance it connects to.
import { useCallback, useEffect, useState } from 'react';

import { NotConnectedError, type Client } from '../api/client';
import { registerPush, unregisterPush } from '../api/push';
import { equal, source } from '../channel/bytes';
import { lineWorker } from '../lineWorker';

// What the page uses of the browser, which tests replace.
export interface PushBrowser {
  // The service worker's push manager; undefined without Web Push.
  pushManager(): Promise<PushManager | undefined>;
  // Set on iOS outside the app added to the Home Screen, the only place iOS delivers Web Push to.
  iosOutsideApp(): boolean;
  permission(): NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  // The relay's sender public key, or undefined when the server sends no notifications.
  senderKey(): Promise<Uint8Array | undefined>;
  // The owner's choice, kept across reloads; onWanted calls back when another tab changes it.
  wanted(): boolean;
  setWanted(on: boolean): void;
  onWanted(listener: () => void): () => void;
}

const WANTED = 'shit.notify';

function fromBase64url(s: string): Uint8Array {
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

export const browserPush: PushBrowser = {
  async pushManager() {
    if (!('serviceWorker' in navigator) || typeof PushManager === 'undefined' || typeof Notification === 'undefined') return undefined;
    return (await lineWorker()).pushManager;
  },
  // Only iOS has navigator.standalone.
  iosOutsideApp: () => (navigator as { standalone?: boolean }).standalone === false,
  permission: () => Notification.permission,
  requestPermission: () => Notification.requestPermission(),
  async senderKey() {
    const res = await fetch('/push/key', { cache: 'no-store' });
    if (!res.ok) throw new Error(`the server answered ${res.status} for its sender key`);
    const { key } = (await res.json()) as { key?: string | null };
    return key ? fromBase64url(key) : undefined;
  },
  wanted: () => localStorage.getItem(WANTED) === 'on',
  setWanted: (on) => (on ? localStorage.setItem(WANTED, 'on') : localStorage.removeItem(WANTED)),
  onWanted(listener) {
    const onStorage = (e: StorageEvent) => e.key === WANTED && listener();
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  },
};

// checking: finding out whether notifications can work. busy: turning them on or off. unavailable: they
// can't work here, and why.
export type NotifyState =
  | { kind: 'checking' }
  | { kind: 'unavailable'; why: string }
  | { kind: 'off'; failed?: string }
  | { kind: 'on' }
  | { kind: 'busy'; on: boolean };

export const NO_WEB_PUSH = "This browser can't show notifications.";
export const IOS_OUTSIDE_APP = 'On iPhone and iPad, notifications need the app: Share, then Add to Home Screen, and open it from there.';
export const DENIED = "Notifications are blocked for this site in the browser's settings.";
export const NO_SENDER = "This server doesn't send notifications.";

interface Ready {
  manager: PushManager;
  key: Uint8Array;
}

// What subscribing needs, or why notifications can't work here.
async function ready(browser: PushBrowser): Promise<Ready | string> {
  const manager = await browser.pushManager();
  if (!manager) return browser.iosOutsideApp() ? IOS_OUTSIDE_APP : NO_WEB_PUSH;
  if (browser.permission() === 'denied') return DENIED;
  const key = await browser.senderKey();
  if (!key) return NO_SENDER;
  return { manager, key };
}

// The browser's subscription to key, made anew when there is none or it's to another key, such as after
// the relay's key changed.
async function subscription({ manager, key }: Ready): Promise<PushSubscription> {
  const current = await manager.getSubscription();
  const currentKey = current?.options.applicationServerKey;
  if (current && currentKey && equal(new Uint8Array(currentKey), key)) return current;
  await current?.unsubscribe();
  return manager.subscribe({ userVisibleOnly: true, applicationServerKey: source(key) });
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// The switch's state, and turning it on or off. While on, the browser's current subscription is
// registered with client's instance on each connection, which covers one the browser changed.
export function useNotifyMe(client: Client | undefined, connected: boolean, browser: PushBrowser = browserPush) {
  const [state, setState] = useState<NotifyState>({ kind: 'checking' });
  // What subscribing needs, why it can't work, or the check's failure (offline, say), after which the
  // next connection checks again.
  const [readiness, setReadiness] = useState<Ready | string | Error>();

  useEffect(() => {
    let cancelled = false;
    ready(browser).then(
      (r) => {
        if (cancelled) return;
        setReadiness(r);
        if (typeof r === 'string') return setState({ kind: 'unavailable', why: r });
        // Permission withdrawn in the browser's settings takes the switch off.
        if (browser.wanted() && browser.permission() !== 'granted') browser.setWanted(false);
        setState({ kind: browser.wanted() ? 'on' : 'off' });
      },
      (err: unknown) => {
        if (cancelled) return;
        console.error('checking for notifications failed', err);
        setReadiness(err instanceof Error ? err : new Error(String(err)));
        setState({ kind: browser.wanted() ? 'on' : 'off' });
      },
    );
    const stop = browser.onWanted(() => {
      if (!cancelled) setState((s) => (s.kind === 'on' || s.kind === 'off' ? { kind: browser.wanted() ? 'on' : 'off' } : s));
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [browser]);

  const on = state.kind === 'on';
  useEffect(() => {
    if (!on || !client || !connected || readiness === undefined) return;
    let cancelled = false;
    void (async () => {
      try {
        const r = readiness instanceof Error ? await ready(browser) : readiness;
        if (cancelled) return;
        if (typeof r === 'string') {
          setReadiness(r);
          setState({ kind: 'unavailable', why: r });
          return;
        }
        await registerPush(client, await subscription(r));
      } catch (err) {
        if (!(err instanceof NotConnectedError)) console.error('registering for notifications failed', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [on, client, connected, readiness, browser]);

  const turnOn = useCallback(async () => {
    setState({ kind: 'busy', on: true });
    try {
      // Asked first, while the tap that turned it on still lets the page ask.
      const permission = await browser.requestPermission();
      if (permission === 'denied') return setState({ kind: 'unavailable', why: DENIED });
      if (permission !== 'granted') return setState({ kind: 'off' });
      const r = readiness === undefined || readiness instanceof Error ? await ready(browser) : readiness;
      if (typeof r === 'string') return setState({ kind: 'unavailable', why: r });
      await subscription(r);
      browser.setWanted(true);
      setReadiness(r);
      setState({ kind: 'on' });
    } catch (err) {
      setState({ kind: 'off', failed: `Notifications couldn't be turned on: ${message(err)}` });
    }
  }, [browser, readiness]);

  const turnOff = useCallback(async () => {
    setState({ kind: 'busy', on: false });
    browser.setWanted(false);
    try {
      const manager = await browser.pushManager();
      await (await manager?.getSubscription())?.unsubscribe();
      if (client) await unregisterPush(client);
    } catch (err) {
      // Not connected, the instance keeps it until the push service says it's gone.
      if (!(err instanceof NotConnectedError)) console.error('turning notifications off failed', err);
    }
    setState({ kind: 'off' });
  }, [browser, client]);

  return { state, turnOn, turnOff };
}
