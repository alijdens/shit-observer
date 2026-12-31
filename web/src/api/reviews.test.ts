// @vitest-environment node
import 'fake-indexeddb/auto';

import { create, type DescMessage, type MessageInitShape } from '@bufbuild/protobuf';
import { anyPack, anyUnpack, StringValueSchema, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';

import type { Session } from '../channel/session';
import { AccessAnswered_Answer, AccessAnsweredSchema } from '../protogen/shit/app/v1/access_pb';
import { UnreadEditsChangedSchema } from '../protogen/shit/app/v1/edit_pb';
import { ErrorCode, EventSchema, ResponseSchema } from '../protogen/shit/app/v1/envelope_pb';
import {
  DocChangedSchema,
  FileChangedSchema,
  GetDocVersionRequestSchema,
  GetDocVersionResponseSchema,
  GetFileVersionRequestSchema,
  GetFileVersionResponseSchema,
  ListDocVersionsResponseSchema,
  ListFileVersionsRequestSchema,
  ListFileVersionsResponseSchema,
  ListeningChangedSchema,
  ReviewDeletedSchema,
  ReviewConnectedSchema,
  ReviewEndedSchema,
  SubscribeReviewRequestSchema,
  SubscribeReviewResponseSchema,
  UnsubscribeReviewRequestSchema,
  UnsubscribeReviewResponseSchema,
} from '../protogen/shit/app/v1/review_pb';
import {
  Author,
  CommentAddedSchema,
  CommentPickedUpSchema,
  FileThreadCreatedSchema,
  ThreadCreatedSchema,
  ThreadKind,
  ThreadUpdatedSchema,
} from '../protogen/shit/app/v1/thread_pb';
import { getDocVersion, getFileVersion, listDocVersions, listFileVersions, subscribeReview, type ReviewEvent } from './reviews';
import { answer, answerNewer, event, nextRequest, setup } from './testing';
import { PlacementState } from './threads';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

const recordedAt = new Date('2026-12-06T10:00:00Z');
const version = (number: bigint, content: string) => ({
  info: { number, hash: `hash${number}`, recordedAt: timestampFromDate(recordedAt) },
  content: new TextEncoder().encode(content),
  placements: [{ thread: 7n, version: number, state: PlacementState.MOVED, start: 2n, end: 6n }],
});
const wantVersion = (number: bigint, content: string) => ({
  number,
  hash: `hash${number}`,
  recordedAt,
  content,
  placements: [{ thread: 7n, version: number, state: PlacementState.MOVED, start: 2, end: 6 }],
});
const createdAt = new Date('2026-12-06T10:01:00Z');
const ownerComment = {
  id: 3n,
  thread: 7n,
  author: Author.OWNER,
  text: 'Why <b>Redis</b>?',
  createdAt: timestampFromDate(createdAt),
  pickedUp: true,
};
const wantOwnerComment = { id: 3n, thread: 7n, author: 'owner', text: 'Why <b>Redis</b>?', createdAt, pickedUp: true };
const threadMessage = (resolved: boolean) => ({
  id: 7n,
  kind: ThreadKind.COMMENT,
  anchor: { version: 1n, start: 4n, end: 13n, quote: '**Redis**' },
  placement: { thread: 7n, version: 2n, state: PlacementState.MOVED, start: 2n, end: 6n },
  createdAt: timestampFromDate(createdAt),
  comments: [ownerComment],
  ...(resolved ? { resolvedBy: Author.AGENT, resolvedAt: timestampFromDate(recordedAt) } : {}),
});
const wantThread = (resolved: boolean) => ({
  id: 7n,
  kind: 'comment',
  anchor: { version: 1n, start: 4, end: 13, quote: '**Redis**' },
  placement: { thread: 7n, version: 2n, state: PlacementState.MOVED, start: 2, end: 6 },
  createdAt,
  comments: [wantOwnerComment],
  ...(resolved ? { resolved: { by: 'agent', at: recordedAt } } : {}),
});

// Answers the instance's next request, a SubscribeReview, with response, after sending it the events
// before; returns the request.
async function answerSubscribe(
  instance: Session,
  response: MessageInitShape<typeof SubscribeReviewResponseSchema>,
  before: (() => Promise<void>)[] = [],
) {
  const { request, delivery } = await nextRequest(instance);
  for (const send of before) await send();
  await answer(instance, request.id, SubscribeReviewResponseSchema, response);
  return { request, delivery };
}

// Collects a subscription's events.
function collect() {
  const events: ReviewEvent[] = [];
  return { events, listener: (e: ReviewEvent) => events.push(e) };
}

// Waits until the client handled what the instance sent so far: messages are handled in order.
async function flush(client: Awaited<ReturnType<typeof setup>>['client'], instance: Session) {
  const listed = listDocVersions(client, 'flush');
  const { request } = await nextRequest(instance);
  await answer(instance, request.id, ListDocVersionsResponseSchema, {});
  await listed;
}

describe('subscribeReview', () => {
  it('asks as a query and resolves with the snapshot', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const subscribed = subscribeReview(client, 'r1');
    const { request, delivery } = await answerSubscribe(instance, {
      state: {
        case: 'snapshot',
        value: {
          revision: 4n,
          docPath: 'docs/spec.md',
          doc: version(2n, '# Ñandú'),
          unavailable: { reason: 'docs/spec.md: missing' },
          listening: true,
          staysOpen: true,
          // What an instance sends is untrusted: the name comes out on one line and cut.
          agentName: `Claude\n${'x'.repeat(40)}`,
          threads: [threadMessage(false), { ...threadMessage(true), id: 8n }],
          bounds: { comment: 20000, quote: 4000 },
          takesEdits: true,
          unreadEdits: { count: 2, told: true },
          takesShares: true,
          sharing: { guest: true, shared: true, ownerName: 'Sam\nSmith', sendsOnArrival: true },
        },
      },
    });
    expect(delivery).toBeUndefined();
    expect(request.method).toBe('SubscribeReview');
    const params = anyUnpack(request.params!, SubscribeReviewRequestSchema)!;
    expect(params.review).toBe('r1');
    expect(params.sinceRevision).toBeUndefined();
    const sub = await subscribed;
    expect(sub.snapshot).toEqual({
      revision: 4n,
      docPath: 'docs/spec.md',
      doc: wantVersion(2n, '# Ñandú'),
      unavailable: 'docs/spec.md: missing',
      listening: true,
      ended: false,
      staysOpen: true,
      agentName: `Claude ${'x'.repeat(25)}`,
      threads: [wantThread(false), { ...wantThread(true), id: 8n }],
      bounds: { comment: 20000, quote: 4000 },
      takesEdits: true,
      unreadEdits: { count: 2, told: true },
      takesShares: true,
      sharing: { guest: true, shared: true, asksOwner: false, sendsOnArrival: true, ownerName: 'Sam Smith' },
      files: [],
      passages: [],
    });
    expect(sub.events).toEqual([]);
    expect(sub.revision).toBe(4n);
  });

  it('resumes from a revision with the events missed', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const subscribed = subscribeReview(client, 'r1', 3n);
    const ev = <O extends DescMessage>(revision: bigint, schema: O, value: MessageInitShape<O>) =>
      create(EventSchema, { scope: { kind: { case: 'review', value: 'r1' } }, revision, payload: anyPack(schema, create(schema, value)) });
    const { request } = await answerSubscribe(instance, {
      state: {
        case: 'events',
        value: {
          revision: 8n,
          events: [
            ev(4n, ListeningChangedSchema, { listening: true }),
            ev(5n, StringValueSchema, { value: 'a thread event' }),
            ev(6n, ReviewEndedSchema, {}),
            ev(7n, ReviewConnectedSchema, {}),
            ev(8n, DocChangedSchema, { change: { case: 'version', value: version(5n, '# v5') } }),
          ],
        },
      },
    });
    expect(anyUnpack(request.params!, SubscribeReviewRequestSchema)!.sinceRevision).toBe(3n);
    const sub = await subscribed;
    expect(sub.snapshot).toBeUndefined();
    expect(sub.events).toMatchObject([
      { revision: 4n, kind: 'listeningChanged', listening: true },
      { revision: 5n, kind: 'other' },
      { revision: 6n, kind: 'reviewEnded' },
      { revision: 7n, kind: 'reviewConnected' },
      { revision: 8n, kind: 'docChanged', doc: wantVersion(5n, '# v5') },
    ]);
    expect(sub.revision).toBe(8n);
  });

  it('delivers each later event once, in order, from when it listens', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const subscribed = subscribeReview(client, 'r1');
    // Events sent before the answer: those it covers are dropped, the rest follow it.
    await answerSubscribe(instance, { state: { case: 'snapshot', value: { revision: 2n } } }, [
      () => event(instance, 2n, ListeningChangedSchema, { listening: true }),
      () => event(instance, 3n, ListeningChangedSchema, { listening: false }),
    ]);
    const sub = await subscribed;
    expect(sub.events).toMatchObject([{ revision: 3n, kind: 'listeningChanged', listening: false }]);

    await event(instance, 4n, DocChangedSchema, { change: { case: 'unavailable', value: { reason: 'docs/spec.md: missing' } } });
    await event(instance, 4n, DocChangedSchema, { change: { case: 'unavailable', value: { reason: 'resent' } } });
    await event(instance, 1n, ReviewDeletedSchema, {}, 'r2');
    await flush(client, instance);
    const { events, listener } = collect();
    sub.listen(listener);
    await event(instance, 5n, DocChangedSchema, { change: { case: 'version', value: version(3n, '# v3') } });
    await event(instance, 5n, ReviewDeletedSchema, {});
    await flush(client, instance);
    expect(events).toEqual([
      { revision: 4n, kind: 'docUnavailable', reason: 'docs/spec.md: missing' },
      { revision: 5n, kind: 'docChanged', doc: wantVersion(3n, '# v3') },
      { revision: 5n, kind: 'reviewDeleted' },
    ]);
    expect(sub.revision).toBe(5n);
  });

  it('delivers thread events as theirs', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const subscribed = subscribeReview(client, 'r1');
    await answerSubscribe(instance, { state: { case: 'snapshot', value: { revision: 0n } } });
    const sub = await subscribed;
    const { events, listener } = collect();
    sub.listen(listener);
    await event(instance, 1n, ThreadCreatedSchema, { thread: threadMessage(false) });
    await event(instance, 2n, CommentAddedSchema, { comment: ownerComment });
    await event(instance, 3n, CommentPickedUpSchema, { comments: [3n, 4n] });
    await event(instance, 4n, ThreadUpdatedSchema, { thread: 7n, resolvedBy: Author.AGENT, resolvedAt: timestampFromDate(recordedAt) });
    await event(instance, 5n, ThreadUpdatedSchema, { thread: 7n });
    await flush(client, instance);
    expect(events).toStrictEqual([
      { revision: 1n, kind: 'threadCreated', thread: wantThread(false) },
      { revision: 2n, kind: 'commentAdded', comment: wantOwnerComment },
      { revision: 3n, kind: 'commentPickedUp', comments: [3n, 4n], threads: [] },
      { revision: 4n, kind: 'threadUpdated', thread: 7n, resolved: { by: 'agent', at: recordedAt } },
      { revision: 5n, kind: 'threadUpdated', thread: 7n },
    ]);
  });

  it('delivers another file’s changes and threads as its own, never as the shared doc’s', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const subscribed = subscribeReview(client, 'r1');
    const plan = { path: 'docs/plan.md', version: version(2n, '').info, threads: [threadMessage(false)] };
    await answerSubscribe(instance, { state: { case: 'snapshot', value: { revision: 0n, files: [plan, { path: 'main.go', unavailable: { reason: 'main.go: missing' } }] } } });
    const sub = await subscribed;
    expect(sub.snapshot!.threads).toEqual([]);
    expect(sub.snapshot!.files).toEqual([
      { path: 'docs/plan.md', version: { number: 2n, hash: 'hash2', recordedAt }, threads: [wantThread(false)] },
      { path: 'main.go', unavailable: 'main.go: missing', threads: [] },
    ]);
    const { events, listener } = collect();
    sub.listen(listener);
    await event(instance, 1n, FileChangedSchema, { path: 'docs/plan.md', change: { case: 'version', value: version(3n, '# Plan') } });
    await event(instance, 2n, FileChangedSchema, { path: 'docs/plan.md', change: { case: 'unavailable', value: { reason: 'docs/plan.md: missing' } } });
    await event(instance, 3n, FileThreadCreatedSchema, { path: 'docs/plan.md', thread: threadMessage(false) });
    await flush(client, instance);
    expect(events).toStrictEqual([
      { revision: 1n, kind: 'fileChanged', path: 'docs/plan.md', doc: wantVersion(3n, '# Plan') },
      { revision: 2n, kind: 'fileUnavailable', path: 'docs/plan.md', reason: 'docs/plan.md: missing' },
      { revision: 3n, kind: 'fileThreadCreated', path: 'docs/plan.md', thread: wantThread(false) },
    ]);
  });

  it('delivers every file’s passages with the snapshot, a new version and the comment that made them', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const subscribed = subscribeReview(client, 'r1');
    const passage = (id: bigint, version: bigint) => ({ id, version, state: PlacementState.EDITED, start: 2n, end: 6n });
    const want = (id: bigint, version: bigint) => ({ id, version, state: PlacementState.EDITED, start: 2, end: 6 });
    const lost = { id: 3n, version: 2n, state: PlacementState.DETACHED, lostAt: 0n };
    await answerSubscribe(instance, {
      state: {
        case: 'snapshot',
        value: {
          revision: 0n,
          doc: { ...version(1n, '# v1'), passages: [passage(1n, 1n)] },
          files: [{ path: 'docs/plan.md', version: version(2n, '').info, passages: [passage(2n, 2n), lost] }],
        },
      },
    });
    const sub = await subscribed;
    expect(sub.snapshot!.passages).toStrictEqual([
      want(1n, 1n),
      { ...want(2n, 2n), path: 'docs/plan.md' },
      { id: 3n, version: 2n, state: PlacementState.DETACHED, start: 0, end: 0, at: 0, path: 'docs/plan.md' },
    ]);
    const { events, listener } = collect();
    sub.listen(listener);
    const changed = (n: bigint) => ({ case: 'version' as const, value: { ...version(n, ''), passages: [passage(1n, n)] } });
    await event(instance, 1n, DocChangedSchema, { change: changed(3n) });
    await event(instance, 2n, FileChangedSchema, { path: 'docs/plan.md', change: changed(4n) });
    await event(instance, 3n, ThreadCreatedSchema, { thread: threadMessage(false), passages: [passage(4n, 3n)] });
    await event(instance, 4n, FileThreadCreatedSchema, { path: 'docs/plan.md', thread: threadMessage(false), passages: [passage(5n, 4n)] });
    await event(instance, 5n, CommentAddedSchema, { comment: ownerComment, passages: [passage(6n, 3n), passage(7n, 3n)] });
    await flush(client, instance);
    expect(events).toStrictEqual([
      { revision: 1n, kind: 'docChanged', doc: wantVersion(3n, ''), passages: [want(1n, 3n)] },
      { revision: 2n, kind: 'fileChanged', path: 'docs/plan.md', doc: wantVersion(4n, ''), passages: [want(1n, 4n)] },
      { revision: 3n, kind: 'threadCreated', thread: wantThread(false), passages: [want(4n, 3n)] },
      { revision: 4n, kind: 'fileThreadCreated', path: 'docs/plan.md', thread: wantThread(false), passages: [want(5n, 4n)] },
      { revision: 5n, kind: 'commentAdded', comment: wantOwnerComment, passages: [want(6n, 3n), want(7n, 3n)] },
    ]);
  });

  it('delivers the unread edits as they change, and the edit conflicts the agent picked up', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const subscribed = subscribeReview(client, 'r1');
    await answerSubscribe(instance, { state: { case: 'snapshot', value: { revision: 0n, unreadEdits: { count: 0, told: true } } } });
    const sub = await subscribed;
    expect(sub.snapshot).toMatchObject({ takesEdits: false, unreadEdits: undefined });
    const { events, listener } = collect();
    sub.listen(listener);
    await event(instance, 1n, UnreadEditsChangedSchema, { edits: { count: 2 } });
    await event(instance, 2n, UnreadEditsChangedSchema, { edits: { count: 2, told: true } });
    await event(instance, 3n, CommentPickedUpSchema, { comments: [3n], threads: [8n] });
    await event(instance, 4n, UnreadEditsChangedSchema, {});
    await flush(client, instance);
    expect(events).toStrictEqual([
      { revision: 1n, kind: 'unreadEditsChanged', edits: { count: 2, told: false } },
      { revision: 2n, kind: 'unreadEditsChanged', edits: { count: 2, told: true } },
      { revision: 3n, kind: 'commentPickedUp', comments: [3n], threads: [8n] },
      { revision: 4n, kind: 'unreadEditsChanged' },
    ]);
  });

  it('delivers the answers to access requests', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const subscribed = subscribeReview(client, 'r1');
    await answerSubscribe(instance, { state: { case: 'snapshot', value: { revision: 0n } } });
    const sub = await subscribed;
    const { events, listener } = collect();
    sub.listen(listener);
    await event(instance, 1n, AccessAnsweredSchema, { id: 'a1', number: 3, path: '.env', answer: AccessAnswered_Answer.APPROVED });
    await event(instance, 2n, AccessAnsweredSchema, { id: 'a2', number: 4, path: '~/x.md', answer: AccessAnswered_Answer.EXPIRED });
    await flush(client, instance);
    expect(events).toStrictEqual([
      { revision: 1n, kind: 'accessAnswered', id: 'a1', number: 3, path: '.env', answer: 'approved' },
      { revision: 2n, kind: 'accessAnswered', id: 'a2', number: 4, path: '~/x.md', answer: 'expired' },
    ]);
  });

  it('unsubscribes on close', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const subscribed = subscribeReview(client, 'r1');
    await answerSubscribe(instance, { state: { case: 'snapshot', value: { revision: 0n } } });
    const sub = await subscribed;
    const { events, listener } = collect();
    sub.listen(listener);

    const closed = sub.close();
    const { request } = await nextRequest(instance);
    expect(request.method).toBe('UnsubscribeReview');
    expect(anyUnpack(request.params!, UnsubscribeReviewRequestSchema)!.review).toBe('r1');
    await answer(instance, request.id, UnsubscribeReviewResponseSchema, {});
    await closed;
    await event(instance, 1n, ReviewEndedSchema, {});
    await flush(client, instance);
    expect(events).toEqual([]);
  });

  it('resolves for an answer it doesn’t know, as a newer shit may give, saying so and following nothing', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const subscribed = subscribeReview(client, 'r1');
    const { request } = await nextRequest(instance);
    await answerNewer(instance, request.id, SubscribeReviewResponseSchema);
    const sub = await subscribed;
    expect(sub.newer).toBe(true);
    expect(sub.snapshot).toBeUndefined();
    expect(sub.events).toEqual([]);
    const { events, listener } = collect();
    sub.listen(listener);
    await event(instance, 1n, ReviewEndedSchema, {});
    await flush(client, instance);
    expect(events).toEqual([]);
  });

  it('rejects with the error of an unknown review', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const subscribed = subscribeReview(client, 'r1');
    subscribed.catch(() => {});
    const { request } = await nextRequest(instance);
    await instance.send(
      ResponseSchema,
      create(ResponseSchema, { id: request.id, outcome: { case: 'error', value: { code: ErrorCode.NOT_FOUND, message: 'no review "r1"' } } }),
    );
    await expect(subscribed).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });
});

describe('doc versions', () => {
  it('lists them', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const listed = listDocVersions(client, 'r1');
    const { request } = await nextRequest(instance);
    expect(request.method).toBe('ListDocVersions');
    await answer(instance, request.id, ListDocVersionsResponseSchema, { versions: [version(1n, '').info, version(2n, '').info] });
    expect(await listed).toEqual([
      { number: 1n, hash: 'hash1', recordedAt },
      { number: 2n, hash: 'hash2', recordedAt },
    ]);
  });

  it('say the owner’s are theirs, with the browser they saved from', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const listed = listDocVersions(client, 'r1');
    const { request } = await nextRequest(instance);
    const chrome = { id: 'b1', description: 'Chrome on Android' };
    await answer(instance, request.id, ListDocVersionsResponseSchema, {
      versions: [version(1n, '').info, { ...version(2n, '').info, author: Author.OWNER, device: chrome }],
    });
    expect(await listed).toEqual([
      { number: 1n, hash: 'hash1', recordedAt },
      { number: 2n, hash: 'hash2', recordedAt, author: { by: 'owner', device: chrome } },
    ]);
  });

  it('gets one', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const got = getDocVersion(client, 'r1', 2n);
    const { request } = await nextRequest(instance);
    expect(request.method).toBe('GetDocVersion');
    expect(anyUnpack(request.params!, GetDocVersionRequestSchema)).toMatchObject({ review: 'r1', version: 2n });
    await answer(instance, request.id, GetDocVersionResponseSchema, { version: version(2n, '# v2') });
    expect(await got).toEqual(wantVersion(2n, '# v2'));
  });

  it('lists and gets another file’s by its path', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const listed = listFileVersions(client, 'r1', 'docs/plan.md');
    let { request } = await nextRequest(instance);
    expect(request.method).toBe('ListFileVersions');
    expect(anyUnpack(request.params!, ListFileVersionsRequestSchema)).toMatchObject({ review: 'r1', path: 'docs/plan.md' });
    await answer(instance, request.id, ListFileVersionsResponseSchema, { versions: [version(2n, '').info] });
    expect(await listed).toEqual([{ number: 2n, hash: 'hash2', recordedAt }]);

    const got = getFileVersion(client, 'r1', 'docs/plan.md', 2n);
    ({ request } = await nextRequest(instance));
    expect(request.method).toBe('GetFileVersion');
    expect(anyUnpack(request.params!, GetFileVersionRequestSchema)).toMatchObject({ review: 'r1', path: 'docs/plan.md', version: 2n });
    await answer(instance, request.id, GetFileVersionResponseSchema, { version: version(2n, '# Plan') });
    expect(await got).toEqual(wantVersion(2n, '# Plan'));
  });
});
