import 'fake-indexeddb/auto';

import { anyUnpack } from '@bufbuild/protobuf/wkt';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Client } from '../api/client';
import { answer, nextRequest, setup } from '../api/testing';
import type { Session } from '../channel/session';
import { RegisterPushRequestSchema, RegisterPushResponseSchema, UnregisterPushResponseSchema } from '../protogen/shit/app/v1/push_pb';
import { DENIED, IOS_OUTSIDE_APP, NO_SENDER, NO_WEB_PUSH, useNotifyMe, type PushBrowser } from './notifications';
import { NotifyMe } from './NotifyMe';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

const senderKey = new Uint8Array(65).fill(4);
const p256dh = new Uint8Array(65).fill(1);
const auth = new Uint8Array(16).fill(2);

function fakeSubscription(endpoint: string, key: Uint8Array) {
  return {
    endpoint,
    options: { applicationServerKey: key.slice().buffer, userVisibleOnly: true },
    getKey: (name: PushEncryptionKeyName) => (name === 'p256dh' ? p256dh : auth).slice().buffer,
    unsubscribe: vi.fn(async () => true),
  };
}

// A browser with Web Push and a server with a sender key, unless told otherwise.
function fakeBrowser(over: { permission?: NotificationPermission; wanted?: boolean; answer?: NotificationPermission } = {}) {
  const b = {
    permission: over.permission ?? 'default',
    wanted: over.wanted ?? false,
    subscription: undefined as ReturnType<typeof fakeSubscription> | undefined,
    n: 0,
  };
  const manager = {
    getSubscription: vi.fn(async () => b.subscription ?? null),
    subscribe: vi.fn(async (opts: PushSubscriptionOptionsInit) => {
      b.subscription = fakeSubscription(`https://fcm.googleapis.com/fcm/send/${++b.n}`, new Uint8Array(opts.applicationServerKey as ArrayBuffer));
      return b.subscription;
    }),
  };
  const browser: PushBrowser = {
    pushManager: async () => manager as unknown as PushManager,
    iosOutsideApp: () => false,
    permission: () => b.permission,
    requestPermission: vi.fn(async () => (b.permission = over.answer ?? 'granted')),
    senderKey: async () => senderKey,
    wanted: () => b.wanted,
    setWanted: (on) => void (b.wanted = on),
    onWanted: () => () => {},
  };
  return { b, manager, browser };
}

function Switch({ client, connected, browser }: { client: Client; connected: boolean; browser: PushBrowser }) {
  const { state, turnOn, turnOff } = useNotifyMe(client, connected, browser);
  return <NotifyMe state={state} turnOn={turnOn} turnOff={turnOff} />;
}

// The switch on a page whose client connects when the test says so, once it has checked whether
// notifications can work here. The fake browser answers that check in microtasks, which act's own task
// lets run, so the switch's state is read at once: a waitFor would spend its timeout on the cold first
// failure of its check under a loaded machine.
async function start(browser: PushBrowser) {
  const s = await setup();
  const { rerender } = render(<Switch client={s.client} connected={false} browser={browser} />);
  await act(async () => {});
  return {
    ...s,
    async online(): Promise<Session> {
      const instance = await s.connect();
      rerender(<Switch client={s.client} connected browser={browser} />);
      return instance;
    },
    offline: () => rerender(<Switch client={s.client} connected={false} browser={browser} />),
  };
}

const toggle = () => screen.getByRole('switch', { name: 'Notify me' });

// The instance's next request, which must be a query to method; it answers it.
async function next(instance: Session, method: string) {
  const { request, delivery } = await nextRequest(instance);
  expect(request.method).toBe(method);
  expect(delivery).toBeUndefined();
  await answer(instance, request.id, method === 'RegisterPush' ? RegisterPushResponseSchema : UnregisterPushResponseSchema, {});
  return request;
}

async function registered(instance: Session) {
  return anyUnpack((await next(instance, 'RegisterPush')).params!, RegisterPushRequestSchema)!;
}

describe('the Notify me switch', () => {
  it('is off until flipped, and asks for permission only then', async () => {
    const { browser } = fakeBrowser();
    await start(browser);
    expect(toggle()).not.toHaveAttribute('aria-disabled');
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    expect(browser.requestPermission).not.toHaveBeenCalled();
  });

  it('turned on, asks for permission, subscribes with the sender key and registers the subscription with the instance', async () => {
    const { b, manager, browser } = fakeBrowser();
    const page = await start(browser);
    const instance = await page.online();
    expect(toggle()).not.toHaveAttribute('aria-disabled');
    act(() => toggle().click());

    expect(await registered(instance)).toMatchObject({ endpoint: 'https://fcm.googleapis.com/fcm/send/1', p256dh, auth });
    expect(browser.requestPermission).toHaveBeenCalledOnce();
    expect(manager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: senderKey });
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
    expect(b.wanted).toBe(true);
  });

  it('stays off when the owner dismisses the browser’s prompt, and says why when they block it', async () => {
    const dismissed = fakeBrowser({ answer: 'default' });
    await start(dismissed.browser);
    expect(toggle()).not.toHaveAttribute('aria-disabled');
    act(() => toggle().click());
    await waitFor(() => expect(toggle()).toHaveAttribute('aria-checked', 'false'));
    expect(toggle()).not.toHaveAttribute('aria-disabled');
    expect(dismissed.manager.subscribe).not.toHaveBeenCalled();
    expect(dismissed.b.wanted).toBe(false);
    cleanup();

    const blocked = fakeBrowser({ answer: 'denied' });
    await start(blocked.browser);
    expect(toggle()).not.toHaveAttribute('aria-disabled');
    act(() => toggle().click());
    await waitFor(() => expect(toggle()).toHaveAccessibleDescription(DENIED));
    expect(toggle()).toHaveAttribute('aria-disabled', 'true');
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
  });

  it('says why it failed to turn on, under it, and tries again when flipped', async () => {
    const { manager, browser } = fakeBrowser();
    manager.subscribe.mockRejectedValueOnce(new Error('push service not available'));
    await start(browser);
    expect(toggle()).not.toHaveAttribute('aria-disabled');
    act(() => toggle().click());
    const why = await screen.findByRole('status');
    expect(why).toHaveTextContent("Notifications couldn't be turned on: push service not available");
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    act(() => toggle().click());
    await waitFor(() => expect(toggle()).toHaveAttribute('aria-checked', 'true'));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('while on, registers the browser’s current subscription on every connection, and subscribes anew when it’s to another key', async () => {
    const { b, manager, browser } = fakeBrowser({ permission: 'granted', wanted: true });
    b.subscription = fakeSubscription('https://fcm.googleapis.com/fcm/send/old', senderKey);
    const page = await start(browser);
    let instance = await page.online();
    expect(await registered(instance)).toMatchObject({ endpoint: 'https://fcm.googleapis.com/fcm/send/old' });
    expect(toggle()).toHaveAttribute('aria-checked', 'true');

    // The browser changed it meanwhile.
    instance.close();
    await page.served();
    page.offline();
    b.subscription = fakeSubscription('https://fcm.googleapis.com/fcm/send/new', senderKey);
    instance = await page.online();
    expect(await registered(instance)).toMatchObject({ endpoint: 'https://fcm.googleapis.com/fcm/send/new' });

    // The relay's key changed.
    instance.close();
    await page.served();
    page.offline();
    const old = fakeSubscription('https://fcm.googleapis.com/fcm/send/other-key', new Uint8Array(65).fill(9));
    b.subscription = old;
    instance = await page.online();
    expect(await registered(instance)).toMatchObject({ endpoint: 'https://fcm.googleapis.com/fcm/send/1' });
    expect(old.unsubscribe).toHaveBeenCalled();
    expect(manager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: senderKey });
  });

  it('turned off, unsubscribes the browser and removes the subscription from the instance', async () => {
    const { b, browser } = fakeBrowser({ permission: 'granted', wanted: true });
    const sub = fakeSubscription('https://fcm.googleapis.com/fcm/send/old', senderKey);
    b.subscription = sub;
    const page = await start(browser);
    const instance = await page.online();
    await registered(instance);
    act(() => toggle().click());
    await next(instance, 'UnregisterPush');
    expect(sub.unsubscribe).toHaveBeenCalled();
    await waitFor(() => expect(toggle()).toHaveAttribute('aria-checked', 'false'));
    expect(b.wanted).toBe(false);
  });

  it('is off when the browser’s permission was withdrawn since it was turned on', async () => {
    const { b, browser } = fakeBrowser({ permission: 'default', wanted: true });
    await start(browser);
    expect(toggle()).not.toHaveAttribute('aria-disabled');
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    expect(b.wanted).toBe(false);
  });

  it.each([
    ['without Web Push', NO_WEB_PUSH, (b: PushBrowser) => ({ ...b, pushManager: async () => undefined })],
    ['on iOS outside the app', IOS_OUTSIDE_APP, (b: PushBrowser) => ({ ...b, pushManager: async () => undefined, iosOutsideApp: () => true })],
    ['with notifications blocked', DENIED, (b: PushBrowser) => ({ ...b, permission: () => 'denied' as const })],
    ['where the server has no sender key, as on loopback', NO_SENDER, (b: PushBrowser) => ({ ...b, senderKey: async () => undefined })],
  ])('is off %s, and says why under it', async (_, why, change) => {
    const { browser } = fakeBrowser({ wanted: true, permission: 'granted' });
    const unavailable = change(browser);
    await start(unavailable);
    expect(toggle()).toHaveAccessibleDescription(why);
    expect(toggle()).toHaveAttribute('aria-disabled', 'true');
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('status')).toHaveTextContent(why);
    expect(screen.getByRole('status')).toBeVisible();
    act(() => toggle().click());
    expect(screen.getByRole('status')).toHaveTextContent(why);
    expect(browser.requestPermission).not.toHaveBeenCalled();
  });
});
