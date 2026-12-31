// @vitest-environment node
/// <reference lib="webworker" />
import { describe, expect, it, vi } from 'vitest';

import { rootWorker, type RootWorkerScope } from './rootWorker';

const origin = 'https://app.shit.observer';

// A worker's global scope at the root, with the caches the browser holds for the origin, each by the
// URLs it holds, and a network that answers or fails, which records what the worker does.
function fakeScope(held: Record<string, string[]>, opts: { subscribed?: boolean; network?: 'up' | 'down' } = {}) {
  const listeners = new Map<string, (event: ExtendableEvent | FetchEvent) => void>();
  const caches = new Map(Object.entries(held));
  const subscription = { unsubscribe: vi.fn(async () => true) };
  const answer = new Response('from the network');
  const scope = {
    registration: { scope: `${origin}/`, pushManager: { getSubscription: async () => (opts.subscribed ? subscription : null) } },
    caches: {
      keys: async () => [...caches.keys()],
      delete: async (name: string) => caches.delete(name),
      // Read-only: the worker keeps no copy of the app.
      open: async (name: string) => ({
        match: async (url: string, options?: CacheQueryOptions) => {
          const strip = (u: string) => (options?.ignoreSearch ? u.replace(/\?.*$/, '') : u);
          return caches.get(name)?.some((u) => strip(u) === strip(url)) ? new Response('cached') : undefined;
        },
      }),
    },
    clients: { claim: vi.fn(async () => {}) },
    skipWaiting: vi.fn(async () => {}),
    fetch: vi.fn(async () => {
      if (opts.network === 'down') throw new TypeError('Failed to fetch');
      return answer;
    }),
    addEventListener: (type: string, listener: (event: ExtendableEvent | FetchEvent) => void) => {
      if (listeners.has(type)) throw new Error(`a second ${type} listener`);
      listeners.set(type, listener);
    },
  };
  rootWorker(scope as unknown as RootWorkerScope);
  // Runs the listener for type and waits for what it asked the browser to wait for.
  const fire = async (type: string) => {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)?.({ waitUntil: (p: Promise<unknown>) => void waits.push(p) } as unknown as ExtendableEvent);
    await Promise.all(waits);
  };
  // Fetches path as a request of mode, and resolves with what the worker answered, or undefined when it
  // left the request to the browser.
  const request = async (path: string, mode: RequestMode = 'navigate', method = 'GET') => {
    let answered: Promise<Response> | undefined;
    const event = { request: { url: `${origin}${path}`, mode, method }, respondWith: (r: Promise<Response>) => (answered = r) };
    listeners.get('fetch')!(event as unknown as FetchEvent);
    return answered;
  };
  return { scope, caches, subscription, answer, fire, request };
}

const oldPrecache = `workbox-precache-v2-${origin}/`;
const precache = (line: number) => `workbox-precache-v2-${origin}/v/${line}/`;
// What a line's worker keeps: its page, with Workbox's revision, and its hashed files.
const lineFiles = (line: number) => [`${origin}/v/${line}/index.html?__WB_REVISION__=abc`, `${origin}/v/${line}/assets/main-1.js`];

describe('the root worker', () => {
  it('takes over at once', async () => {
    const w = fakeScope({});
    await w.fire('install');
    expect(w.scope.skipWaiting).toHaveBeenCalled();
    await w.fire('activate');
    expect(w.scope.clients.claim).toHaveBeenCalled();
  });

  it("deletes the old app's cache and keeps each line's", async () => {
    const w = fakeScope({ [oldPrecache]: [], [precache(4)]: [], other: [] });
    await w.fire('activate');
    expect([...w.caches.keys()]).toEqual([precache(4), 'other']);
  });

  it("ends the old app's push subscription", async () => {
    const w = fakeScope({}, { subscribed: true });
    await w.fire('activate');
    expect(w.subscription.unsubscribe).toHaveBeenCalled();
  });

  it('activates without a subscription to end', async () => {
    const w = fakeScope({ [oldPrecache]: [] });
    await w.fire('activate');
    expect([...w.caches.keys()]).toEqual([]);
  });
});

describe('a navigation to a path without a line', () => {
  it("gets the network's answer when the network answers", async () => {
    const w = fakeScope({ [precache(4)]: lineFiles(4) }, { network: 'up' });
    expect(await w.request('/i/abc/r/xyz?thread=3')).toBe(w.answer);
  });

  it('is redirected to the same path and query under the latest line cached when the network fails', async () => {
    const w = fakeScope({ [precache(4)]: lineFiles(4), [precache(10)]: lineFiles(10), [precache(9)]: lineFiles(9) }, { network: 'down' });
    const res = (await w.request('/i/abc/r/xyz?thread=3'))!;
    expect(res.status).toBe(307);
    expect(res.headers.get('Location')).toBe(`${origin}/v/10/i/abc/r/xyz?thread=3`);
    expect((await w.request('/'))!.headers.get('Location')).toBe(`${origin}/v/10/`);
    expect((await w.request('/join'))!.headers.get('Location')).toBe(`${origin}/v/10/join`);
  });

  it("counts a line only once its cache holds the line's page", async () => {
    const w = fakeScope({ [precache(4)]: lineFiles(4), [precache(5)]: [`${origin}/v/5/assets/main-1.js`] }, { network: 'down' });
    expect((await w.request('/pair'))!.headers.get('Location')).toBe(`${origin}/v/4/pair`);
  });

  it("fails as the network did with no line's app cached, so the browser shows its offline page", async () => {
    const w = fakeScope({ [oldPrecache]: [`${origin}/index.html`], other: [`${origin}/v/4/index.html`] }, { network: 'down' });
    await expect(w.request('/')).rejects.toThrow('Failed to fetch');
  });
});

describe('the root worker leaves to the browser', () => {
  it('a path under a line, which is its line worker’s', async () => {
    const w = fakeScope({ [precache(4)]: lineFiles(4) }, { network: 'down' });
    expect(await w.request('/v/4/i/abc/r/xyz')).toBeUndefined();
    expect(await w.request('/v/9/')).toBeUndefined();
  });

  it('a navigation to an endpoint or any other path that is no page of the app', async () => {
    const w = fakeScope({ [precache(4)]: lineFiles(4) }, { network: 'down' });
    for (const path of ['/i/abc/channel', '/i/abc/pair/channel', '/i/abc/join/channel', '/health', '/manifest.webmanifest', '/nope', '/i/abc/r/xyz/more']) {
      expect(await w.request(path), path).toBeUndefined();
    }
  });

  it('a request that is no navigation', async () => {
    const w = fakeScope({ [precache(4)]: lineFiles(4) }, { network: 'down' });
    expect(await w.request('/manifest.webmanifest', 'cors')).toBeUndefined();
    expect(await w.request('/health', 'same-origin')).toBeUndefined();
  });

  it('a navigation that is no GET', async () => {
    const w = fakeScope({ [precache(4)]: lineFiles(4) }, { network: 'down' });
    expect(await w.request('/', 'navigate', 'POST')).toBeUndefined();
  });
});
