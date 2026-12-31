/// <reference lib="webworker" />
// The service worker at the root, where the installed app starts, outside any line.
// A navigation to a page's path without a line goes to the network,
// whose server redirects it to the latest line; when the network doesn't answer, this worker redirects it
// to the latest line this browser has an app cached for, so the installed app opens offline. It keeps no
// copy of the app and handles nothing else: each line's worker serves its line, and the endpoints are the
// network's.
// A browser that ran the app from the root before each line moved under its own path gets this as the old
// worker's update: it takes over at once and removes what the old worker kept. The build compiles this
// file alone, so it imports nothing.

export interface RootWorkerScope {
  registration: ServiceWorkerRegistration;
  caches: CacheStorage;
  clients: Clients;
  skipWaiting(): Promise<void>;
  fetch(request: Request): Promise<Response>;
  addEventListener(type: 'install' | 'activate', listener: (event: ExtendableEvent) => void): void;
  addEventListener(type: 'fetch', listener: (event: FetchEvent) => void): void;
}

// The paths of the app's pages without a line, which the server redirects to the latest line
// (pagePath in internal/webserver/lines.go): the home page, the pair page, the page a share link opens and
// a review.
const PAGE = /^\/(?:(?:pair|join|i\/[^/]+\/r\/[^/]+)\/?)?$/;

export function rootWorker(scope: RootWorkerScope) {
  scope.addEventListener('install', (event) => event.waitUntil(scope.skipWaiting()));
  scope.addEventListener('activate', (event) =>
    event.waitUntil(Promise.all([scope.clients.claim(), removeOldCache(scope), endPushSubscription(scope.registration)])),
  );
  scope.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);
    if (event.request.mode !== 'navigate' || event.request.method !== 'GET' || !PAGE.test(url.pathname)) return;
    event.respondWith(
      scope.fetch(event.request).catch(async (err) => {
        const line = await latestCachedLine(scope);
        // With none, the browser shows its own offline page.
        if (line === undefined) throw err;
        return Response.redirect(new URL(`/v/${line}${url.pathname}${url.search}`, url).href, 307);
      }),
    );
  });
}

// Each line's worker keeps its precache in a cache Workbox names after the worker's scope, its line's
// path. A line counts once its cache holds its page, which its worker serves every page of the line from.
async function latestCachedLine({ caches, registration }: RootWorkerScope): Promise<number | undefined> {
  const prefix = `workbox-precache-v2-${registration.scope}v/`;
  const lines = (await caches.keys())
    .map((name) => (name.startsWith(prefix) ? name.slice(prefix.length).match(/^([1-9][0-9]*)\/$/)?.[1] : undefined))
    .filter((line) => line !== undefined)
    .map(Number)
    .sort((a, b) => b - a);
  for (const line of lines) {
    const cache = await caches.open(`${prefix}${line}/`);
    if (await cache.match(new URL(`/v/${line}/index.html`, registration.scope).href, { ignoreSearch: true })) return line;
  }
  return undefined;
}

// The old worker's precache, which Workbox names after the worker's scope: the root's. Each line's
// worker names its own after its line's path, and the page's own stores aren't caches.
async function removeOldCache({ caches, registration }: RootWorkerScope) {
  const old = (await caches.keys()).filter((name) => name.startsWith('workbox-') && name.endsWith(`-${registration.scope}`));
  await Promise.all(old.map((name) => caches.delete(name)));
}

// A push to the old subscription would reach this worker, which shows none. The app subscribes again
// through its line's worker on its next connection (push/notifications.ts).
async function endPushSubscription(registration: ServiceWorkerRegistration) {
  await (await registration.pushManager?.getSubscription())?.unsubscribe();
}

declare const self: ServiceWorkerGlobalScope;
if (typeof ServiceWorkerGlobalScope !== 'undefined' && self instanceof ServiceWorkerGlobalScope) rootWorker(self);
