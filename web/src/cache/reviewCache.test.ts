// @vitest-environment node
import 'fake-indexeddb/auto';

import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';

import type { DocVersion } from '../api/reviews';
import { PlacementState } from '../api/threads';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { raiseVersion } from '../storeTesting';
import { NewerStoreError } from '../storeVersion';
import { IDLE_LIFETIME_MS, NO_DRAFTS, ReviewCache, wipeInstance, type CachedReview, type Drafts, type UndeliveredComment } from './reviewCache';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

const instanceA = new Uint8Array(65).fill(0xa);
const instanceB = new Uint8Array(65).fill(0xb);

function docVersion(number: bigint, content: string): DocVersion {
  return {
    number,
    hash: `hash${number}`,
    recordedAt: new Date('2026-12-06T10:00:00Z'),
    content,
    placements: [{ thread: 7n, version: number, state: PlacementState.MOVED, start: 2, end: 6 }],
  };
}

function entry(review: string, content: string, openedAt = 0): CachedReview {
  return {
    review,
    revision: 4n,
    docPath: 'docs/spec.md',
    doc: docVersion(3n, content),
    listening: true,
    ended: false,
    threads: [],
    others: [],
    openedAt,
  };
}

describe('the review cache', () => {
  it('keeps a review’s latest state and revision, and the version last shown with its content', async () => {
    const cache = await ReviewCache.open(instanceA);
    await cache.put(entry('r1', '# v3'));
    await cache.markShown('r1', docVersion(2n, '# v2'));

    expect(await cache.get('r1')).toEqual(entry('r1', '# v3'));
    expect(await cache.lastShown('r1')).toEqual(docVersion(2n, '# v2'));
    // Replacing the state keeps the version last shown.
    await cache.put({ ...entry('r1', '# v4'), revision: 5n });
    expect(await cache.get('r1')).toMatchObject({ revision: 5n, doc: { content: '# v4' } });
    expect(await cache.lastShown('r1')).toEqual(docVersion(2n, '# v2'));
  });

  it('records no version shown for a review it doesn’t have', async () => {
    const cache = await ReviewCache.open(instanceA);
    await cache.markShown('gone', docVersion(1n, '# v1'));
    expect(await cache.lastShown('gone')).toBeUndefined();
  });

  it('removes a review with its version last shown', async () => {
    const cache = await ReviewCache.open(instanceA);
    await cache.put(entry('r1', '# v3'));
    await cache.put(entry('r2', '# other'));
    await cache.markShown('r1', docVersion(3n, '# v3'));
    await cache.remove('r1');
    expect(await cache.get('r1')).toBeUndefined();
    expect(await cache.lastShown('r1')).toBeUndefined();
    expect(await cache.get('r2')).toBeDefined();
  });

  it('keeps the version last shown of each other file apart from the shared doc’s and other reviews’, and removes them with their review', async () => {
    const cache = await ReviewCache.open(instanceA);
    await cache.put(entry('r1', '# v3'));
    await cache.put(entry('r2', '# other'));
    // A review whose id extends r1's.
    await cache.put(entry('r10', '# other'));
    await cache.markShown('r1', docVersion(3n, '# v3'));
    await cache.markFileShown('r1', 'docs/plan.md', docVersion(4n, '# plan v4'));
    await cache.markFileShown('r1', 'main.go', docVersion(5n, 'package main'));
    await cache.markFileShown('r1', 'docs/plan.md', docVersion(6n, '# plan v6'));
    await cache.markFileShown('r10', 'docs/plan.md', docVersion(2n, '# r10'));
    await cache.markFileShown('gone', 'docs/plan.md', docVersion(2n, '# gone'));

    expect(await cache.filesShown('r1')).toEqual({ 'docs/plan.md': docVersion(6n, '# plan v6'), 'main.go': docVersion(5n, 'package main') });
    expect(await cache.lastShown('r1')).toEqual(docVersion(3n, '# v3'));
    expect(await cache.filesShown('r2')).toEqual({});
    expect(await cache.filesShown('gone')).toEqual({});

    await cache.remove('r1');
    expect(await cache.filesShown('r1')).toEqual({});
    expect(await cache.filesShown('r10')).toEqual({ 'docs/plan.md': docVersion(2n, '# r10') });
  });

  it('opens a database of 1.0.0’s version, keeping what it holds, and keeps the files’ versions last shown in it from then on', async () => {
    const name = `shit-review-cache-${'0a'.repeat(65)}`;
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name, 4);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('reviews', { keyPath: 'review' }).createIndex('opened-at', 'openedAt');
        for (const store of ['shown', 'undelivered', 'seen', 'sent', 'reported', 'drafts']) db.createObjectStore(store);
        req.transaction!.objectStore('reviews').put(entry('r1', '# v3', Date.now()));
        req.transaction!.objectStore('shown').put(docVersion(2n, '# v2'), 'r1');
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });

    const cache = await ReviewCache.open(instanceA);
    expect(await cache.get('r1')).toMatchObject({ doc: { content: '# v3' } });
    expect(await cache.lastShown('r1')).toEqual(docVersion(2n, '# v2'));
    expect(await cache.filesShown('r1')).toEqual({});
    await cache.markFileShown('r1', 'docs/plan.md', docVersion(4n, '# plan'));
    expect(await cache.filesShown('r1')).toEqual({ 'docs/plan.md': docVersion(4n, '# plan') });
  });

  it('keeps refused comments until dismissed, and the agent comments seen, with their review only', async () => {
    const cache = await ReviewCache.open(instanceA);
    const refused = (delivery: string): UndeliveredComment => ({
      delivery,
      comment: { kind: 'reply', review: 'r1', thread: 7n, text: 'Still there?' },
      code: ErrorCode.FAILED_PRECONDITION,
      message: 'the review ended',
    });
    await cache.addUndelivered('r1', refused('d1'));
    await cache.markSeen('r1', 7n, 4n);
    expect(await cache.undelivered('r1')).toEqual([]);
    expect(await cache.seen('r1')).toEqual({});

    await cache.put(entry('r1', '# v3'));
    await cache.addUndelivered('r1', refused('d1'));
    await cache.addUndelivered('r1', refused('d1'));
    await cache.addUndelivered('r1', refused('d2'));
    expect((await cache.undelivered('r1')).map((u) => u.delivery)).toEqual(['d1', 'd2']);
    await cache.dismissUndelivered('r1', 'd1');
    expect(await cache.undelivered('r1')).toEqual([refused('d2')]);

    expect(await cache.markSeen('r1', 7n, 4n)).toEqual({ '7': 4n });
    // Never goes back.
    expect(await cache.markSeen('r1', 7n, 3n)).toEqual({ '7': 4n });
    await cache.markSeen('r1', 8n, 6n);
    expect(await cache.seen('r1')).toEqual({ '7': 4n, '8': 6n });

    await cache.remove('r1');
    expect(await cache.undelivered('r1')).toEqual([]);
    expect(await cache.seen('r1')).toEqual({});
  });

  it('records the latest comment a review had when each owner comment was sent, until forgotten', async () => {
    const cache = await ReviewCache.open(instanceA);
    await cache.markSent('r1', 'd0');
    expect(await cache.sentAfter('r1')).toEqual({});

    const withComments = (...ids: bigint[]): CachedReview => ({
      ...entry('r1', '# v3'),
      threads: [{ id: 7n, kind: 'comment', anchor: { version: 3n, start: 0, end: 4, quote: 'Text' }, createdAt: new Date(0), comments: ids.map((id) => ({ id, thread: 7n, author: 'owner', text: 'OK', createdAt: new Date(0), pickedUp: false })) }],
    });
    await cache.put(entry('r1', '# v3'));
    await cache.markSent('r1', 'd1');
    await cache.put(withComments(1n, 4n));
    // The comment's event, written right after it was sent, isn't counted as before it.
    const sent = cache.markSent('r1', 'd2');
    const arrived = cache.put(withComments(1n, 4n, 5n));
    await Promise.all([sent, arrived]);
    expect(await cache.sentAfter('r1')).toEqual({ d1: 0n, d2: 4n });

    await cache.forgetSent('r1', 'd1');
    expect(await cache.sentAfter('r1')).toEqual({ d2: 4n });
    await cache.remove('r1');
    expect(await cache.sentAfter('r1')).toEqual({});
  });

  it('keeps the render problems this browser reported, with whether it opened each until disowned', async () => {
    const cache = await ReviewCache.open(instanceA);
    await cache.addReported('r1', 5n, { version: 2n, opened: true });
    expect(await cache.reported('r1')).toEqual({});

    await cache.put(entry('r1', '# v3'));
    await cache.addReported('r1', 5n, { version: 2n, opened: true });
    await cache.addReported('r1', 6n, { version: 3n, opened: false });
    // Reported again on a later version, by a report added to it: still the one it opened.
    await cache.addReported('r1', 5n, { version: 3n, opened: false });
    expect(await cache.reported('r1')).toEqual({ '5': { version: 3n, opened: true }, '6': { version: 3n, opened: false } });

    await cache.disownReported('r1', 5n);
    expect(await cache.reported('r1')).toEqual({ '5': { version: 3n, opened: false }, '6': { version: 3n, opened: false } });
    await cache.remove('r1');
    expect(await cache.reported('r1')).toEqual({});
  });

  it('keeps the owner’s drafts by review, and drops them with it', async () => {
    const drafts: Drafts = {
      replies: { '7': [{ kind: 'text', text: 'Half a reply' }] },
      comments: { d1: { anchor: { version: 3n, start: 2, end: 6, quote: 'Spec' }, text: 'Half a comment' } },
    };
    const cache = await ReviewCache.open(instanceA);
    await cache.put(entry('r1', '# v3'));
    await cache.put(entry('r2', '# v3'));
    await cache.putDrafts('r1', drafts);
    expect(await cache.drafts('r1')).toEqual(drafts);
    expect(await cache.drafts('r2')).toEqual(NO_DRAFTS);
    await cache.remove('r1');
    expect(await cache.drafts('r1')).toEqual(NO_DRAFTS);

    // Saved after its review went, as a save pending when it was removed: dropped once the cache opens.
    await cache.putDrafts('r1', drafts);
    await cache.putDrafts('r2', drafts);
    cache.close();
    const reopened = await ReviewCache.open(instanceA, { now: () => 0 });
    expect(await reopened.drafts('r1')).toEqual(NO_DRAFTS);
    expect(await reopened.drafts('r2')).toEqual(drafts);
  });

  it('keeps each instance’s reviews apart, and wipes one instance’s alone', async () => {
    const a = await ReviewCache.open(instanceA);
    const b = await ReviewCache.open(instanceB);
    await a.put(entry('r1', '# from A'));
    await a.markShown('r1', docVersion(3n, '# from A'));
    expect(await b.get('r1')).toBeUndefined();
    expect(await b.lastShown('r1')).toBeUndefined();
    await b.put(entry('r1', '# from B'));
    expect(await a.get('r1')).toMatchObject({ doc: { content: '# from A' } });

    await a.wipe();
    const reopened = await ReviewCache.open(instanceA);
    expect(await reopened.get('r1')).toBeUndefined();
    expect(await reopened.lastShown('r1')).toBeUndefined();
    expect(await b.get('r1')).toMatchObject({ doc: { content: '# from B' } });
  });

  it('is refused as newer when a newer app changed it', async () => {
    await raiseVersion(`shit-review-cache-${'0a'.repeat(65)}`, 6);
    await expect(ReviewCache.open(instanceA)).rejects.toThrow(NewerStoreError);
  });

  it('wipes an instance another tab holds open', async () => {
    const other = await ReviewCache.open(instanceA);
    await other.put(entry('r1', '# v3'));
    await wipeInstance(instanceA);
    expect(await (await ReviewCache.open(instanceA)).get('r1')).toBeUndefined();
  });

  it('drops the entries not opened for the idle lifetime', async () => {
    let now = 1_000_000;
    const clock = () => now;
    const cache = await ReviewCache.open(instanceA, { now: clock });
    await cache.put(entry('stale', '# stale', now));
    await cache.markShown('stale', docVersion(3n, '# stale'));
    await cache.markFileShown('stale', 'docs/plan.md', docVersion(4n, '# plan'));
    await cache.markSeen('stale', 7n, 2n);
    await cache.put(entry('opened', '# opened', now));
    await cache.put(entry('fresh', '# fresh', now + IDLE_LIFETIME_MS));
    now += 1;
    expect(await cache.open('opened')).toMatchObject({ openedAt: now });
    cache.close();

    now = 1_000_000 + IDLE_LIFETIME_MS + 1;
    const later = await ReviewCache.open(instanceA, { now: clock });
    expect(await later.get('stale')).toBeUndefined();
    expect(await later.lastShown('stale')).toBeUndefined();
    expect(await later.filesShown('stale')).toEqual({});
    expect(await later.seen('stale')).toEqual({});
    expect(await later.get('opened')).toBeDefined();
    expect(await later.get('fresh')).toBeDefined();
  });

  it('takes the idle lifetime as a setting', async () => {
    let now = 0;
    const cache = await ReviewCache.open(instanceA, { now: () => now });
    await cache.put(entry('r1', '# v3', now));
    cache.close();
    now = 11;
    expect(await (await ReviewCache.open(instanceA, { now: () => now, idleLifetimeMs: 10 })).get('r1')).toBeUndefined();
  });
});
