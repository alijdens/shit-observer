// @vitest-environment node
import 'fake-indexeddb/auto';

import { create } from '@bufbuild/protobuf';
import { anyPack } from '@bufbuild/protobuf/wkt';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, expect, it } from 'vitest';

import { newPeers, nextRequest, setup } from '../api/testing';
import { createThread } from '../api/threads';
import { ResponseSchema } from '../protogen/shit/app/v1/envelope_pb';
import { CreateThreadResponseSchema } from '../protogen/shit/app/v1/thread_pb';
import { DeliveryAckSchema } from '../protogen/shit/channel/v1/channel_pb';
import { ReviewCache } from './reviewCache';
import { SentComments } from './sentComments';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

it('lists a comment another tab sent, leaving what came before it to the tab that sent it', async () => {
  const peers = await newPeers();
  const tab = await setup(peers);
  const cache = await ReviewCache.open(peers.pub);
  await cache.put({
    review: 'r1',
    revision: 4n,
    docPath: 'docs/spec.md',
    doc: { number: 3n, hash: 'hash3', recordedAt: new Date('2026-12-06T10:00:00Z'), content: '# Spec', placements: [] },
    listening: true,
    ended: false,
    threads: [],
    others: [],
    openedAt: 0,
  });
  const sent = new SentComments(tab.client, cache);
  const told = new Promise<void>((resolve) => sent.subscribe(resolve));

  const otherTab = await setup(peers);
  void createThread(otherTab.client, 'r1', { version: 3n, start: 2, end: 6, quote: 'Spec' }, 'From the other tab').catch(() => {});
  await told;
  expect(await sent.pending('r1')).toMatchObject([{ comment: { text: 'From the other tab' }, after: undefined }]);
  expect(await cache.sentAfter('r1')).toEqual({});
});

it('answers an acknowledged comment as soon as the client stops counting it as pending', async () => {
  const { client, connect, peers } = await setup();
  const instance = await connect();
  const sent = new SentComments(client, await ReviewCache.open(peers.pub));
  const seen = new Promise<{ pending: unknown[]; answered: unknown[] }>((resolve) =>
    client.onCommand((c) => {
      if (c.response) resolve({ pending: client.pendingCommands(), answered: sent.answeredFor('r1') });
    }),
  );

  void createThread(client, 'r1', { version: 3n, start: 2, end: 6, quote: 'Spec' }, 'Why?');
  const { request, delivery } = await nextRequest(instance);
  const res = create(ResponseSchema, {
    id: request.id,
    outcome: { case: 'result', value: anyPack(CreateThreadResponseSchema, create(CreateThreadResponseSchema, { thread: 7n, comment: 1n, revision: 4n })) },
  });
  await instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: delivery!, reply: anyPack(ResponseSchema, res) }));

  expect(await seen).toMatchObject({ pending: [], answered: [{ delivery, thread: 7n, id: 1n, comment: { text: 'Why?' } }] });
});
