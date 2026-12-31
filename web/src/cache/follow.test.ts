// @vitest-environment node
import 'fake-indexeddb/auto';

import { create, type DescMessage, type MessageInitShape } from '@bufbuild/protobuf';
import { anyPack, anyUnpack, StringValueSchema, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { command, RequestError, type Client } from '../api/client';
import { editDoc } from '../api/edits';
import { answer, answerNewer, event, nextRequest, setup } from '../api/testing';
import { PlacementState, reply, resolveThread, thread, threadPlacement, type Thread } from '../api/threads';
import type { Session } from '../channel/session';
import { DeliveryAckSchema } from '../protogen/shit/channel/v1/channel_pb';
import { AccessAnswered_Answer, AccessAnsweredSchema, AccessRequest_Reason } from '../protogen/shit/app/v1/access_pb';
import { EditDocResponseSchema } from '../protogen/shit/app/v1/edit_pb';
import { ErrorCode, EventSchema, ResponseSchema } from '../protogen/shit/app/v1/envelope_pb';
import {
  DocChangedSchema,
  FileChangedSchema,
  ListeningChangedSchema,
  ReviewConnectedSchema,
  ReviewDeletedSchema,
  ReviewEndedSchema,
  SetReviewVisibilityRequestSchema,
  SetReviewVisibilityResponseSchema,
  SubscribeReviewRequestSchema,
  SubscribeReviewResponseSchema,
} from '../protogen/shit/app/v1/review_pb';
import {
  AsksOwnerChangedSchema,
  GuestAnswer,
  GuestAnsweredSchema,
  GuestAskedSchema,
  GuestCommentsSentSchema,
  GuestJoinedSchema,
  GuestRemovedSchema,
  OwnerNameChangedSchema,
  SendsOnArrivalChangedSchema,
  SharingChangedSchema,
} from '../protogen/shit/app/v1/share_pb';
import {
  Author,
  CommentAddedSchema,
  CommentPickedUpSchema,
  CommentSchema,
  FileThreadCreatedSchema,
  ReplyResponseSchema,
  ResolveThreadResponseSchema,
  ThreadCreatedSchema,
  ThreadPlacementSchema,
  ThreadKind,
  ThreadSchema,
  ThreadUpdatedSchema,
} from '../protogen/shit/app/v1/thread_pb';
import { ReviewFollower, update, type FollowOptions, type LiveReview, type ReviewView } from './follow';
import { ReviewCache, type CachedReview } from './reviewCache';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

const recordedAt = new Date('2026-12-06T10:00:00Z');
const versionMessage = (number: bigint, content: string) => ({
  info: { number, hash: `hash${number}`, recordedAt: timestampFromDate(recordedAt) },
  content: new TextEncoder().encode(content),
  placements: [{ thread: 7n, version: number, state: PlacementState.MOVED, start: 2n, end: 6n }],
});
const version = (number: bigint, content: string) => ({
  number,
  hash: `hash${number}`,
  recordedAt,
  content,
  placements: [{ thread: 7n, version: number, state: PlacementState.MOVED, start: 2, end: 6 }],
});

const cached: CachedReview = {
  review: 'r1',
  revision: 4n,
  docPath: 'docs/spec.md',
  doc: version(3n, '# v3'),
  listening: false,
  ended: false,
  staysOpen: true,
  takesEdits: true,
  takesShares: false,
  threads: [],
  files: [],
  passages: [],
  others: [],
  openedAt: 0,
};

const ev = <O extends DescMessage>(revision: bigint, schema: O, value: MessageInitShape<O>) =>
  create(EventSchema, { scope: { kind: { case: 'review', value: 'r1' } }, revision, payload: anyPack(schema, create(schema, value)) });

// A client and the cache of its instance, holding cached when given.
async function start(entry?: CachedReview) {
  const s = await setup();
  const cache = await ReviewCache.open(s.peers.pub, { now: () => 1000 });
  if (entry) await cache.put(entry);
  return { ...s, cache };
}

// For a test of what each live event does, which waits for each: none is held to show with the next.
const ONE_BY_ONE = { groupMs: 0 };

// Records a follower's views, and waits for one.
function viewer() {
  const views: ReviewView[] = [];
  let wake = () => {};
  return {
    views,
    onChange: (v: ReviewView) => {
      views.push(v);
      wake();
    },
    async until(pred: (v: ReviewView) => boolean): Promise<ReviewView> {
      for (;;) {
        const v = views.find(pred);
        if (v) return v;
        await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  };
}

// The instance's next request, which must be a SubscribeReview of r1; returns its id and since_revision.
async function subscribed(instance: Session) {
  const { request } = await nextRequest(instance);
  expect(request.method).toBe('SubscribeReview');
  const params = anyUnpack(request.params!, SubscribeReviewRequestSchema)!;
  expect(params.review).toBe('r1');
  return { id: request.id, since: params.sinceRevision };
}

describe('opening a review', () => {
  it('shows the cached state at once, then resumes from its revision and caches what comes', async () => {
    const { client, connect, cache } = await start(cached);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, ONE_BY_ONE);
    expect(v.views[0]).toEqual({ review: { ...cached, openedAt: 1000 }, docLive: false, threadsLive: false, status: 'opening' });

    const { id, since } = await subscribed(instance);
    expect(since).toBe(4n);
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: {
        case: 'events',
        value: {
          revision: 6n,
          events: [
            ev(5n, ListeningChangedSchema, { listening: true }),
            ev(6n, DocChangedSchema, { change: { case: 'version', value: versionMessage(5n, '# v5') } }),
          ],
        },
      },
    });
    const live = await v.until((view) => view.status === 'live');
    const want = { ...cached, revision: 6n, doc: version(5n, '# v5'), listening: true, openedAt: 1000 };
    expect(live.review).toEqual(want);
    expect(live.docReplaced).toEqual(new Set([3n]));

    await event(instance, 7n, ReviewEndedSchema, {});
    await event(instance, 8n, StringValueSchema, { value: 'an event this browser does not know' });
    await v.until((view) => view.review?.revision === 8n);
    await follower.close();
    const { others, ...stored } = (await cache.get('r1'))!;
    expect(stored).toEqual({ ...want, others: undefined, revision: 8n, ended: true });
    expect(others.map((a) => anyUnpack(a, StringValueSchema)!.value)).toEqual(['an event this browser does not know']);
  });

  it('keeps the content of each other file’s latest version that comes, which the cache doesn’t, and whether it came live', async () => {
    const { client, connect, cache } = await start(cached);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, ONE_BY_ONE);
    const { id } = await subscribed(instance);
    const plan = (n: bigint, content: string) => ev(n, FileChangedSchema, { path: 'docs/plan.md', change: { case: 'version', value: versionMessage(n, content) } });
    await answer(instance, id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 5n, events: [plan(5n, '# v5')] } } });
    const resumed = await v.until((view) => view.status === 'live');
    expect(resumed.fileDocs).toEqual({ 'docs/plan.md': version(5n, '# v5') });
    expect(resumed.filesLive).toEqual({ 'docs/plan.md': false });

    await event(instance, 6n, FileChangedSchema, { path: 'main.go', change: { case: 'version', value: versionMessage(6n, 'package main') } });
    await event(instance, 7n, FileChangedSchema, { path: 'docs/plan.md', change: { case: 'version', value: versionMessage(7n, '# v7') } });
    await event(instance, 8n, FileChangedSchema, { path: 'main.go', change: { case: 'version', value: versionMessage(8n, 'package app') } });
    const last = await v.until((view) => view.review?.revision === 8n);
    await follower.close();
    expect(last.fileDocs).toEqual({ 'docs/plan.md': version(7n, '# v7'), 'main.go': version(8n, 'package app') });
    expect(last.filesLive).toEqual({ 'docs/plan.md': true, 'main.go': true });
    expect(last.filesReplaced).toEqual(new Set([5n, 6n]));
    expect(last.docLive).toBe(false);
    expect(last.review!.files![0]).not.toHaveProperty('content');
  });

  it('replaces the cached state with a snapshot when the instance no longer has the events since', async () => {
    const { client, connect, cache } = await start({ ...cached, others: [anyPack(StringValueSchema, create(StringValueSchema, { value: 'old' }))] });
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    const { id } = await subscribed(instance);
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: { case: 'snapshot', value: { revision: 40n, docPath: 'docs/moved.md', doc: versionMessage(9n, '# v9'), listening: true } },
    });
    await v.until((view) => view.status === 'live');
    await follower.close();
    expect(await cache.get('r1')).toEqual({
      review: 'r1',
      revision: 40n,
      docPath: 'docs/moved.md',
      doc: version(9n, '# v9'),
      unavailable: undefined,
      listening: true,
      ended: false,
      staysOpen: false,
      takesEdits: false,
      takesShares: false,
      threads: [],
      files: [],
      passages: [],
      others: [],
      openedAt: 1000,
    });
  });

  it('resumes a review cached ended with the events since, which connect it again', async () => {
    const { client, connect, cache } = await start({ ...cached, ended: true });
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    expect(v.views[0].review).toMatchObject({ ended: true, staysOpen: true });
    const { id, since } = await subscribed(instance);
    expect(since).toBe(4n);
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: { case: 'events', value: { revision: 5n, events: [ev(5n, ReviewConnectedSchema, {})] } },
    });
    expect((await v.until((view) => view.status === 'live')).review).toMatchObject({ revision: 5n, ended: false, staysOpen: true });
    await follower.close();
    expect(await cache.get('r1')).toMatchObject({ revision: 5n, ended: false, staysOpen: true });
  });

  it('asks for a snapshot in place of an entry cached without staysOpen, which doesn’t say whether an ended review stays open', async () => {
    const older: CachedReview = { ...cached, ended: true };
    delete older.staysOpen;
    const { client, connect, cache } = await start(older);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    const { id, since } = await subscribed(instance);
    expect(since).toBeUndefined();
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: { case: 'snapshot', value: { revision: 6n, docPath: 'docs/spec.md', doc: versionMessage(3n, '# v3'), ended: true, staysOpen: true } },
    });
    expect((await v.until((view) => view.status === 'live')).review).toMatchObject({ revision: 6n, ended: true, staysOpen: true });
    await follower.close();
  });

  // No event says the shit was upgraded since to one that takes edits.
  it.each([
    ['a shit that took no edits', false],
    ['an app that didn’t know about edits', undefined],
  ])('asks for a snapshot in place of an entry cached from %s', async (_, takesEdits) => {
    const older: CachedReview = { ...cached, takesEdits };
    if (takesEdits === undefined) delete older.takesEdits;
    const { client, connect, cache } = await start(older);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    const { id, since } = await subscribed(instance);
    expect(since).toBeUndefined();
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: {
        case: 'snapshot',
        value: { revision: 6n, docPath: 'docs/spec.md', doc: versionMessage(3n, '# v3'), staysOpen: true, takesEdits: true, unreadEdits: { count: 1 } },
      },
    });
    expect((await v.until((view) => view.status === 'live')).review).toMatchObject({ takesEdits: true, unreadEdits: { count: 1, told: false } });
    await follower.close();
    expect(await cache.get('r1')).toMatchObject({ revision: 6n, takesEdits: true, unreadEdits: { count: 1, told: false } });
  });

  it('caches a review it had nothing of from its snapshot', async () => {
    const { client, connect, cache } = await start();
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    expect(v.views[0]).toEqual({ review: undefined, docLive: false, threadsLive: false, status: 'opening' });
    const { id, since } = await subscribed(instance);
    expect(since).toBeUndefined();
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: { case: 'snapshot', value: { revision: 2n, docPath: 'docs/spec.md', doc: versionMessage(1n, '# v1') } },
    });
    await v.until((view) => view.status === 'live');
    await follower.close();
    expect(await cache.get('r1')).toMatchObject({ revision: 2n, doc: version(1n, '# v1'), openedAt: 1000 });
  });
});

describe('threads', () => {
  const at = timestampFromDate(recordedAt);
  const placed = (thread: bigint, version: bigint, start: bigint) =>
    ({ thread, version, state: PlacementState.UNCHANGED, start, end: start + 2n }) satisfies MessageInitShape<typeof ThreadPlacementSchema>;
  const commentMessage = (id: bigint, thread: bigint, author: Author, pickedUp = false) =>
    ({ id, thread, author, text: `comment ${id}`, createdAt: at, pickedUp }) satisfies MessageInitShape<typeof CommentSchema>;
  const threadMessage = (id: bigint, placement: MessageInitShape<typeof ThreadPlacementSchema>, comments: MessageInitShape<typeof CommentSchema>[]) =>
    ({ id, kind: ThreadKind.COMMENT, anchor: { version: 3n, start: 2n, end: 4n, quote: 'v3' }, placement, createdAt: at, comments }) satisfies MessageInitShape<typeof ThreadSchema>;
  // As the browser decodes them.
  const decoded = (m: MessageInitShape<typeof ThreadSchema>) => thread(create(ThreadSchema, m));
  const placement = (m: MessageInitShape<typeof ThreadPlacementSchema>) => threadPlacement(create(ThreadPlacementSchema, m));

  // Thread 7 on v3, with an owner comment the agent hasn't picked up.
  const t7 = threadMessage(7n, placed(7n, 3n, 2n), [commentMessage(1n, 7n, Author.OWNER)]);
  const withThread: CachedReview = {
    ...cached,
    doc: { ...version(3n, '# v3'), placements: [placement(placed(7n, 3n, 2n))] },
    threads: [decoded(t7)],
  };

  it("caches the snapshot's threads", async () => {
    const { client, connect, cache } = await start();
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    const { id } = await subscribed(instance);
    const doc = { ...versionMessage(3n, '# v3'), placements: [placed(7n, 3n, 2n)] };
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: { case: 'snapshot', value: { revision: 4n, docPath: 'docs/spec.md', doc, staysOpen: true, takesEdits: true, threads: [t7] } },
    });
    await v.until((view) => view.status === 'live');
    await follower.close();
    expect(await cache.get('r1')).toEqual({ ...withThread, openedAt: 1000 });
  });

  it('asks for a snapshot, not the events since, for an entry cached before the app knew a review’s other files', async () => {
    const { client, connect, cache } = await start({ ...withThread, files: undefined });
    const instance = await connect();
    const follower = await ReviewFollower.open(cache, client, 'r1', () => {});
    expect((await subscribed(instance)).since).toBeUndefined();
    await follower.close();
  });

  it('asks for a snapshot, not the events since, for an entry cached without the review’s passages', async () => {
    const { client, connect, cache } = await start({ ...withThread, passages: undefined });
    const instance = await connect();
    const follower = await ReviewFollower.open(cache, client, 'r1', () => {});
    expect((await subscribed(instance)).since).toBeUndefined();
    await follower.close();
  });

  it('keeps every file’s passages, with a new version’s in place of its file’s and a comment’s added on its thread’s file', async () => {
    const PLAN = 'docs/plan.md';
    const passage = (id: bigint, version: bigint) => ({ id, version, state: PlacementState.UNCHANGED, start: 2n, end: 4n });
    const kept = (id: bigint, version: bigint, path?: string) => ({ id, version, state: PlacementState.UNCHANGED, start: 2, end: 4, ...(path && { path }) });
    const t8 = threadMessage(8n, placed(8n, 2n, 0n), [commentMessage(2n, 8n, Author.OWNER)]);
    const { client, connect, cache } = await start();
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, ONE_BY_ONE);
    const { id } = await subscribed(instance);
    const doc = { ...versionMessage(3n, '# v3'), passages: [passage(1n, 3n)] };
    const files = [{ path: PLAN, threads: [t8], passages: [passage(2n, 2n)] }];
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: { case: 'snapshot', value: { revision: 4n, docPath: 'docs/spec.md', doc, threads: [t7], files } },
    });
    expect((await v.until((view) => view.status === 'live')).review!.passages).toEqual([kept(1n, 3n), kept(2n, 2n, PLAN)]);

    const holds = async (revision: bigint, want: unknown[]) => {
      const { review } = await v.until((view) => view.review?.revision === revision);
      expect([...review!.passages!].sort((a, b) => Number(a.id - b.id))).toEqual(want);
    };
    await event(instance, 5n, CommentAddedSchema, { comment: commentMessage(3n, 7n, Author.AGENT), passages: [passage(3n, 3n)] });
    await holds(5n, [kept(1n, 3n), kept(2n, 2n, PLAN), kept(3n, 3n)]);
    await event(instance, 6n, CommentAddedSchema, { comment: commentMessage(4n, 8n, Author.AGENT), passages: [passage(4n, 2n)] });
    await holds(6n, [kept(1n, 3n), kept(2n, 2n, PLAN), kept(3n, 3n), kept(4n, 2n, PLAN)]);
    const t9 = threadMessage(9n, placed(9n, 3n, 0n), [commentMessage(5n, 9n, Author.AGENT)]);
    await event(instance, 7n, ThreadCreatedSchema, { thread: t9, passages: [passage(5n, 3n)] });
    const t10 = threadMessage(10n, placed(10n, 2n, 0n), [commentMessage(6n, 10n, Author.AGENT)]);
    await event(instance, 8n, FileThreadCreatedSchema, { path: PLAN, thread: t10, passages: [passage(6n, 2n)] });
    await holds(8n, [kept(1n, 3n), kept(2n, 2n, PLAN), kept(3n, 3n), kept(4n, 2n, PLAN), kept(5n, 3n), kept(6n, 2n, PLAN)]);
    const v4 = { ...versionMessage(4n, '# v4'), passages: [passage(1n, 4n), passage(3n, 4n), passage(5n, 4n)] };
    await event(instance, 9n, DocChangedSchema, { change: { case: 'version', value: v4 } });
    await holds(9n, [kept(1n, 4n), kept(2n, 2n, PLAN), kept(3n, 4n), kept(4n, 2n, PLAN), kept(5n, 4n), kept(6n, 2n, PLAN)]);
    const v5 = { ...versionMessage(5n, '# Plan'), passages: [passage(2n, 5n), passage(4n, 5n), passage(6n, 5n)] };
    await event(instance, 10n, FileChangedSchema, { path: PLAN, change: { case: 'version', value: v5 } });
    const last = [kept(1n, 4n), kept(2n, 5n, PLAN), kept(3n, 4n), kept(4n, 5n, PLAN), kept(5n, 4n), kept(6n, 5n, PLAN)];
    await holds(10n, last);
    await follower.close();
    expect((await cache.get('r1'))!.passages!.sort((a, b) => Number(a.id - b.id))).toEqual(last);
  });

  it('asks for a snapshot, not the events since, when the cache holds a version author read as unknown', async () => {
    const { client, connect, cache } = await start({ ...withThread, doc: { ...withThread.doc!, author: { by: 'unknown' } } });
    const instance = await connect();
    const follower = await ReviewFollower.open(cache, client, 'r1', () => {});
    expect((await subscribed(instance)).since).toBeUndefined();
    await follower.close();
  });

  // What a newer shit sent and this app read as unknown: the newer app the page asks to reload into
  // reads it again only from a snapshot, as events since the cached revision don't carry it.
  const NEWER = 99;
  it.each([
    ['a thread kind', { ...t7, kind: NEWER as ThreadKind }],
    ['a comment author', { ...t7, comments: [commentMessage(1n, 7n, NEWER as Author)] }],
    ['who resolved a thread', { ...t7, resolvedBy: NEWER as Author, resolvedAt: at }],
  ])('asks for a snapshot, not the events since, when the cache holds %s read as unknown', async (_, newer) => {
    const { client, connect, cache } = await start({ ...withThread, threads: [decoded(newer)] });
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    const { id, since } = await subscribed(instance);
    expect(since).toBeUndefined();
    const doc = { ...versionMessage(3n, '# v3'), placements: [placed(7n, 3n, 2n)] };
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: { case: 'snapshot', value: { revision: 4n, docPath: 'docs/spec.md', doc, threads: [t7] } },
    });
    const live = await v.until((view) => view.status === 'live');
    await follower.close();
    expect(live.review!.threads).toEqual([decoded(t7)]);
  });

  it('takes in thread events as they come, keeping the doc placements of the threads', async () => {
    const { client, connect, cache } = await start(withThread);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, ONE_BY_ONE);
    const { id } = await subscribed(instance);
    await answer(instance, id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n } } });
    await v.until((view) => view.status === 'live');

    const t8 = threadMessage(8n, placed(8n, 3n, 0n), [commentMessage(2n, 8n, Author.OWNER)]);
    await event(instance, 5n, ThreadCreatedSchema, { thread: t8 });
    await event(instance, 6n, CommentAddedSchema, { comment: commentMessage(3n, 7n, Author.AGENT) });
    await event(instance, 7n, CommentPickedUpSchema, { comments: [1n, 2n] });
    await event(instance, 8n, ThreadUpdatedSchema, { thread: 7n, resolvedBy: Author.AGENT, resolvedAt: at });
    const resolvedView = await v.until((view) => view.review?.revision === 8n);
    await event(instance, 9n, ThreadUpdatedSchema, { thread: 99n, resolvedBy: Author.OWNER, resolvedAt: at });
    const ignoredView = await v.until((view) => view.review?.revision === 9n);
    await event(instance, 10n, ThreadUpdatedSchema, { thread: 7n });
    const last = await v.until((view) => view.review?.revision === 10n);
    await follower.close();

    const open = { ...t7, comments: [commentMessage(1n, 7n, Author.OWNER, true), commentMessage(3n, 7n, Author.AGENT)] };
    const other = decoded({ ...t8, comments: [commentMessage(2n, 8n, Author.OWNER, true)] });
    const resolved = [decoded({ ...open, resolvedBy: Author.AGENT, resolvedAt: at }), other];
    expect(resolvedView.review!.threads).toEqual(resolved);
    // One for a thread the review doesn't hold changes none.
    expect(ignoredView.review!.threads).toEqual(resolved);
    const want: CachedReview = {
      ...withThread,
      revision: 10n,
      doc: { ...withThread.doc!, placements: [placement(placed(7n, 3n, 2n)), placement(placed(8n, 3n, 0n))] },
      threads: [decoded(open), other],
      openedAt: 1000,
    };
    expect(last.review).toEqual(want);
    expect(last.review!.threads[0]).not.toHaveProperty('resolved');
    expect(await cache.get('r1')).toEqual(want);
  });

  it('takes in who reads the review as it is on resuming, the owner’s name as it changes, and the guests’ comments sent to the agent', async () => {
    const sharing = { guest: true, shared: true, asksOwner: false, sendsOnArrival: false };
    const guests = (id: bigint) => ({ ...commentMessage(id, 7n, Author.GUEST), guestName: 'Ana', waiting: true });
    const { client, connect, cache } = await start({ ...withThread, threads: [decoded({ ...t7, comments: [guests(1n), guests(2n), commentMessage(3n, 7n, Author.AGENT)] })], sharing: { ...sharing, ownerName: 'Sam' } });
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, ONE_BY_ONE);
    const { id } = await subscribed(instance);
    // Changed while this browser was away, with no event for it.
    await answer(instance, id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n, sharing: { ...sharing, ownerName: 'Samira' } } } });
    expect((await v.until((view) => view.status === 'live')).review!.sharing).toEqual({ ...sharing, ownerName: 'Samira' });

    await event(instance, 5n, OwnerNameChangedSchema, { name: 'Sam' });
    expect((await v.until((view) => view.review?.revision === 5n)).review!.sharing).toEqual({ ...sharing, ownerName: 'Sam' });
    await event(instance, 6n, OwnerNameChangedSchema, {});
    expect((await v.until((view) => view.review?.revision === 6n)).review!.sharing).toEqual(sharing);

    await event(instance, 7n, GuestCommentsSentSchema, { comments: [1n] });
    const sent = await v.until((view) => view.review?.revision === 7n);
    await follower.close();
    const [first, second] = sent.review!.threads[0].comments;
    expect(first).not.toHaveProperty('waiting');
    expect(first.sentAfter).toBe(3n);
    expect(second.waiting).toBe(true);
    expect(await cache.get('r1')).toEqual(sent.review);
  });

  it('learns on resuming that the shit was updated to one that shares, then follows the sharing, telling whenever the link or who is in may have changed', async () => {
    const { client, connect, cache } = await start({ ...withThread, takesShares: undefined });
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, ONE_BY_ONE);
    const { id, since } = await subscribed(instance);
    expect(since).toBe(withThread.revision);
    const sharing = { asksOwner: true };
    await answer(instance, id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n, takesShares: true, sharing } } });
    const resumed = await v.until((view) => view.status === 'live');
    expect(resumed.review).toMatchObject({ takesShares: true, sharing: { guest: false, shared: false, asksOwner: true, sendsOnArrival: false } });
    expect(resumed.shareNews).toBe(1);

    const guest = { id: 'g1', name: 'Ana', since: at };
    await event(instance, 5n, SharingChangedSchema, { shared: true });
    await event(instance, 6n, GuestJoinedSchema, { guest });
    await event(instance, 7n, GuestRemovedSchema, { guest: 'g1' });
    expect((await v.until((view) => view.review?.revision === 7n)).shareNews).toBe(4);
    await event(instance, 8n, AsksOwnerChangedSchema, { asksOwner: false });
    await event(instance, 9n, SendsOnArrivalChangedSchema, { sendsOnArrival: true });
    const last = await v.until((view) => view.review?.revision === 9n);
    await follower.close();
    expect(last.review!.sharing).toEqual({ guest: false, shared: true, asksOwner: false, sendsOnArrival: true });
    expect(last.shareNews).toBe(4);
    expect(last.review!.others).toEqual([]);
    expect(await cache.get('r1')).toEqual(last.review);
  });

  it('follows who waits to be let in, who asked first first, until answered or sharing stops', async () => {
    const { client, connect, cache } = await start(withThread);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, ONE_BY_ONE);
    const { id } = await subscribed(instance);
    const asks = (id: string, name: string) => ({ id, name, code: '4821', since: at });
    const names = async (revision: bigint) => (await v.until((view) => view.review?.revision === revision)).review!.sharing!.asking?.map((a) => a.typed);
    await answer(instance, id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n, sharing: { shared: true, asksOwner: true, asking: [asks('a', 'Ana')] } } } });
    expect((await v.until((view) => view.status === 'live')).review!.sharing!.asking).toMatchObject([{ typed: 'Ana' }]);
    await event(instance, 5n, GuestAskedSchema, { asking: asks('b', 'Bo') });
    // Another name takes the place of the one before it.
    await event(instance, 6n, GuestAskedSchema, { asking: asks('a', 'Anna  B') });
    const both = await v.until((view) => view.review?.revision === 6n);
    expect(both.review!.sharing!.asking).toMatchObject([{ id: 'a', name: 'Anna B', typed: 'Anna  B', code: '4821' }, { id: 'b' }]);
    await event(instance, 7n, GuestAnsweredSchema, { asking: 'a', answer: GuestAnswer.ONCE });
    expect(await names(7n)).toEqual(['Bo']);
    await event(instance, 8n, GuestAnsweredSchema, { asking: 'b' });
    expect(await names(8n)).toBeUndefined();
    await event(instance, 9n, GuestAskedSchema, { asking: asks('c', 'Cy') });
    await event(instance, 10n, SharingChangedSchema, { shared: false });
    expect(await names(10n)).toBeUndefined();
    await follower.close();
  });

  it('takes in whether guests’ comments go to the agent on arrival, as it changes, whatever else of sharing does', async () => {
    const { client, connect, cache } = await start(withThread);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, ONE_BY_ONE);
    const { id } = await subscribed(instance);
    await answer(instance, id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n, sharing: { ownerName: 'Sam' } } } });
    await event(instance, 5n, SendsOnArrivalChangedSchema, { sendsOnArrival: true });
    await event(instance, 6n, OwnerNameChangedSchema, { name: 'Samira' });
    expect((await v.until((view) => view.review?.revision === 6n)).review!.sharing).toMatchObject({ ownerName: 'Samira', sendsOnArrival: true });
    await event(instance, 7n, SendsOnArrivalChangedSchema, {});
    expect((await v.until((view) => view.review?.revision === 7n)).review!.sharing).toMatchObject({ ownerName: 'Samira', sendsOnArrival: false });
    await follower.close();
  });

  it('says which thread changes arrived live: not the replayed ones, nor a snapshot on reconnecting', async () => {
    const { client, connect, cache, served } = await start(withThread);
    let instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, ONE_BY_ONE);
    let sub = await subscribed(instance);
    const resolved = { ...t7, resolvedBy: Author.AGENT, resolvedAt: at };
    const resolve = { thread: 7n, resolvedBy: Author.AGENT, resolvedAt: at };
    await answer(instance, sub.id, SubscribeReviewResponseSchema, {
      state: { case: 'events', value: { revision: 5n, events: [ev(5n, ThreadUpdatedSchema, resolve)] } },
    });
    const resumed = await v.until((view) => view.status === 'live');
    expect(resumed).toMatchObject({ threadsLive: false });
    expect(resumed.review!.threads).toEqual([decoded(resolved)]);

    await event(instance, 6n, ThreadUpdatedSchema, { thread: 7n });
    const reopened = await v.until((view) => view.review?.revision === 6n);
    expect(reopened).toMatchObject({ threadsLive: true });
    expect(reopened.review!.threads).toEqual([decoded(t7)]);
    // Other events leave the threads as they came.
    await event(instance, 7n, DocChangedSchema, { change: { case: 'version', value: versionMessage(4n, '# v4') } });
    expect(await v.until((view) => view.review?.revision === 7n)).toMatchObject({ threadsLive: true });

    const reconnect = async () => {
      instance.close();
      await served();
      instance = await connect();
      sub = await subscribed(instance);
    };
    await reconnect();
    await answer(instance, sub.id, SubscribeReviewResponseSchema, {
      state: { case: 'events', value: { revision: 8n, events: [ev(8n, ThreadUpdatedSchema, resolve)] } },
    });
    expect(await v.until((view) => view.review?.revision === 8n)).toMatchObject({ threadsLive: false });

    await event(instance, 9n, CommentAddedSchema, { comment: commentMessage(2n, 7n, Author.AGENT) });
    expect(await v.until((view) => view.review?.revision === 9n)).toMatchObject({ threadsLive: true });
    await reconnect();
    const seen = v.views.length;
    await answer(instance, sub.id, SubscribeReviewResponseSchema, {
      state: { case: 'snapshot', value: { revision: 10n, docPath: 'docs/spec.md', doc: versionMessage(4n, '# v4'), threads: [resolved] } },
    });
    await v.until((view) => view.review?.revision === 10n);
    expect(v.views.slice(seen).map((view) => view.threadsLive)).not.toContain(true);
    await follower.close();
  });

  it('takes in the thread events missed while away, placing the threads in the latest doc', async () => {
    const { client, connect, cache } = await start(withThread);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    const { id, since } = await subscribed(instance);
    expect(since).toBe(4n);
    // Thread 8 was made on v4, which the instance folded into the change to v5.
    const t8 = threadMessage(8n, placed(8n, 4n, 0n), [commentMessage(2n, 8n, Author.OWNER)]);
    const v5 = { ...versionMessage(5n, '# v5'), placements: [placed(7n, 5n, 3n), placed(8n, 5n, 1n)] };
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: {
        case: 'events',
        value: {
          revision: 7n,
          events: [
            ev(5n, ThreadCreatedSchema, { thread: t8 }),
            ev(6n, CommentAddedSchema, { comment: commentMessage(3n, 8n, Author.AGENT) }),
            ev(7n, DocChangedSchema, { change: { case: 'version', value: v5 } }),
          ],
        },
      },
    });
    const live = await v.until((view) => view.status === 'live');
    await follower.close();

    const want: CachedReview = {
      ...withThread,
      revision: 7n,
      doc: { ...version(5n, '# v5'), placements: [placement(placed(7n, 5n, 3n)), placement(placed(8n, 5n, 1n))] },
      threads: [
        decoded({ ...t7, placement: placed(7n, 5n, 3n) }),
        decoded({ ...t8, placement: placed(8n, 5n, 1n), comments: [commentMessage(2n, 8n, Author.OWNER), commentMessage(3n, 8n, Author.AGENT)] }),
      ],
      openedAt: 1000,
    };
    expect(live.review).toEqual(want);
    expect(await cache.get('r1')).toEqual(want);
  });
});

describe('a review kept as a guest’s, or as the owner’s', () => {
  const asGuest: CachedReview = { ...cached, sharing: { guest: true, shared: true, asksOwner: false, sendsOnArrival: false, ownerName: 'Sam' } };
  const snapshot = (guest: boolean) =>
    ({ state: { case: 'snapshot', value: { revision: 4n, docPath: 'docs/spec.md', doc: versionMessage(3n, '# v3'), sharing: { guest } } } }) as const;

  it.each([
    ['a guest’s, by a browser that is paired now', asGuest, false],
    ['the owner’s, by a browser that is a guest now', cached, true],
  ])('is not shown nor resumed from when it is %s, and its drafts stay', async (_, entry, guest) => {
    const { client, connect, cache } = await start(entry);
    const drafts = { replies: { '7': [{ kind: 'text' as const, text: 'Half' }] }, comments: {} };
    await cache.putDrafts('r1', drafts);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, { guest });
    expect(v.views[0].review).toBeUndefined();
    const { id, since } = await subscribed(instance);
    expect(since).toBeUndefined();
    await answer(instance, id, SubscribeReviewResponseSchema, snapshot(guest));
    await v.until((view) => view.status === 'live');
    await follower.close();
    expect((await cache.get('r1'))!.sharing?.guest ?? false).toBe(guest);
    expect(await cache.drafts('r1')).toEqual(drafts);
  });

  it('is shown at once and resumed from when it is what the browser is', async () => {
    const { client, connect, cache } = await start(asGuest);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, { guest: true });
    expect(v.views[0].review).toMatchObject({ revision: 4n });
    expect((await subscribed(instance)).since).toBe(4n);
    await follower.close();
  });

  it('is read again in full when the instance resumes it as the other', async () => {
    const { client, connect, cache } = await start(asGuest);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, { guest: true });
    const first = await subscribed(instance);
    await answer(instance, first.id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n, sharing: { guest: false } } } });
    let next = await nextRequest(instance);
    while (next.request.method !== 'SubscribeReview') next = await nextRequest(instance);
    expect(anyUnpack(next.request.params!, SubscribeReviewRequestSchema)!.sinceRevision).toBeUndefined();
    await answer(instance, next.request.id, SubscribeReviewResponseSchema, snapshot(false));
    const live = await v.until((view) => view.status === 'live');
    await follower.close();
    expect(live.review!.sharing?.guest ?? false).toBe(false);
  });
});

describe('with the instance unreachable', () => {
  it('shows the cached review offline, and resumes once connected', async () => {
    const { client, connect, cache } = await start(cached);
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    expect(v.views).toEqual([{ review: { ...cached, openedAt: 1000 }, docLive: false, threadsLive: false, status: 'offline' }]);

    const instance = await connect();
    const { id, since } = await subscribed(instance);
    expect(since).toBe(4n);
    await answer(instance, id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n } } });
    await v.until((view) => view.status === 'live');
    await follower.close();
  });

  it('goes offline when the connection drops, and resumes from the last revision it got on the next one', async () => {
    const { client, connect, cache, served } = await start(cached);
    let instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, ONE_BY_ONE);
    let sub = await subscribed(instance);
    await answer(instance, sub.id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n } } });
    await v.until((view) => view.status === 'live');
    await event(instance, 5n, ListeningChangedSchema, { listening: true });
    await v.until((view) => view.review?.revision === 5n);

    instance.close();
    await served();
    expect(v.views.at(-1)).toMatchObject({ status: 'offline', review: { revision: 5n, listening: true } });

    instance = await connect();
    sub = await subscribed(instance);
    expect(sub.since).toBe(5n);
    await follower.close();
  });

  it('says which docs arrived live: not the replayed ones, nor a snapshot on reconnecting', async () => {
    const { client, connect, cache, served } = await start(cached);
    let instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange, ONE_BY_ONE);
    let sub = await subscribed(instance);
    await answer(instance, sub.id, SubscribeReviewResponseSchema, {
      state: { case: 'events', value: { revision: 5n, events: [ev(5n, DocChangedSchema, { change: { case: 'version', value: versionMessage(4n, '# v4') } })] } },
    });
    expect(await v.until((view) => view.status === 'live')).toMatchObject({ review: { doc: { number: 4n } }, docLive: false });

    await event(instance, 6n, DocChangedSchema, { change: { case: 'version', value: versionMessage(5n, '# v5') } });
    expect(await v.until((view) => view.review?.revision === 6n)).toMatchObject({ review: { doc: { number: 5n } }, docLive: true, docReplaced: new Set([3n, 4n]) });
    // Other events leave the doc as it came.
    await event(instance, 7n, ListeningChangedSchema, { listening: true });
    expect(await v.until((view) => view.review?.revision === 7n)).toMatchObject({ docLive: true });

    instance.close();
    await served();
    instance = await connect();
    sub = await subscribed(instance);
    const seen = v.views.length;
    await answer(instance, sub.id, SubscribeReviewResponseSchema, {
      state: { case: 'snapshot', value: { revision: 9n, docPath: 'docs/spec.md', doc: versionMessage(6n, '# v6') } },
    });
    await v.until((view) => view.review?.revision === 9n);
    expect(v.views.slice(seen).map((view) => view.docLive)).not.toContain(true);
    await follower.close();
  });

  it('sends a comment written meanwhile on reconnect, which is not delivered if the review ended in between', async () => {
    const { client, connect, cache } = await start(cached);
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    const reply = command('Reply', StringValueSchema, StringValueSchema);
    const posted = client.request(reply, { value: 'written offline' });
    await expect.poll(() => client.outbox.pending()).toHaveLength(1);

    const instance = await connect();
    // The outbox and the subscription go out on the new connection in either order.
    for (let i = 0; i < 2; i++) {
      const { request, delivery } = await nextRequest(instance);
      if (delivery) {
        expect(anyUnpack(request.params!, StringValueSchema)!.value).toBe('written offline');
        const refused = create(ResponseSchema, {
          id: request.id,
          outcome: { case: 'error', value: { code: ErrorCode.FAILED_PRECONDITION, message: 'review r1 ended' } },
        });
        await instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: delivery, reply: anyPack(ResponseSchema, refused) }));
      } else {
        await answer(instance, request.id, SubscribeReviewResponseSchema, {
          state: { case: 'events', value: { revision: 5n, events: [ev(5n, ReviewEndedSchema, {})] } },
        });
      }
    }
    await expect(posted).rejects.toEqual(new RequestError(ErrorCode.FAILED_PRECONDITION, 'review r1 ended'));
    expect(await client.outbox.pending()).toEqual([]);
    expect((await v.until((view) => view.status === 'live')).review).toMatchObject({ ended: true });
    await follower.close();
  });
});

describe('the version last shown', () => {
  it('comes with the cached review, and stays cached once marked', async () => {
    const { client, cache } = await start(cached);
    await cache.markShown('r1', version(2n, '# v2'));
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    expect(v.views[0].lastShown).toEqual(version(2n, '# v2'));

    follower.markShown(version(3n, '# v3'));
    expect(v.views.at(-1)!.lastShown).toEqual(version(3n, '# v3'));
    await follower.close();
    expect(await cache.lastShown('r1')).toEqual(version(3n, '# v3'));
  });

  it('of each other file comes with the cached review, apart from the shared doc’s, and stays cached once marked', async () => {
    const { client, cache } = await start(cached);
    await cache.markShown('r1', version(2n, '# v2'));
    await cache.markFileShown('r1', 'docs/plan.md', version(4n, '# plan v4'));
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    expect(v.views[0].filesShown).toEqual({ 'docs/plan.md': version(4n, '# plan v4') });

    follower.markFileShown('main.go', version(5n, 'package main'));
    expect(v.views.at(-1)!.filesShown).toEqual({ 'docs/plan.md': version(4n, '# plan v4'), 'main.go': version(5n, 'package main') });
    expect(v.views.at(-1)!.lastShown).toEqual(version(2n, '# v2'));
    await follower.close();
    expect(await cache.filesShown('r1')).toEqual({ 'docs/plan.md': version(4n, '# plan v4'), 'main.go': version(5n, 'package main') });
    expect(await cache.lastShown('r1')).toEqual(version(2n, '# v2'));
  });

  it('is recorded after the first snapshot it follows is cached', async () => {
    const { client, connect, cache } = await start();
    const instance = await connect();
    const v = viewer();
    // Marked by the call that delivers the snapshot, before the cache has stored it.
    const follower: ReviewFollower = await ReviewFollower.open(cache, client, 'r1', (view) => {
      v.onChange(view);
      if (view.status === 'live' && !view.lastShown) follower.markShown(view.review!.doc!);
    });
    const { id } = await subscribed(instance);
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: { case: 'snapshot', value: { revision: 1n, docPath: 'spec.md', doc: versionMessage(1n, '# v1') } },
    });
    await v.until((view) => view.status === 'live' && view.lastShown !== undefined);
    await follower.close();
    expect((await cache.lastShown('r1'))?.number).toBe(1n);
  });
});

// A follower of cached, live at its revision 4.
async function following(opts?: FollowOptions) {
  const s = await start(cached);
  const instance = await s.connect();
  const v = viewer();
  const follower = await ReviewFollower.open(s.cache, s.client, 'r1', v.onChange, { catchUpMs: 2000, ...opts });
  const { id } = await subscribed(instance);
  await answer(instance, id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n } } });
  await v.until((view) => view.status === 'live');
  return { ...s, instance, v, follower };
}

// The instance handles a ResolveThread of review, and its reply names revision.
async function replied(client: Client, instance: Session, revision: bigint, review = 'r1') {
  const resolved = resolveThread(client, review, 7n);
  const { request, delivery } = await nextRequest(instance);
  expect(request.method).toBe('ResolveThread');
  const result = anyPack(ResolveThreadResponseSchema, create(ResolveThreadResponseSchema, { revision }));
  const reply = create(ResponseSchema, { id: request.id, outcome: { case: 'result', value: result } });
  await instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: delivery!, reply: anyPack(ResponseSchema, reply) }));
  expect(await resolved).toBe(revision);
}

// The instance's next requests report the review hidden, then shown: nothing went out before them.
async function nothingAsked(instance: Session, follower: ReviewFollower) {
  for (const visible of [false, true]) {
    follower.setVisible(visible);
    const { request } = await nextRequest(instance);
    expect(request.method).toBe('SetReviewVisibility');
    await answer(instance, request.id, SetReviewVisibilityResponseSchema, {});
  }
}

describe('a review behind a command’s reply', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => void vi.useRealTimers());

  it('asks for the events after its revision once a reply names a later one for catchUpMs, staying live and subscribed', async () => {
    const { client, cache, instance, v, follower } = await following(ONE_BY_ONE);
    await replied(client, instance, 6n);
    vi.advanceTimersByTime(1999);
    await nothingAsked(instance, follower);
    const seen = v.views.length;
    vi.advanceTimersByTime(1);
    const { id, since } = await subscribed(instance);
    expect(since).toBe(4n);
    // An event the answer has too may come before it, and is taken once.
    await event(instance, 6n, StringValueSchema, { value: 'missed' });
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: {
        case: 'events',
        value: {
          revision: 6n,
          events: [
            ev(5n, DocChangedSchema, { change: { case: 'version', value: versionMessage(5n, '# v5') } }),
            ev(6n, StringValueSchema, { value: 'missed' }),
          ],
        },
      },
    });
    const caught = await v.until((view) => view.review?.revision === 6n);
    expect(caught).toMatchObject({ status: 'live', docLive: true, review: { doc: version(5n, '# v5') } });

    await event(instance, 7n, ListeningChangedSchema, { listening: true });
    const next = await v.until((view) => view.review?.revision === 7n);
    expect(next).toMatchObject({ review: { listening: true } });
    expect(next.review!.others.map((a) => anyUnpack(a, StringValueSchema)!.value)).toEqual(['missed']);
    expect(new Set(v.views.slice(seen).map((view) => view.status))).toEqual(new Set(['live']));
    vi.advanceTimersByTime(2000);
    await nothingAsked(instance, follower);
    await follower.close();
    expect(await cache.get('r1')).toMatchObject({ revision: 7n, listening: true });
  });

  it('asks nothing when the review reaches the reply’s revision within catchUpMs, nor for a reply about another review', async () => {
    const { client, instance, v, follower } = await following();
    await replied(client, instance, 5n);
    await event(instance, 5n, ListeningChangedSchema, { listening: true });
    await v.until((view) => view.review?.revision === 5n);
    await replied(client, instance, 9n, 'r2');
    vi.advanceTimersByTime(2000);
    await nothingAsked(instance, follower);
    await follower.close();
  });

  it('drops the review when the instance refuses the catch-up as unknown', async () => {
    const { client, cache, instance, v, follower } = await following();
    await replied(client, instance, 6n);
    vi.advanceTimersByTime(2000);
    const { id } = await subscribed(instance);
    await instance.send(
      ResponseSchema,
      create(ResponseSchema, { id, outcome: { case: 'error', value: { code: ErrorCode.NOT_FOUND, message: 'no review "r1"' } } }),
    );
    await v.until((view) => view.status === 'deleted');
    await follower.close();
    expect(await cache.get('r1')).toBeUndefined();
  });

  it('says a newer app is needed when the instance answers the catch-up in a way this app doesn’t know', async () => {
    const { client, instance, v, follower } = await following();
    await replied(client, instance, 6n);
    vi.advanceTimersByTime(2000);
    const { id } = await subscribed(instance);
    await answerNewer(instance, id, SubscribeReviewResponseSchema);
    await v.until((view) => view.status === 'newer');
    await follower.close();
  });

  it('asks again when a reply during the catch-up names a revision its answer doesn’t reach', async () => {
    const { client, instance, v, follower } = await following();
    await replied(client, instance, 6n);
    vi.advanceTimersByTime(2000);
    const first = await subscribed(instance);
    await replied(client, instance, 8n);
    await answer(instance, first.id, SubscribeReviewResponseSchema, {
      state: { case: 'events', value: { revision: 6n, events: [ev(6n, ListeningChangedSchema, { listening: true })] } },
    });
    await v.until((view) => view.review?.revision === 6n);
    vi.advanceTimersByTime(2000);
    expect((await subscribed(instance)).since).toBe(6n);
    await follower.close();
  });

  it('takes a snapshot when the instance no longer has the events after its revision', async () => {
    const { client, instance, v, follower } = await following();
    await replied(client, instance, 40n);
    vi.advanceTimersByTime(2000);
    const { id } = await subscribed(instance);
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: { case: 'snapshot', value: { revision: 40n, docPath: 'docs/moved.md', doc: versionMessage(9n, '# v9') } },
    });
    const caught = await v.until((view) => view.review?.revision === 40n);
    expect(caught).toMatchObject({ status: 'live', docLive: false, review: { docPath: 'docs/moved.md', doc: version(9n, '# v9') } });
    await follower.close();
  });
});

describe('live events that come close together', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
  afterEach(() => void vi.useRealTimers());

  // A follower live at revision 4, with what it showed and cached since.
  async function grouping() {
    const f = await following();
    const puts = vi.spyOn(f.cache, 'put');
    const first = f.v.views.length;
    return {
      ...f,
      // The instance sends an event, and the follower has it once this resolves.
      send: async <O extends DescMessage>(revision: bigint, schema: O, value: MessageInitShape<O>, instance = f.instance) => {
        const came = new Promise<void>((resolve) => {
          const stop = f.client.subscribe({ kind: { case: 'review', value: 'r1' } }, () => {
            stop();
            resolve();
          });
        });
        await event(instance, revision, schema, value);
        await came;
      },
      // The revision of each view since.
      shown: () => f.v.views.slice(first).map((view) => view.review?.revision),
      last: () => f.v.views.at(-1)!,
      // Closes the follower, and returns the revision of each cache write.
      cachedOnClose: async () => {
        await f.follower.close();
        return puts.mock.calls.map(([entry]) => entry.revision);
      },
    };
  }

  const listening = { listening: true };
  const doc = (number: bigint) => ({ change: { case: 'version' as const, value: versionMessage(number, `# v${number}`) } });

  it('shows the first at once and those within 500 ms of it together, in order, when the 500 ms end', async () => {
    const { send, shown, last, cachedOnClose } = await grouping();
    await send(5n, ListeningChangedSchema, listening);
    expect(shown()).toEqual([5n]);
    vi.advanceTimersByTime(200);
    await send(6n, StringValueSchema, { value: 'a' });
    await send(7n, ListeningChangedSchema, { listening: false });
    vi.advanceTimersByTime(100);
    await send(8n, StringValueSchema, { value: 'b' });
    vi.advanceTimersByTime(199);
    expect(shown()).toEqual([5n]);
    vi.advanceTimersByTime(1);
    expect(shown()).toEqual([5n, 8n]);
    expect(last().review).toMatchObject({ listening: false });
    expect(last().review!.others.map((a) => anyUnpack(a, StringValueSchema)!.value)).toEqual(['a', 'b']);

    // Those shown together start the next 500 ms, after which one is shown at once again.
    await send(9n, ListeningChangedSchema, listening);
    vi.advanceTimersByTime(499);
    expect(shown()).toEqual([5n, 8n]);
    vi.advanceTimersByTime(1);
    expect(shown()).toEqual([5n, 8n, 9n]);
    vi.advanceTimersByTime(500);
    await send(10n, ListeningChangedSchema, listening);
    expect(shown()).toEqual([5n, 8n, 9n, 10n]);
    expect(await cachedOnClose()).toEqual([5n, 8n, 9n, 10n]);
  });

  it('shows and caches a burst of 60 in a few goes, with every one of them', async () => {
    const { send, shown, last, cachedOnClose } = await grouping();
    for (let i = 1n; i <= 60n; i++) {
      await send(4n + i, ThreadCreatedSchema, { thread: { id: i, kind: ThreadKind.COMMENT, anchor: { version: 3n, start: 2n, end: 4n, quote: 'v3' }, comments: [] } });
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(500);
    expect(last().review!.threads.map((t) => t.id)).toEqual(Array.from({ length: 60 }, (_, i) => BigInt(i + 1)));
    // At 0, 500 and 1000 ms of a burst of 600.
    expect(shown()).toHaveLength(3);
    expect(await cachedOnClose()).toHaveLength(3);
  });

  it('shows one that comes after 500 ms at once, though a slowed timer still holds the ones before it', async () => {
    const { send, shown, follower } = await grouping();
    await send(5n, ListeningChangedSchema, listening);
    await send(6n, ListeningChangedSchema, listening);
    // The clock goes on, and the timer doesn't fire.
    const now = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now + 500);
    await send(7n, ListeningChangedSchema, listening);
    clock.mockRestore();
    expect(shown()).toEqual([5n, 7n]);
    await follower.close();
  });

  it('hold back nothing else: what the page marks shown, and an access request', async () => {
    const { send, last, follower } = await grouping();
    await send(5n, ListeningChangedSchema, listening);
    await send(6n, ListeningChangedSchema, listening);
    follower.markShown(version(3n, '# v3'));
    expect(last()).toMatchObject({ lastShown: { number: 3n }, review: { revision: 5n } });
    const request = { id: 'a', number: 1, path: 'a.md', reason: AccessRequest_Reason.MATCHES_ASK, pattern: '', extension: '', approvalUrl: '', expiresAt: recordedAt };
    follower.opened({ kind: 'waiting', request });
    expect(last()).toMatchObject({ access: { waiting: [request] }, review: { revision: 5n } });
    await follower.close();
  });

  it('are shown with a file the owner opened that joined the review', async () => {
    const { send, last, follower } = await grouping();
    await send(5n, ListeningChangedSchema, listening);
    await send(6n, FileChangedSchema, { path: 'docs/plan.md', ...doc(4n) });
    follower.opened({ kind: 'image', path: 'a.png', mediaType: 'image/png', content: new Uint8Array() });
    expect(last().fileDocs).toBeUndefined();
    const { number, hash } = version(4n, '# v4');
    follower.opened({ kind: 'text', path: 'docs/plan.md', content: '# v4', line: 0, joined: { version: { number, hash, recordedAt }, placements: [], passages: [] } });
    expect(last().fileDocs).toEqual({ 'docs/plan.md': version(4n, '# v4') });
    await follower.close();
  });

  it('are shown as a comment is sent from here, and once it is answered, whichever of its event and its reply comes first', async () => {
    const { client, instance, send, shown, last, follower } = await grouping();
    await send(5n, ThreadCreatedSchema, { thread: { id: 7n, kind: ThreadKind.COMMENT, anchor: { version: 3n, start: 2n, end: 4n, quote: 'v3' }, comments: [] } });
    await send(6n, ListeningChangedSchema, listening);
    const sent = reply(client, 'r1', 7n, 'yes');
    const { request, delivery } = await nextRequest(instance);
    expect(shown()).toEqual([5n, 6n]);
    await send(7n, CommentAddedSchema, { comment: { id: 1n, thread: 7n, author: Author.OWNER, text: 'yes', createdAt: timestampFromDate(recordedAt) } });
    // Sending still, as the page shows it.
    expect(shown()).toEqual([5n, 6n]);
    const result = anyPack(ReplyResponseSchema, create(ReplyResponseSchema, { comment: 1n, revision: 7n }));
    const answered = create(ResponseSchema, { id: request.id, outcome: { case: 'result', value: result } });
    await instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: delivery!, reply: anyPack(ResponseSchema, answered) }));
    await sent;
    expect(shown()).toEqual([5n, 6n, 7n]);
    expect(last().review!.threads[0].comments).toMatchObject([{ id: 1n, text: 'yes' }]);

    await replied(client, instance, 9n);
    await send(8n, ListeningChangedSchema, listening);
    expect(shown()).toEqual([5n, 6n, 7n]);
    await send(9n, ThreadUpdatedSchema, { thread: 7n });
    expect(shown()).toEqual([5n, 6n, 7n, 9n]);
    await send(10n, ListeningChangedSchema, listening);
    expect(shown()).toEqual([5n, 6n, 7n, 9n]);
    await follower.close();
  });

  it('are shown one by one while a save is under way, which tells its own version from the agent’s', async () => {
    const { client, instance, send, shown, follower } = await grouping();
    void editDoc(client, 'r1', { baseVersion: 3n, range: { start: 0, end: 0 }, oldText: '', newText: 'a' });
    expect((await nextRequest(instance)).request.method).toBe('EditDoc');
    await send(5n, DocChangedSchema, doc(4n));
    await send(6n, DocChangedSchema, doc(5n));
    expect(shown()).toEqual([5n, 6n]);
    await follower.close();
  });

  it('are shown one by one after a save’s reply too, until the review reaches the revision it names', async () => {
    const { client, instance, send, shown, follower } = await grouping();
    void editDoc(client, 'r1', { baseVersion: 3n, range: { start: 0, end: 0 }, oldText: '', newText: 'a' });
    const { request, delivery } = await nextRequest(instance);
    await send(5n, ListeningChangedSchema, listening);
    const acknowledged = new Promise<void>((resolve) => {
      const stop = client.onCommand((c) => {
        if (!c.response) return;
        stop();
        resolve();
      });
    });
    const result = anyPack(EditDocResponseSchema, create(EditDocResponseSchema, { revision: 8n, outcome: { case: 'saved', value: { version: 5n } } }));
    const saved = create(ResponseSchema, { id: request.id, outcome: { case: 'result', value: result } });
    await instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: delivery!, reply: anyPack(ResponseSchema, saved) }));
    await acknowledged;
    // The agent's version, recorded as the save began, then the save's.
    await send(6n, DocChangedSchema, doc(4n));
    await send(7n, DocChangedSchema, doc(5n));
    await send(8n, ListeningChangedSchema, listening);
    expect(shown()).toEqual([5n, 6n, 7n, 8n]);
    await send(9n, ListeningChangedSchema, listening);
    expect(shown()).toEqual([5n, 6n, 7n, 8n]);
    await follower.close();
  });

  it('are taken in before a resume, which asks for the events after them', async () => {
    const { connect, served, instance, send, v, last, follower } = await grouping();
    await send(5n, ListeningChangedSchema, listening);
    await send(6n, ListeningChangedSchema, { listening: false });
    instance.close();
    await served();
    expect(last()).toMatchObject({ status: 'offline', review: { revision: 6n, listening: false } });
    const next = await connect();
    const { id, since } = await subscribed(next);
    expect(since).toBe(6n);
    vi.advanceTimersByTime(500);
    await answer(next, id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 7n, events: [ev(7n, ListeningChangedSchema, listening)] } } });
    await v.until((view) => view.status === 'live' && view.review?.revision === 7n);
    // Those the resume brought start the 500 ms too.
    await send(8n, ListeningChangedSchema, listening, next);
    expect(last().review!.revision).toBe(7n);
    vi.advanceTimersByTime(500);
    expect(last().review!.revision).toBe(8n);
    await follower.close();
  });

  it('are taken in before a catch-up, which asks for the events after them', async () => {
    const { client, instance, send, shown, last, v, follower } = await grouping();
    await replied(client, instance, 7n);
    vi.advanceTimersByTime(1800);
    await send(5n, ListeningChangedSchema, listening);
    vi.advanceTimersByTime(100);
    await send(6n, ListeningChangedSchema, { listening: false });
    expect(shown()).toEqual([5n]);
    vi.advanceTimersByTime(100);
    expect(last().review).toMatchObject({ revision: 6n, listening: false });
    const { id, since } = await subscribed(instance);
    expect(since).toBe(6n);
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: { case: 'events', value: { revision: 7n, events: [ev(7n, ListeningChangedSchema, listening)] } },
    });
    await v.until((view) => view.review?.revision === 7n);
    vi.advanceTimersByTime(500);
    expect(last().review).toMatchObject({ revision: 7n, listening: true });
    await follower.close();
  });

  it('are shown and cached as the page is hidden', async () => {
    const { send, shown, follower, cache } = await grouping();
    await send(5n, ListeningChangedSchema, listening);
    await send(6n, ListeningChangedSchema, listening);
    follower.setVisible(false);
    expect(shown()).toEqual([5n, 6n]);
    await expect.poll(async () => (await cache.get('r1'))?.revision).toBe(6n);
    await follower.close();
  });

  it('are cached as the review is closed', async () => {
    const { send, cache, cachedOnClose } = await grouping();
    await send(5n, ListeningChangedSchema, listening);
    await send(6n, ReviewEndedSchema, {});
    expect(await cachedOnClose()).toEqual([5n, 6n]);
    expect(await cache.get('r1')).toMatchObject({ revision: 6n, ended: true });
  });

  it('give way to the review being deleted, which shows at once', async () => {
    const { send, last, shown, cache, follower } = await grouping();
    await send(5n, ListeningChangedSchema, listening);
    await send(6n, ListeningChangedSchema, listening);
    await send(0n, ReviewDeletedSchema, {});
    expect(last()).toMatchObject({ status: 'deleted', review: undefined });
    vi.advanceTimersByTime(500);
    expect(shown()).toEqual([5n, undefined]);
    await follower.close();
    expect(await cache.get('r1')).toBeUndefined();
  });
});

describe('visibility', () => {
  // The instance's next request, which must be a query reporting r1 visible or hidden.
  async function reported(instance: Session) {
    const { request, delivery } = await nextRequest(instance);
    expect(request.method).toBe('SetReviewVisibility');
    expect(delivery).toBeUndefined();
    await answer(instance, request.id, SetReviewVisibilityResponseSchema, {});
    return anyUnpack(request.params!, SetReviewVisibilityRequestSchema)!;
  }

  it('is reported as it changes, and hidden again on each new subscription while the page is hidden', async () => {
    const { client, connect, cache, served } = await start(cached);
    let instance = await connect();
    const follower = await ReviewFollower.open(cache, client, 'r1', () => {});
    // Hidden before the subscription is answered: reported once it is, as it starts shown.
    follower.setVisible(false);
    let sub = await subscribed(instance);
    await answer(instance, sub.id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n } } });
    expect(await reported(instance)).toMatchObject({ review: 'r1', visible: false });

    follower.setVisible(true);
    expect(await reported(instance)).toMatchObject({ review: 'r1', visible: true });
    follower.setVisible(false);
    expect(await reported(instance)).toMatchObject({ visible: false });

    instance.close();
    await served();
    instance = await connect();
    sub = await subscribed(instance);
    await answer(instance, sub.id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n } } });
    expect(await reported(instance)).toMatchObject({ visible: false });
    await follower.close();
  });

  it('is not reported while shown, which a subscription starts as', async () => {
    const { client, connect, cache } = await start(cached);
    const instance = await connect();
    const follower = await ReviewFollower.open(cache, client, 'r1', () => {});
    follower.setVisible(true);
    const sub = await subscribed(instance);
    await answer(instance, sub.id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n } } });
    await follower.close();
    expect((await nextRequest(instance)).request.method).toBe('UnsubscribeReview');
  });
});

describe('a review the instance no longer has', () => {
  it('is dropped from the cache on ReviewDeleted', async () => {
    const { client, connect, cache } = await start(cached);
    await cache.markShown('r1', version(3n, '# v3'));
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    const { id } = await subscribed(instance);
    await answer(instance, id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n } } });
    await v.until((view) => view.status === 'live');
    await event(instance, 0n, ReviewDeletedSchema, {});
    expect(await v.until((view) => view.status === 'deleted')).toEqual({ review: undefined, docLive: false, threadsLive: false, shareNews: 1, status: 'deleted' });
    await follower.close();
    expect(await cache.get('r1')).toBeUndefined();
    expect(await cache.lastShown('r1')).toBeUndefined();
  });

  it('is dropped from the cache when the subscription is refused as unknown', async () => {
    const { client, connect, cache } = await start(cached);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    const { id } = await subscribed(instance);
    await instance.send(
      ResponseSchema,
      create(ResponseSchema, { id, outcome: { case: 'error', value: { code: ErrorCode.NOT_FOUND, message: 'no review "r1"' } } }),
    );
    await v.until((view) => view.status === 'deleted');
    await follower.close();
    expect(await cache.get('r1')).toBeUndefined();
  });

  it('keeps the cache when the subscription fails otherwise', async () => {
    const { client, connect, cache } = await start(cached);
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    const { id } = await subscribed(instance);
    await instance.send(
      ResponseSchema,
      create(ResponseSchema, { id, outcome: { case: 'error', value: { code: ErrorCode.INTERNAL, message: 'database is locked' } } }),
    );
    const failed = await v.until((view) => view.status === 'failed');
    expect(failed.error).toEqual(new RequestError(ErrorCode.INTERNAL, 'database is locked'));
    expect(failed.review).toEqual({ ...cached, openedAt: 1000 });
    await follower.close();
    expect(await cache.get('r1')).toBeDefined();
  });
});

describe('access requests', () => {
  const expiresAt = new Date('2026-12-21T10:10:00Z');
  const requestMessage = (id: string, number: number) => ({
    id,
    number,
    path: `.private/${id}.md`,
    reason: AccessRequest_Reason.MATCHES_ASK,
    pattern: '.*',
    approvalUrl: `http://127.0.0.1:4000/access/${id}`,
    expiresAt: timestampFromDate(expiresAt),
  });
  const request = (id: string, number: number) => ({ ...requestMessage(id, number), extension: '', expiresAt });

  it('are those an answer of the instance lists as waiting, each ending with the answer an event brings', async () => {
    const { client, connect, cache } = await start();
    const instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    expect(v.views[0].access).toBeUndefined();
    const { id } = await subscribed(instance);
    await answer(instance, id, SubscribeReviewResponseSchema, {
      state: { case: 'snapshot', value: { revision: 4n, docPath: 'spec.md', accessRequests: [requestMessage('a', 1), requestMessage('b', 2)] } },
    });
    expect((await v.until((view) => view.status === 'live')).access).toEqual({ waiting: [request('a', 1), request('b', 2)], answered: {} });

    await event(instance, 5n, AccessAnsweredSchema, { id: 'a', number: 1, path: '.private/a.md', answer: AccessAnswered_Answer.APPROVED });
    expect((await v.until((view) => view.review?.revision === 5n)).access).toEqual({ waiting: [request('b', 2)], answered: { a: 'approved' } });
    // Not cached: the instance keeps them in its memory.
    await follower.close();
    expect(await cache.get('r1')).not.toHaveProperty('accessRequests');
  });

  it('read one asked for that a later answer no longer lists as expired, unless the events it brings say how it ended', async () => {
    const { client, connect, cache, served } = await start(cached);
    let instance = await connect();
    const v = viewer();
    const follower = await ReviewFollower.open(cache, client, 'r1', v.onChange);
    let sub = await subscribed(instance);
    await answer(instance, sub.id, SubscribeReviewResponseSchema, { state: { case: 'events', value: { revision: 4n } } });
    await v.until((view) => view.status === 'live');
    follower.asked(request('a', 1));
    follower.asked(request('b', 2));
    expect(v.views.at(-1)!.access).toEqual({ waiting: [request('a', 1), request('b', 2)], answered: {} });

    instance.close();
    await served();
    instance = await connect();
    sub = await subscribed(instance);
    await answer(instance, sub.id, SubscribeReviewResponseSchema, {
      state: {
        case: 'events',
        value: { revision: 5n, events: [ev(5n, AccessAnsweredSchema, { id: 'b', number: 2, path: '.private/b.md', answer: AccessAnswered_Answer.DENIED })] },
      },
    });
    const live = await v.until((view) => view.status === 'live' && view.review?.revision === 5n);
    expect(live.access).toEqual({ waiting: [], answered: { a: 'expired', b: 'denied' } });
    await follower.close();
  });
});

describe('update', () => {
  it('changes a review as the follower does, without one: its state, and which of doc and threads came live', () => {
    const r = { review: structuredClone(cached), docLive: false, threadsLive: false };
    const t: Thread = { id: 7n, kind: 'comment', anchor: { version: 3n, start: 2, end: 4, quote: 'v3' }, createdAt: recordedAt, comments: [] };
    update(r, { kind: 'threadCreated', revision: 5n, thread: t }, true);
    expect(r).toMatchObject({ docLive: false, threadsLive: true });
    update(r, { kind: 'docChanged', revision: 6n, doc: version(4n, '# v4') }, false);
    expect(r).toMatchObject({ docLive: false, threadsLive: true });
    expect(r.review).toMatchObject({ revision: 6n, doc: { number: 4n }, threads: [{ id: 7n, placement: { version: 4n, start: 2, end: 6 } }] });
    update(r, { kind: 'commentPickedUp', revision: 7n, comments: [], threads: [] }, false);
    update(r, { kind: 'docChanged', revision: 8n, doc: version(5n, '# v5') }, true);
    expect(r).toMatchObject({ docLive: true, threadsLive: false });
  });

  it('keeps the author of an owner’s version, and the texts of an edit conflict, which the agent picks up', () => {
    const r = { review: structuredClone(cached), docLive: false, threadsLive: false };
    const doc = { ...version(4n, '# v4'), author: { by: 'owner' as const, device: { id: 'b1', description: 'Chrome on Android' } } };
    update(r, { kind: 'docChanged', revision: 5n, doc }, true);
    expect(r.review.doc).toEqual(doc);
    const conflict = { base: 'v3', mine: 'mine', theirs: 'v4' };
    const anchor = { version: 4n, start: 2, end: 4, quote: 'v4' };
    const t: Thread = { id: 8n, kind: 'edit_conflict', conflict, pickedUp: false, anchor, createdAt: recordedAt, comments: [] };
    update(r, { kind: 'threadCreated', revision: 6n, thread: t }, true);
    update(r, { kind: 'commentPickedUp', revision: 7n, comments: [], threads: [8n] }, false);
    expect(r.review.threads).toEqual([{ ...t, pickedUp: true }]);
    expect(r).toMatchObject({ threadsLive: false });
  });

  it('keeps each other file’s version, unavailable state and threads apart from the shared doc’s', () => {
    const r = { review: structuredClone(cached), docLive: false, threadsLive: false };
    const t: Thread = { id: 8n, kind: 'comment', anchor: { version: 4n, start: 2, end: 4, quote: 'v4' }, createdAt: recordedAt, comments: [] };
    const placement = (version: bigint) => ({ thread: 8n, version, state: PlacementState.UNCHANGED, start: 2, end: 4 });
    update(r, { kind: 'fileChanged', revision: 5n, path: 'docs/plan.md', doc: { ...version(4n, '# v4'), placements: [] } }, true);
    update(r, { kind: 'fileThreadCreated', revision: 6n, path: 'docs/plan.md', thread: t }, true);
    expect(r).toMatchObject({ docLive: false, threadsLive: true });
    update(r, { kind: 'fileChanged', revision: 7n, path: 'docs/plan.md', doc: { ...version(5n, '# v5'), placements: [placement(5n)] } }, false);
    const agentReply = { id: 3n, thread: 8n, author: 'agent' as const, text: 'Yes.', createdAt: recordedAt, pickedUp: false };
    update(r, { kind: 'commentAdded', revision: 8n, comment: agentReply }, false);
    update(r, { kind: 'threadUpdated', revision: 9n, thread: 8n, resolved: { by: 'agent', at: recordedAt } }, false);
    update(r, { kind: 'fileUnavailable', revision: 10n, path: 'main.go', reason: 'main.go: missing' }, false);
    expect(r.review).toMatchObject({ revision: 10n, doc: { number: 3n }, threads: [] });
    expect(r.review.files).toEqual([
      {
        path: 'docs/plan.md',
        version: { number: 5n, hash: 'hash5', recordedAt },
        threads: [{ ...t, placement: placement(5n), comments: [agentReply], resolved: { by: 'agent', at: recordedAt } }],
      },
      { path: 'main.go', unavailable: 'main.go: missing', threads: [] },
    ]);
    update(r, { kind: 'fileChanged', revision: 11n, path: 'main.go', doc: { ...version(6n, 'package main'), placements: [] } }, false);
    expect(r.review.files![1]).toEqual({ path: 'main.go', version: { number: 6n, hash: 'hash6', recordedAt }, threads: [] });
  });

  it('keeps the numbers of the other files’ versions that later ones replaced', () => {
    const r: LiveReview = { review: structuredClone(cached), docLive: false, threadsLive: false };
    const changed = (revision: bigint, path: string, n: bigint) =>
      update(r, { kind: 'fileChanged', revision, path, doc: { ...version(n, 'x'), placements: [] } }, true);
    changed(5n, 'a.md', 4n);
    expect(r.filesReplaced).toBeUndefined();
    changed(6n, 'b.md', 5n);
    changed(7n, 'a.md', 6n);
    changed(8n, 'a.md', 7n);
    expect(r.filesReplaced).toEqual(new Set([4n, 6n]));
  });

  it('keeps the unread edits as they change, until there are none', () => {
    const r = { review: structuredClone(cached), docLive: false, threadsLive: true };
    update(r, { kind: 'unreadEditsChanged', revision: 5n, edits: { count: 1, told: false } }, true);
    expect(r.review).toMatchObject({ revision: 5n, unreadEdits: { count: 1, told: false } });
    update(r, { kind: 'unreadEditsChanged', revision: 6n, edits: { count: 1, told: true } }, true);
    expect(r.review.unreadEdits).toEqual({ count: 1, told: true });
    update(r, { kind: 'unreadEditsChanged', revision: 7n }, false);
    expect(r.review.unreadEdits).toBeUndefined();
    expect(r).toMatchObject({ docLive: false, threadsLive: true });
  });
});
