// @vitest-environment node
import 'fake-indexeddb/auto';

import { create } from '@bufbuild/protobuf';
import { anyPack } from '@bufbuild/protobuf/wkt';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, expect, it } from 'vitest';

import { newPeers, nextRequest, setup } from '../api/testing';
import { reportRenderProblem } from '../api/threads';
import type { Session } from '../channel/session';
import { ResponseSchema } from '../protogen/shit/app/v1/envelope_pb';
import { ReportRenderProblemResponseSchema } from '../protogen/shit/app/v1/thread_pb';
import { DeliveryAckSchema } from '../protogen/shit/channel/v1/channel_pb';
import { RenderReports } from './renderReports';
import { ReviewCache, type ReportedThreads } from './reviewCache';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

const anchor = { version: 3n, start: 0, end: 20, quote: '```mermaid\ngraph\n```' };

// Acknowledges the instance's next request, a ReportRenderProblem, with the thread the report opened or
// was added to.
async function answer(instance: Session, thread: bigint, opened: boolean) {
  const { request, delivery } = await nextRequest(instance);
  expect(request.method).toBe('ReportRenderProblem');
  const result = anyPack(ReportRenderProblemResponseSchema, create(ReportRenderProblemResponseSchema, { thread, comment: 9n, opened, revision: 5n }));
  const res = create(ResponseSchema, { id: request.id, outcome: { case: 'result', value: result } });
  await instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: delivery!, reply: anyPack(ResponseSchema, res) }));
}

// A cache holding review r1, on the version the anchor is on.
async function cached(peers: Awaited<ReturnType<typeof newPeers>>): Promise<ReviewCache> {
  const cache = await ReviewCache.open(peers.pub);
  await cache.put({
    review: 'r1',
    revision: 4n,
    docPath: 'docs/spec.md',
    doc: { number: 3n, hash: 'hash3', recordedAt: new Date('2026-12-08T10:00:00Z'), content: anchor.quote, placements: [] },
    listening: true,
    ended: false,
    threads: [],
    others: [],
    openedAt: 0,
  });
  return cache;
}

it('keeps a report pending until answered, then the thread it answered with, opened by it or not', async () => {
  const peers = await newPeers();
  const { client, connect } = await setup(peers);
  const cache = await cached(peers);
  const reports = new RenderReports(client, cache);
  const instance = await connect();

  const next = () => new Promise<void>((resolve) => reports.subscribe(resolve));
  let recorded = next();
  const opened = reportRenderProblem(client, 'r1', anchor, 'mermaid', 'Parse error');
  await recorded;
  expect(reports.pending('r1')).toEqual([anchor]);
  expect(reports.pending('r2')).toEqual([]);
  recorded = next();
  await answer(instance, 5n, true);
  await opened;
  await recorded;
  expect(reports.pending('r1')).toEqual([]);
  expect(await reports.reported('r1')).toEqual({ '5': { version: 3n, opened: true } });

  // Added to a thread another device's report opened.
  const added = reportRenderProblem(client, 'r1', anchor, 'mermaid', 'Parse error');
  await next();
  recorded = next();
  await answer(instance, 6n, false);
  await added;
  await recorded;
  expect(await reports.reported('r1')).toEqual({ '5': { version: 3n, opened: true }, '6': { version: 3n, opened: false } });

  await reports.disown('r1', 5n);
  expect(await reports.reported('r1')).toEqual({ '5': { version: 3n, opened: false }, '6': { version: 3n, opened: false } });
  reports.close();
});

it('records the thread before the outbox forgets the report, so a reload right then shows the block as sent', async () => {
  const peers = await newPeers();
  const { client, connect } = await setup(peers);
  const cache = await cached(peers);
  const reports = new RenderReports(client, cache);
  const instance = await connect();

  // What a page reloaded the moment the outbox forgets the report reads.
  const atReload = new Promise<ReportedThreads>((resolve) =>
    client.outbox.subscribe((_, state) => state === 'acknowledged' && resolve(cache.reported('r1'))),
  );
  void reportRenderProblem(client, 'r1', anchor, 'mermaid', 'Parse error');
  await answer(instance, 5n, true);
  expect(await atReload).toEqual({ '5': { version: 3n, opened: true } });
  reports.close();
});
