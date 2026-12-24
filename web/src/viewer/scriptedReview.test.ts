// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { RequestError } from '../api/client';
import type { Edit } from '../api/edits';
import type { DocVersion } from '../api/reviews';
import { PlacementState, type Thread } from '../api/threads';
import type { CachedReview } from '../cache/reviewCache';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { ScriptedReview, THIS_DEVICE } from './scriptedReview';

const recordedAt = new Date('2026-12-06T10:00:00Z');
const placed = (thread: bigint, start: number, end: number) => ({ thread, version: 2n, state: PlacementState.UNCHANGED, start, end });

// v2 holds thread 7 on "relay", before the edit, 8 on "state", which it rewrites, and 9 on "ciphertext", after it.
const content = 'The relay keeps little state. It forwards ciphertext.';
const v2: DocVersion = {
  number: 2n,
  hash: 'hash2',
  recordedAt,
  content,
  placements: [placed(7n, 4, 9), placed(8n, 23, 28), placed(9n, 42, 52)],
};
const commentThread = (id: bigint): Thread => ({
  id,
  kind: 'comment',
  anchor: { version: 2n, start: 0, end: 0, quote: '' },
  placement: v2.placements.find((p) => p.thread === id),
  createdAt: recordedAt,
  comments: [],
});

const review: CachedReview = {
  review: 'r1',
  revision: 3n,
  docPath: 'docs/spec.md',
  doc: v2,
  listening: true,
  ended: false,
  staysOpen: true,
  takesEdits: true,
  threads: [commentThread(7n), commentThread(8n), commentThread(9n)],
  others: [],
  openedAt: 0,
};

// The owner rewrites "little state" as "no state at all".
const edit: Edit = { baseVersion: 2n, range: { start: 16, end: 28 }, oldText: 'little state', newText: 'no state at all' };

describe('the scripted review', () => {
  it('saves an edit onto the latest version as the owner’s, moving the passages after it, and counts it unread', async () => {
    const s = new ScriptedReview({ review, answering: ['listVersions', 'getVersion'] });
    const saved = s.commands.editDoc!(edit);
    const [call] = s.waiting('editDoc');
    expect(call.args).toEqual([edit]);
    call.answer();
    expect(await saved).toEqual({ kind: 'saved', version: 3n });
    expect(s.review.doc).toMatchObject({
      number: 3n,
      content: 'The relay keeps no state at all. It forwards ciphertext.',
      author: { by: 'owner', device: THIS_DEVICE },
      placements: [
        { ...placed(7n, 4, 9), version: 3n },
        { ...placed(8n, 23, 31), version: 3n, state: PlacementState.EDITED },
        { ...placed(9n, 45, 55), version: 3n },
      ],
    });
    expect(s.review).toMatchObject({ revision: 5n, unreadEdits: { count: 1, told: false } });
    expect(s.view.docLive).toBe(true);
    expect(await s.versions.get(3n)).toEqual(s.review.doc);
    expect((await s.versions.list()).map((v) => v.author)).toEqual([undefined, { by: 'owner', device: THIS_DEVICE }]);

    // Deleting "no state at all" leaves thread 8 empty where it was.
    const deleted = s.commands.editDoc!({ ...edit, baseVersion: 3n, range: { start: 16, end: 31 }, newText: '' });
    s.waiting('editDoc')[0].answer();
    expect(await deleted).toEqual({ kind: 'saved', version: 4n });
    expect(s.review.doc?.placements.slice(1)).toMatchObject([
      { thread: 8n, start: 16, end: 16, state: PlacementState.EDITED },
      { thread: 9n, start: 30, end: 40, state: PlacementState.UNCHANGED },
    ]);
  });

  it('saves an edit as the version its caller gives, resolving the conflict it settles', async () => {
    const conflicted: Thread = { ...commentThread(10n), kind: 'edit_conflict', conflict: { base: 'a', mine: 'b', theirs: 'c' }, pickedUp: false };
    const s = new ScriptedReview({ review: { ...review, threads: [conflicted], unreadEdits: { count: 2, told: true } } });
    const saved = s.commands.editDoc!({ ...edit, resolves: 10n });
    const version: DocVersion = { ...v2, number: 7n, content: 'merged', placements: [] };
    s.waiting('editDoc')[0].answer({ kind: 'saved', version });
    expect(await saved).toEqual({ kind: 'saved', version: 7n });
    expect(s.review.doc).toEqual({ ...version, author: { by: 'owner', device: THIS_DEVICE } });
    expect(s.review.threads[0].resolved?.by).toBe('owner');
    expect(s.review.unreadEdits).toEqual({ count: 3, told: false });
  });

  it('sends a conflicting edit to the agent as a conflict thread on the passage now', async () => {
    const s = new ScriptedReview({ review });
    const sent = s.commands.editDoc!(edit);
    s.waiting('editDoc')[0].answer({ kind: 'sentToAgent' });
    expect(await sent).toEqual({ kind: 'sentToAgent', thread: 10n });
    expect(s.review.threads.at(-1)).toMatchObject({
      id: 10n,
      kind: 'edit_conflict',
      conflict: { base: 'little state', mine: 'no state at all', theirs: 'little state' },
      pickedUp: false,
      anchor: { version: 2n, start: 16, end: 28, quote: 'little state' },
      placement: { thread: 10n, version: 2n, start: 16, end: 28 },
      comments: [],
    });
    expect(s.review.doc).toMatchObject({ number: 2n, content });
    expect(s.review.unreadEdits).toBeUndefined();
  });

  it('sends a conflicting edit to the agent on the thread and passage its caller gives', async () => {
    const s = new ScriptedReview({ review });
    const sent = s.commands.editDoc!(edit);
    const anchor = { version: 2n, start: 10, end: 28, quote: 'keeps little state' };
    s.waiting('editDoc')[0].answer({ kind: 'sentToAgent', thread: 40n, anchor });
    expect(await sent).toEqual({ kind: 'sentToAgent', thread: 40n });
    expect(s.review.threads.at(-1)).toMatchObject({ id: 40n, anchor, conflict: { theirs: 'keeps little state' } });
  });

  it('answers a conflict for the owner to settle, in the latest version or where its caller says, writing nothing', async () => {
    const s = new ScriptedReview({ review });
    const first = s.commands.editDoc!(edit);
    const second = s.commands.editDoc!(edit);
    const [a, b] = s.waiting('editDoc');
    a.answer({ kind: 'conflict' });
    b.answer({ kind: 'conflict', version: 5n, range: { start: 1, end: 2 } });
    expect(await first).toEqual({ kind: 'conflict', version: 2n, range: edit.range });
    expect(await second).toEqual({ kind: 'conflict', version: 5n, range: { start: 1, end: 2 } });
    expect(s.review).toEqual(review);
  });

  it('answers an edit without its events, for its caller to play', async () => {
    const s = new ScriptedReview({ review });
    const saved = s.commands.editDoc!(edit);
    s.waiting('editDoc')[0].answer(undefined, { event: false });
    expect(await saved).toEqual({ kind: 'saved', version: 3n });
    expect(s.review).toEqual(review);
  });

  it('refuses an edit as the instance would', async () => {
    const s = new ScriptedReview({ review });
    const refused = s.commands.editDoc!(edit);
    s.waiting('editDoc')[0].refuse(ErrorCode.INVALID_ARGUMENT, 'the passage changed');
    await expect(refused).rejects.toEqual(new RequestError(ErrorCode.INVALID_ARGUMENT, 'the passage changed'));
  });

  it('answers an edit at once when asked to', async () => {
    const s = new ScriptedReview({ review, answering: ['editDoc'] });
    expect(await s.commands.editDoc!(edit)).toEqual({ kind: 'saved', version: 3n });
  });

  it('tells the agent about the unread edits, marking them told, and about none without any', async () => {
    const s = new ScriptedReview({ review: { ...review, unreadEdits: { count: 2, told: false } } });
    const told = s.commands.tellAgent!();
    expect(s.waiting('tellAgent')).toHaveLength(1);
    s.waiting('tellAgent')[0].answer();
    expect(await told).toEqual({ edits: 2, revision: 4n });
    expect(s.review).toMatchObject({ revision: 4n, unreadEdits: { count: 2, told: true } });

    const again = s.commands.tellAgent!();
    s.waiting('tellAgent')[0].answer();
    expect(await again).toEqual({ edits: 2, revision: 4n });
    expect(s.review.revision).toBe(4n);

    const none = new ScriptedReview({ review, answering: ['tellAgent'] });
    expect(await none.commands.tellAgent!()).toEqual({ edits: 0, revision: 3n });
    expect(none.review).toEqual(review);
  });

  it('tells the agent with the count its caller gives, or without the event', async () => {
    const s = new ScriptedReview({ review: { ...review, unreadEdits: { count: 2, told: false } } });
    const told = s.commands.tellAgent!();
    s.waiting('tellAgent')[0].answer(5, { event: false });
    // The revision its event comes with.
    expect(await told).toEqual({ edits: 5, revision: 4n });
    expect(s.review.unreadEdits).toEqual({ count: 2, told: false });
  });

  it('reads the settings and sets one as the instance would', async () => {
    const s = new ScriptedReview({ settings: [{ name: 'a', value: true }] });
    const set = s.settings.set('a', false);
    expect(s.waiting('setSetting')[0].args).toEqual(['a', false]);
    s.waiting('setSetting')[0].answer();
    await set;
    const read = s.settings.get();
    s.waiting('getSettings')[0].answer();
    expect(await read).toEqual([{ name: 'a', value: false }]);

    const unknown = s.settings.set('b', true);
    s.waiting('setSetting')[0].answer();
    await expect(unknown).rejects.toMatchObject({ code: ErrorCode.UNKNOWN_SETTING });
  });

  it('refuses a setting, leaving it as it was, and reads what its caller gives', async () => {
    const s = new ScriptedReview({ settings: [{ name: 'a', value: true }] });
    const refused = s.settings.set('a', false);
    s.waiting('setSetting')[0].refuse(ErrorCode.INTERNAL, 'disk full');
    await expect(refused).rejects.toEqual(new RequestError(ErrorCode.INTERNAL, 'disk full'));

    const kept = s.settings.get();
    s.waiting('getSettings')[0].answer();
    expect(await kept).toEqual([{ name: 'a', value: true }]);

    const given = s.settings.get();
    s.waiting('getSettings')[0].answer([{ name: 'a', value: false }]);
    expect(await given).toEqual([{ name: 'a', value: false }]);

    const unread = s.settings.get();
    s.waiting('getSettings')[0].refuse(ErrorCode.UNKNOWN_METHOD, 'no method');
    await expect(unread).rejects.toMatchObject({ code: ErrorCode.UNKNOWN_METHOD });
  });

  it('plays the unread edits’ events, and the agent picking up a conflict', () => {
    const conflicted: Thread = { ...commentThread(10n), kind: 'edit_conflict', conflict: { base: 'a', mine: 'b', theirs: 'c' }, pickedUp: false };
    const s = new ScriptedReview({ review: { ...review, threads: [conflicted] } });
    s.event({ kind: 'unreadEditsChanged', edits: { count: 1, told: false } });
    expect(s.view.review?.unreadEdits).toEqual({ count: 1, told: false });
    s.event({ kind: 'commentPickedUp', comments: [], threads: [10n] });
    s.event({ kind: 'unreadEditsChanged' });
    expect(s.view.review?.unreadEdits).toBeUndefined();
    expect(s.view.review?.threads[0].pickedUp).toBe(true);
  });
});
