/// <reference lib="webworker" />
// The app's service worker keeps the app's own files and nothing else: reviews and docs never go through
// it, and every request it has no file for goes to the network untouched.
// Its scope is its line's path.
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute, type PrecacheEntry } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';

import { APP_BASE, APP_PAGES } from './appPages';
import { openNotification, showPush } from './push/worker';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: (PrecacheEntry | string)[] };

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();
registerRoute(new NavigationRoute(createHandlerBoundToURL(`${APP_BASE}index.html`), { allowlist: APP_PAGES }));

// A new version waits until the owner takes it (NewVersion.tsx), so a review isn't swapped under a
// comment being written.
self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') void self.skipWaiting();
});

self.addEventListener('push', (event) => event.waitUntil(showPush(self.registration, event.data)));
self.addEventListener('notificationclick', (event) => event.waitUntil(openNotification(self.clients, self.registration.scope, event.notification)));
