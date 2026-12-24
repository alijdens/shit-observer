import { afterEach, expect, it, vi } from 'vitest';

import { lineRegistered } from '../lineWorker';
import { browserPush } from './notifications';

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

it("subscribes on the line's registration, not on the root's that also covers the page", async () => {
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', class {});
  const rootManager = {} as PushManager;
  const ready = Promise.resolve({ scope: 'https://app.shit.observer/', pushManager: rootManager, active: {} });
  Object.defineProperty(navigator, 'serviceWorker', { value: { ready }, configurable: true });
  const settled = async () => new Promise((resolve) => setTimeout(resolve));

  let manager: PushManager | undefined;
  void browserPush.pushManager().then((m) => (manager = m));
  await settled();
  expect(manager).toBeUndefined();

  const installing = new EventTarget();
  const lineManager = {} as PushManager;
  const line = { scope: 'https://app.shit.observer/v/4/', pushManager: lineManager, installing, waiting: null, active: null };
  lineRegistered(line as unknown as ServiceWorkerRegistration);
  await settled();
  expect(manager).toBeUndefined();

  line.active = installing as never;
  installing.dispatchEvent(new Event('statechange'));
  await settled();
  expect(manager).toBe(lineManager);
});
