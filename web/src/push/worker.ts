/// <reference lib="webworker" />
// The service worker's side of notifications: it shows each push and
// opens the app's page when one is tapped. The page it opens is built when the push arrives (payload.ts).
import { notice, OPEN_PAGE, type OpenPage } from './payload';

// Shows the push, replacing an earlier one with its tag.
export function showPush(registration: ServiceWorkerRegistration, data: PushMessageData | null): Promise<void> {
  let raw: string | undefined;
  try {
    raw = data?.text();
  } catch {
    raw = undefined;
  }
  const n = notice(raw);
  return registration.showNotification(n.title, { body: n.body, tag: n.tag, icon: '/icon-192.png', data: { page: n.page } });
}

// Opens the tapped notification's page in a window of the app, the one already at its review if there is
// one, or a new one. scope is the worker's, its line's path: the page opens in this line's app, never
// another's.
export async function openNotification(clients: Clients, scope: string, notification: Notification): Promise<void> {
  notification.close();
  const data: unknown = notification.data?.page;
  // The router's path and query, under the line.
  const page = new URL(typeof data === 'string' && data.startsWith('/') ? data : '/', 'https://app.invalid');
  const url = new URL(page.pathname.slice(1) + page.search, scope);
  // Not the frame, whose origin is opaque, nor another site's or another line's.
  const windows = (await clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((w) => w.url.startsWith(scope));
  const window = windows.find((w) => new URL(w.url).pathname === url.pathname) ?? windows[0];
  if (!window) {
    await clients.openWindow(url.href);
    return;
  }
  // A refused focus still leaves the window to open the page in.
  const focused = await window.focus().catch(() => window);
  focused.postMessage({ type: OPEN_PAGE, page: page.pathname + page.search } satisfies OpenPage);
}
