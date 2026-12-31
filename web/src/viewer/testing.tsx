// Test helpers for the review page's tests (ReviewPage*.test.tsx): the page on a browser paired with an
// instance the test plays. The helpers its screen's tests share are in reviewTesting.tsx.
import 'fake-indexeddb/auto';

import { create, type DescMessage, type MessageInitShape } from '@bufbuild/protobuf';
import { anyPack, anyUnpack } from '@bufbuild/protobuf/wkt';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserRouter, MemoryRouter } from 'react-router';
import { beforeAll, beforeEach, expect } from 'vitest';

import { Shell } from '../AppHeader';
import type { DocVersion } from '../api/reviews';
import { answer, event, newPeers, nextRequest } from '../api/testing';
import { ReviewCache, type CachedReview } from '../cache/reviewCache';
import { generateECDHKey } from '../channel/keys';
import { PROTOCOL_VERSION, type Session, type Transport } from '../channel/session';
import { answerNotPaired, pipe, relayLimited, relayOffline, respond } from '../channel/testing';
import { ResponseSchema, type ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { DocChangedSchema, SubscribeReviewRequestSchema, SubscribeReviewResponseSchema } from '../protogen/shit/app/v1/review_pb';
import { Author } from '../protogen/shit/app/v1/thread_pb';
import { DeliveryAckSchema } from '../protogen/shit/channel/v1/channel_pb';
import { ReviewPage } from './ReviewPage';
import { commentMessage, docVersion, frameReady, located, selectSpec, threadMessage, versionChip, type ThreadInit } from './reviewTesting';

// eslint-disable-next-line react-refresh/only-export-components -- fast refresh never loads a test helper
export * from './reviewTesting';

// Before each test of the file that imports this module: vitest loads it again for every test file.
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  // jsdom doesn't scroll.
  window.scrollTo = () => {};
});

// The first page a file shows pays for loading and compiling the page's code, several times what a test's
// own steps take, which pushed the file's first test past its timeout on a loaded machine. Shown once
// before them, it leaves each test only its own work. The first composer of a new comment costs the most
// of what is left, so the page opens one too. A version newer than the one shown, diffed against it and
// marked on the chip, about doubles the wait of a file's first test that shows one, so one comes too.
beforeAll(async () => {
  globalThis.indexedDB = new IDBFactory();
  window.scrollTo = () => {};
  const { instance } = await live([threadMessage(7n, [commentMessage(70n, Author.OWNER, 'About Spec', true)])]);
  selectSpec();
  act(() => screen.getByRole('button', { name: 'Comment' }).click());
  await event(instance, 4n, DocChangedSchema, { change: { case: 'version', value: docVersion(3n, '# Spec v3') } }, 'r1');
  await waitFor(() => expect(versionChip()).toHaveClass('new'));
  cleanup();
});

// From a shit that takes edits, as a cached review resumes with the events since only from one.
export const snapshot = (over: { unavailable?: { reason: string }; agentWarning?: string; staysOpen?: boolean; unreadEdits?: { count: number } } = {}) => ({
  state: {
    case: 'snapshot' as const,
    value: { revision: 3n, docPath: 'docs/specs/spec.md', doc: docVersion(2n, '# Spec v2'), takesEdits: true, ...over },
  },
});

// The review page of r1 on a browser paired with an instance the test plays: each attempt to connect
// waits for the test to accept it, or to call the instance unreachable. The browser router shares the
// window's history, as the app's does. The page says the instance can't be reached as soon as it starts
// trying, unless offlineAfterMs says otherwise. It asks for the events a command's reply says the review
// missed only in the tests that set catchUpMs. as is what the browser kept of the instance, when a test is about
// that.
export async function start(
  cached?: CachedReview,
  path = '/r/r1',
  shown?: DocVersion,
  browser?: Awaited<ReturnType<typeof newPeers>>,
  router: 'memory' | 'browser' = 'memory',
  offlineAfterMs = 0,
  retryMs = 0,
  catchUpMs = 3_600_000,
  as?: { id: string; guest: boolean },
) {
  const peers = browser ?? (await newPeers());
  if (cached) {
    const cache = await ReviewCache.open(peers.pub);
    await cache.put(cached);
    if (shown) await cache.markShown(cached.review, shown);
    cache.close();
  }
  const attempts: ((t: Transport | Error) => void)[] = [];
  let wake = () => {};
  const open = () =>
    new Promise<Transport>((resolve, reject) => {
      attempts.push((t) => (t instanceof Error ? reject(t) : resolve(t)));
      wake();
    });
  const attempting = async () => {
    while (attempts.length === 0) await new Promise<void>((resolve) => (wake = resolve));
  };
  const next = async () => {
    await attempting();
    return attempts.shift()!;
  };
  const page = located(
    <Shell>
      <ReviewPage review="r1" access={{ id: 'i1', key: peers.dev, instanceKey: peers.pub, open, retryMs, offlineAfterMs, catchUpMs, ...as }} />
    </Shell>,
  );
  if (router === 'browser') window.history.pushState(null, '', path);
  const { unmount } = render(router === 'browser' ? <BrowserRouter>{page}</BrowserRouter> : <MemoryRouter initialEntries={[path]}>{page}</MemoryRouter>);
  return {
    peers,
    unmount,
    // Resolves once the page is trying to connect, leaving the attempt to the test.
    attempting,
    // Accepts the next attempt as an instance speaking version, and returns the instance's session.
    async accept(version = PROTOCOL_VERSION): Promise<Session> {
      const settle = await next();
      const [deviceEnd, instanceEnd] = pipe();
      settle(deviceEnd);
      return (await respond(instanceEnd, peers.key, await generateECDHKey(), version)).session;
    },
    async unreachable() {
      (await next())(new Error('connection refused'));
    },
    // The relay closes the next attempt, once its handshake is sent, with the offline code.
    async offline() {
      const settle = await next();
      const [deviceEnd, relay] = pipe();
      settle(deviceEnd);
      await relay.receive();
      relayOffline(relay);
    },
    // The instance answers the next attempt that it hasn't paired this browser.
    async notPaired() {
      const settle = await next();
      const [deviceEnd, instanceEnd] = pipe();
      settle(deviceEnd);
      await answerNotPaired(instanceEnd, peers.key);
    },
    // The next attempt's connection drops once its handshake is sent, before any answer.
    async dropped() {
      const settle = await next();
      const [deviceEnd, instanceEnd] = pipe();
      settle(deviceEnd);
      await instanceEnd.receive();
      instanceEnd.close();
    },
    // The relay refuses the next attempt for going over one of its limits.
    async limited() {
      const settle = await next();
      const [deviceEnd, relay] = pipe();
      settle(deviceEnd);
      relayLimited(relay);
    },
  };
}

// Answers the instance's next request, which must subscribe to r1, and returns its since_revision.
export async function subscribe(instance: Session, value: MessageInitShape<typeof SubscribeReviewResponseSchema>) {
  const { request } = await nextRequest(instance);
  expect(request.method).toBe('SubscribeReview');
  const params = anyUnpack(request.params!, SubscribeReviewRequestSchema)!;
  await answer(instance, request.id, SubscribeReviewResponseSchema, value);
  return params.sinceRevision;
}

type Over = { ended?: boolean; staysOpen?: boolean; takesEdits?: boolean; listening?: boolean; agentName?: string; bounds?: { comment: number; quote: number } };

export const withThreads = (threads: ThreadInit[], over: Over = {}) => ({
  state: {
    case: 'snapshot' as const,
    value: {
      revision: 3n,
      docPath: 'docs/specs/spec.md',
      doc: { ...docVersion(2n, '# Spec v2'), placements: threads.map((t) => t.placement) },
      threads,
      ...over,
    },
  },
});

// The page of r1, live with threads, its frame ready.
export async function live(threads: ThreadInit[] = [], over: Over = {}, router?: 'browser', catchUpMs?: number) {
  const page = await start(undefined, undefined, undefined, undefined, router, undefined, undefined, catchUpMs);
  const instance = await page.accept();
  await subscribe(instance, withThreads(threads, over));
  await screen.findByText('spec.md');
  return { page, instance, posted: frameReady() };
}

// The instance acknowledges the delivery of request with a result or an error.
export async function acknowledge<O extends DescMessage>(
  instance: Session,
  { request, delivery }: Awaited<ReturnType<typeof nextRequest>>,
  outcome: { schema: O; value: MessageInitShape<O> } | { code: ErrorCode; message: string },
) {
  const res = create(ResponseSchema, {
    id: request.id,
    outcome: 'schema' in outcome ? { case: 'result', value: anyPack(outcome.schema, create(outcome.schema, outcome.value)) } : { case: 'error', value: outcome },
  });
  await instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: delivery!, reply: anyPack(ResponseSchema, res) }));
}

// The next request of method, answering the subscription meanwhile, if it comes first.
export async function nextOf(instance: Session, method: string) {
  for (;;) {
    const next = await nextRequest(instance);
    if (next.request.method === method) return next;
    expect(next.request.method).toBe('SubscribeReview');
    await answer(instance, next.request.id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 3n, events: [] } } });
  }
}
