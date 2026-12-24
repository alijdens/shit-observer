// @vitest-environment node
/// <reference lib="webworker" />
import { describe, expect, it, vi } from 'vitest';

import { OPEN_PAGE } from './payload';
import { openNotification, showPush } from './worker';

const origin = 'https://app.shit.observer';
const instance = 'q3JxV0d8pR2kM4tY7wNc9A';
const review = 'PUBQAFNGXR3T7WQLOM2KZB4D6E';
const threadPage = `/i/${instance}/r/${review}?thread=12`;

const pushData = (payload: unknown) => ({ text: () => JSON.stringify(payload) }) as PushMessageData;

describe('a push', () => {
  it('shows as a notification from its payload, as text, tagged so a newer one replaces it', async () => {
    const showNotification = vi.fn(async () => {});
    const registration = { showNotification } as unknown as ServiceWorkerRegistration;
    await showPush(registration, pushData({ instance, review, thread: '12', title: 'plan.md · "Keep"', body: '<b>Done</b>', tag: `${review}/12` }));
    expect(showNotification).toHaveBeenCalledWith('plan.md · "Keep"', {
      body: 'Agent: <b>Done</b>',
      tag: `${review}/12`,
      icon: '/icon-192.png',
      data: { page: threadPage },
    });
  });

  it('with no data still shows one, opening the start page', async () => {
    const showNotification = vi.fn(async () => {});
    await showPush({ showNotification } as unknown as ServiceWorkerRegistration, null);
    expect(showNotification).toHaveBeenCalledWith('S.H.I.T.', expect.objectContaining({ data: { page: '/' } }));
  });
});

// A window of the app or another site, which records what it's told.
function fakeWindow(url: string) {
  const w = { url, focused: false, posted: [] as unknown[] };
  return Object.assign(w, {
    focus: vi.fn(async () => ((w.focused = true), w)),
    postMessage: (m: unknown) => void w.posted.push(m),
  });
}

function fakeClients(windows: ReturnType<typeof fakeWindow>[]) {
  return {
    matchAll: vi.fn(async () => windows),
    openWindow: vi.fn(async (_url: string) => null),
  };
}

const tapped = (page: unknown) => ({ data: { page }, close: vi.fn() }) as unknown as Notification;

// The worker's scope: its line's path.
const app = `${origin}/v/4`;
const scope = `${app}/`;

describe('tapping a notification', () => {
  it('focuses the window already at its review and tells it to open the thread', async () => {
    const home = fakeWindow(`${app}/`);
    const atReview = fakeWindow(`${app}/i/${instance}/r/${review}`);
    const clients = fakeClients([home, atReview]);
    const n = tapped(threadPage);
    await openNotification(clients as unknown as Clients, scope, n);
    expect(n.close).toHaveBeenCalled();
    expect(clients.matchAll).toHaveBeenCalledWith({ type: 'window', includeUncontrolled: true });
    expect(atReview.focused).toBe(true);
    expect(atReview.posted).toEqual([{ type: OPEN_PAGE, page: threadPage }]);
    expect(home.posted).toEqual([]);
    expect(clients.openWindow).not.toHaveBeenCalled();
  });

  it("opens it in any window of the app's line when none is at its review", async () => {
    const other = fakeWindow(`https://elsewhere.example/v/4/i/${instance}/r/${review}`);
    const otherLine = fakeWindow(`${origin}/v/3/i/${instance}/r/${review}`);
    const home = fakeWindow(`${app}/`);
    const clients = fakeClients([other, otherLine, home]);
    await openNotification(clients as unknown as Clients, scope, tapped(threadPage));
    expect(home.posted).toEqual([{ type: OPEN_PAGE, page: threadPage }]);
    expect(other.focused).toBe(false);
    expect(otherLine.focused).toBe(false);
  });

  it("opens a new window when the only one at its review is another line's", async () => {
    const otherLine = fakeWindow(`${origin}/v/3/i/${instance}/r/${review}`);
    const clients = fakeClients([otherLine]);
    await openNotification(clients as unknown as Clients, scope, tapped(threadPage));
    expect(otherLine.posted).toEqual([]);
    expect(clients.openWindow).toHaveBeenCalledWith(`${app}${threadPage}`);
  });

  it('still tells the window to open it when the browser refuses to focus it', async () => {
    const atReview = fakeWindow(`${app}/i/${instance}/r/${review}`);
    atReview.focus.mockRejectedValueOnce(new DOMException('Not allowed to focus a window.', 'InvalidAccessError'));
    await openNotification(fakeClients([atReview]) as unknown as Clients, scope, tapped(threadPage));
    expect(atReview.posted).toEqual([{ type: OPEN_PAGE, page: threadPage }]);
  });

  it("opens a new window of the app at its page, under the worker's line, when none is open", async () => {
    const clients = fakeClients([]);
    await openNotification(clients as unknown as Clients, scope, tapped(threadPage));
    expect(clients.openWindow).toHaveBeenCalledWith(`${app}${threadPage}`);
  });

  it('opens the start page when the notification has no page of the app', async () => {
    const clients = fakeClients([]);
    await openNotification(clients as unknown as Clients, scope, tapped(undefined));
    expect(clients.openWindow).toHaveBeenCalledWith(scope);
  });

  it.each(['https://evil.example/x', '//evil.example/x'])('opens %s under the line, never elsewhere', async (page) => {
    const clients = fakeClients([]);
    await openNotification(clients as unknown as Clients, scope, tapped(page));
    expect(clients.openWindow.mock.calls[0][0].startsWith(scope)).toBe(true);
  });
});
