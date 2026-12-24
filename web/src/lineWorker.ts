// This line's service worker registration, which NewVersion.tsx registers. navigator.serviceWorker.ready
// isn't it: the root's registration (rootWorker.ts) also covers the line's pages, and ready gives the root's
// on a browser's first page of a line, before this line's worker is registered.
let registered: (r: ServiceWorkerRegistration) => void = () => {};
const registration = new Promise<ServiceWorkerRegistration>((resolve) => (registered = resolve));

export function lineRegistered(r: ServiceWorkerRegistration): void {
  registered(r);
}

// The line's registration once it has an active worker, which subscribing to push needs.
export async function lineWorker(): Promise<ServiceWorkerRegistration> {
  const r = await registration;
  if (r.active) return r;
  await new Promise<void>((resolve) => {
    const worker = r.installing ?? r.waiting;
    worker?.addEventListener('statechange', () => r.active && resolve());
  });
  return r;
}
