// @vitest-environment node
import 'fake-indexeddb/auto';

import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { generateECDHKey } from '../channel/keys';
import { PROTOCOL_VERSION, type Transport } from '../channel/session';
import { answerNotPaired, pipe, relayLimited, relayOffline, respond } from '../channel/testing';
import { CloseCode } from '../protogen/shit/relay/v1/relay_pb';
import { ReviewCache, type CachedReview } from '../cache/reviewCache';
import { Client } from './client';
import { keepConnected, type ConnectionStatus } from './connection';
import { newPeers } from './testing';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

const entry: CachedReview = { review: 'r1', revision: 1n, docPath: 'spec.md', listening: false, ended: false, threads: [], others: [], openedAt: 0 };

// A browser keeping a connection to an instance the test plays: each attempt hands the test the
// instance's end of a new transport, or fails when the test says the instance is unreachable.
async function start(retry: { retryMs?: number; maxRetryMs?: number; random?: () => number } = { retryMs: 0 }) {
  const peers = await newPeers();
  const client = await Client.open(peers.pub);
  const cache = await ReviewCache.open(peers.pub);
  await cache.put(entry);
  const attempts: ((t: Transport | Error) => void)[] = [];
  const statuses: ConnectionStatus[] = [];
  let wake = () => {};
  const { stop, retry: retryNow } = keepConnected(client, {
    key: peers.dev,
    instanceKey: peers.pub,
    cache,
    random: () => 1,
    ...retry,
    open: () => new Promise<Transport>((resolve, reject) => attempts.push((t) => (t instanceof Error ? reject(t) : resolve(t)))),
    onStatus: (s) => {
      statuses.push(s);
      wake();
    },
  });
  const until = async (status: ConnectionStatus, count = 1) => {
    while (statuses.filter((s) => s === status).length < count) {
      // The loop stopped trying: fail now rather than wait for the test's timeout.
      const end = statuses.find((s) => s === 'unpaired' || s === 'outdated');
      if (end) throw new Error(`${end} before ${status} ×${count}: ${statuses.join(', ')}`);
      await new Promise<void>((resolve) => (wake = resolve));
    }
  };
  // The next attempt to connect.
  const attempt = async () => {
    while (attempts.length === 0) await new Promise<void>((resolve) => (wake = resolve));
    const [deviceEnd, instanceEnd] = pipe();
    attempts.shift()!(deviceEnd);
    return instanceEnd;
  };
  const unreachable = async () => {
    while (attempts.length === 0) await new Promise<void>((resolve) => (wake = resolve));
    attempts.shift()!(new Error('WebSocket closed before it opened'));
  };
  return { peers, client, cache, statuses, stop, retryNow, until, attempt, unreachable, attempts };
}

// Drops the connection once the handshake is sent, before any answer, as the network or the relay can.
async function drop(instanceEnd: Transport) {
  await instanceEnd.receive();
  instanceEnd.close();
}

describe('keeping a connection', () => {
  it('serves the client, and connects again after the connection drops or the instance is unreachable', async () => {
    const { peers, client, statuses, stop, until, attempt, unreachable } = await start();
    const first = await respond(await attempt(), peers.key, await generateECDHKey());
    await until('online');
    expect(client.connected).toBe(true);

    first.session.close();
    await until('offline');
    expect(client.connected).toBe(false);
    await unreachable();
    await until('offline', 2);
    await respond(await attempt(), peers.key, await generateECDHKey());
    await until('online', 2);
    expect(client.connected).toBe(true);
    expect(statuses).toEqual(['connecting', 'online', 'offline', 'connecting', 'offline', 'connecting', 'online']);
    stop();
  });

  it('wipes the instance’s cached reviews, and stops, at the instance’s first answer that it hasn’t paired this browser', async () => {
    const { peers, cache, statuses, until, attempt, attempts } = await start();
    const other = await ReviewCache.open(new Uint8Array(65).fill(0xb));
    await other.put(entry);

    await answerNotPaired(await attempt(), peers.key);
    await until('unpaired');

    expect(await (await ReviewCache.open(peers.pub)).get('r1')).toBeUndefined();
    await expect(cache.get('r1')).rejects.toThrow();
    expect(await other.get('r1')).toEqual(entry);
    expect(statuses).toEqual(['connecting', 'unpaired']);
    expect(attempts).toHaveLength(0);
  });

  it('keeps the cache, and connects, after the connection drops before the handshake’s answer any number of times in a row', async () => {
    const { peers, cache, client, statuses, stop, until, attempt } = await start();
    for (let i = 1; i <= 10; i++) {
      await drop(await attempt());
      await until('offline', i);
    }
    expect(await cache.get('r1')).toEqual(entry);
    await respond(await attempt(), peers.key, await generateECDHKey());
    await until('online');
    expect(client.connected).toBe(true);
    expect(await cache.get('r1')).toEqual(entry);
    expect(statuses).toEqual([...Array<ConnectionStatus[]>(10).fill(['connecting', 'offline']).flat(), 'connecting', 'online']);
    stop();
  });

  it('keeps the cache, and goes online once the instance is back, after any number of offline closes from the relay', async () => {
    const { peers, cache, client, statuses, stop, until, attempt } = await start();
    for (let i = 1; i <= 3; i++) {
      const relay = await attempt();
      await relay.receive();
      relayOffline(relay);
      await until('offline', i);
    }
    expect(await cache.get('r1')).toEqual(entry);
    await respond(await attempt(), peers.key, await generateECDHKey());
    await until('online');
    expect(client.connected).toBe(true);
    expect(await cache.get('r1')).toEqual(entry);
    expect(statuses).toEqual(['connecting', 'offline', 'connecting', 'offline', 'connecting', 'offline', 'connecting', 'online']);
    stop();
  });

  it('says the relay is limiting it, keeps the cache, and goes online once through, after any number of the relay’s closes', async () => {
    const { peers, cache, client, statuses, stop, until, attempt } = await start();
    // Several tabs or devices behind one network go over the relay's limits together, refused before
    // and after the handshake is sent; the relay's other closes say nothing of the pairing either.
    const steps = [
      [CloseCode.LIMITED, false],
      [CloseCode.LIMITED, true],
      [CloseCode.PROTOCOL_ERROR, true],
      [CloseCode.IDLE, true],
      [CloseCode.LIMITED, true],
    ] as const;
    const seen = { limited: 0, offline: 0 };
    for (const [code, afterSend] of steps) {
      const relay = await attempt();
      if (afterSend) await relay.receive();
      relay.closeWith(code);
      const status = code === CloseCode.LIMITED ? 'limited' : 'offline';
      await until(status, ++seen[status]);
    }
    expect(await cache.get('r1')).toEqual(entry);
    await respond(await attempt(), peers.key, await generateECDHKey());
    await until('online');
    expect(client.connected).toBe(true);
    expect(await cache.get('r1')).toEqual(entry);
    expect(statuses).toEqual([
      ...['connecting', 'limited', 'connecting', 'limited', 'connecting', 'offline'],
      ...['connecting', 'offline', 'connecting', 'limited', 'connecting', 'online'],
    ]);
    stop();
  });

  it('says the relay is limiting it when the relay closes a served channel for a limit, and connects again', async () => {
    const { peers, statuses, stop, until, attempt } = await start();
    const relay = await attempt();
    await respond(relay, peers.key, await generateECDHKey());
    await until('online');
    relayLimited(relay);
    await until('limited');
    await respond(await attempt(), peers.key, await generateECDHKey());
    await until('online', 2);
    expect(statuses).toEqual(['connecting', 'online', 'limited', 'connecting', 'online']);
    stop();
  });

  it.each([
    ['offline', relayOffline, 'offline'],
    ['limited', relayLimited, 'limited'],
  ] as const)('waits longer after each %s close in a row, up to its longest wait', async (_, close, status) => {
    const { attempts, until, attempt, stop } = await start({ retryMs: 1000, maxRetryMs: 4000 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    for (const [i, wait] of [1000, 2000, 4000, 4000].entries()) {
      const relay = await attempt();
      await relay.receive();
      close(relay);
      await until(status, i + 1);
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(attempts).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toHaveLength(1);
    }
    stop();
  });

  it('keeps the cache, and stops, when the instance speaks another protocol version', async () => {
    const { peers, cache, statuses, until, attempt } = await start();
    await respond(await attempt(), peers.key, await generateECDHKey(), PROTOCOL_VERSION + 1);
    await until('outdated');
    expect(await cache.get('r1')).toEqual(entry);
    expect(statuses).toEqual(['connecting', 'outdated']);
  });

  it('waits a random half to all of each step, from 1 s to a cap of 30 s', async () => {
    const waits = async (random: number) => {
      const { attempts, until, attempt, stop } = await start({ retryMs: 1000, maxRetryMs: 30_000, random: () => random });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => void vi.useRealTimers());
      const seen: number[] = [];
      // Steps of 1, 2, 4, 8, 16, 30, 30 s.
      for (let i = 1; i <= 7; i++) {
        const relay = await attempt();
        await relay.receive();
        relayOffline(relay);
        await until('offline', i);
        let waited = 0;
        while (attempts.length === 0) {
          await vi.advanceTimersByTimeAsync(500);
          waited += 500;
        }
        seen.push(waited);
      }
      stop();
      return seen;
    };
    expect(await waits(0)).toEqual([500, 1000, 2000, 4000, 8000, 15_000, 15_000]);
    vi.useRealTimers();
    expect(await waits(0.999)).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
  });

  it('starts over from 1 s after a connection', async () => {
    const { peers, attempts, until, attempt, stop } = await start({ retryMs: 1000, maxRetryMs: 30_000, random: () => 1 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    for (let i = 1; i <= 2; i++) {
      const relay = await attempt();
      await relay.receive();
      relayOffline(relay);
      await until('offline', i);
      await vi.advanceTimersByTimeAsync(i * 1000);
    }
    const first = await respond(await attempt(), peers.key, await generateECDHKey());
    await until('online');
    first.session.close();
    await until('offline', 3);
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toHaveLength(1);
    stop();
  });

  describe('trying again at once', () => {
    const counts = new Map<EventTarget, number>();
    const listening = (target: EventTarget) => counts.get(target) ?? 0;
    // The page's events, as the browser fires them.
    const page = () => {
      const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
      const win = new EventTarget();
      for (const target of [doc, win]) {
        const add = target.addEventListener.bind(target);
        const remove = target.removeEventListener.bind(target);
        target.addEventListener = (type, fn, opts) => (counts.set(target, (counts.get(target) ?? 0) + 1), add(type, fn, opts));
        target.removeEventListener = (type, fn, opts) => (counts.set(target, (counts.get(target) ?? 0) - 1), remove(type, fn, opts));
      }
      vi.stubGlobal('document', doc);
      vi.stubGlobal('window', win);
      onTestFinished(() => void vi.unstubAllGlobals());
      return { doc, win };
    };

    // A connection waiting out a long step after its first failure.
    async function waiting() {
      const ctx = await start({ retryMs: 60_000, maxRetryMs: 60_000, random: () => 1 });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => void vi.useRealTimers());
      const relay = await ctx.attempt();
      await relay.receive();
      relayOffline(relay);
      await ctx.until('offline');
      expect(ctx.attempts).toHaveLength(0);
      return ctx;
    }

    it('when the page becomes visible, but not while it stays hidden', async () => {
      const { doc } = page();
      const { attempts, stop } = await waiting();
      doc.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toHaveLength(0);
      doc.visibilityState = 'visible';
      doc.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toHaveLength(1);
      stop();
    });

    it('when the browser comes online', async () => {
      const { win } = page();
      const { attempts, stop } = await waiting();
      win.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toHaveLength(1);
      stop();
    });

    it('when told to', async () => {
      page();
      const { attempts, retryNow, stop } = await waiting();
      retryNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toHaveLength(1);
      stop();
    });

    it('once: the wait that ended doesn’t end the next one, and no attempt is doubled while one runs', async () => {
      const { win } = page();
      const { attempts, statuses, retryNow, until, stop } = await waiting();
      retryNow();
      await until('connecting', 2);
      // The attempt is open and unanswered.
      retryNow();
      win.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toHaveLength(1);
      expect(statuses).toEqual(['connecting', 'offline', 'connecting']);
      stop();
    });

    it('and leaves the page’s events alone once stopped', async () => {
      const { doc, win } = page();
      const { stop } = await waiting();
      expect(listening(doc) + listening(win)).toBe(2);
      stop();
      expect(listening(doc) + listening(win)).toBe(0);
    });
  });
});
