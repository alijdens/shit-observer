import { useRef, useState } from 'react';
import { useRegisterSW } from 'virtual:pwa-register/react';

import { lineRegistered } from './lineWorker';
import { useAboveCovers } from './viewer/aboveCovers';
import { SwipeToast } from './viewer/SwipeToast';

// How often an open app asks the server for a new version, besides each time it comes back on screen.
const CHECK_EVERY_MS = 60 * 60 * 1000;

// The root's worker, which opens the installed app on a line with no network (rootWorker.ts). Registered
// once the line's registration exists, which then stays the one covering the line's pages.
function registerRootWorker() {
  void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
}

function checkForUpdates(registration: ServiceWorkerRegistration) {
  const check = () => void registration.update().catch(() => {});
  setInterval(check, CHECK_EVERY_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') check();
  });
}

// Switches the app to the new version with update, the plugin's, which reloads the page once the worker
// controlling it changes. That never comes to a page the line's worker doesn't control, such as one loaded
// with a hard reload or a line's first, which the root's worker controls, so that page is reloaded here.
function switchVersion(registration: ServiceWorkerRegistration | undefined, update: () => Promise<void>) {
  if (registration && navigator.serviceWorker.controller !== registration.active) {
    // With none waiting, another tab has already switched.
    if (!registration.waiting) return window.location.reload();
    registration.waiting.addEventListener('statechange', () => window.location.reload(), { once: true });
  }
  void update();
}

/** Registers the service worker, and offers a new version of the app once it is installed: the app
 * switches to it only when the owner taps the offer. Dismissed, the
 * offer stays away until the app is opened again. */
export function NewVersion() {
  const line = useRef<ServiceWorkerRegistration>(undefined);
  const {
    needRefresh: [ready],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisteredSW: (_, registration) => {
      if (!registration) return;
      line.current = registration;
      lineRegistered(registration);
      checkForUpdates(registration);
      registerRootWorker();
    },
  });
  const [dismissed, setDismissed] = useState(false);
  const region = useAboveCovers();
  return (
    <div ref={region} role="status" className="toast-region new-version">
      <SwipeToast text={ready && !dismissed ? 'A new version is ready' : undefined} onAct={() => switchVersion(line.current, updateServiceWorker)} onDismiss={() => setDismissed(true)} />
    </div>
  );
}
