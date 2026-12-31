// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { PlacementState, type Comment, type Thread } from '../api/threads';
import type { CachedReview } from '../cache/reviewCache';
import type { AnsweredComment, PendingComment } from '../cache/sentComments';
import {
  besideDoc,
  byAgent,
  byPressing,
  CIRCLE,
  collapsing,
  exploding,
  foldedBefore,
  foldedComments,
  inDocOrder,
  keptAcrossTaking,
  markerLines,
  newLabel,
  newNoun,
  panelFit,
  shownThreads,
  stack,
  stepOrder,
  threadState,
  unreadSteps,
  withCircles,
  withDrafts,
  type Card,
  type ShownThread,
  type ThreadsInput,
  type ThreadState,
} from './threadsModel';

const at = new Date('2026-12-06T10:00:00Z');

function comment(id: bigint, author: 'owner' | 'agent', text: string, pickedUp = false, thread = 7n): Comment {
  return { id, thread, author, text, createdAt: at, pickedUp };
}

function thread(id: bigint, comments: Comment[], over: Partial<Thread> = {}): Thread {
  return { id, kind: 'comment', anchor: { version: 1n, start: 0, end: 5, quote: 'Redis' }, createdAt: at, comments, ...over };
}

function review(threads: Thread[], over: Partial<CachedReview> = {}): CachedReview {
  return {
    review: 'r1',
    revision: 1n,
    docPath: 'spec.md',
    doc: {
      number: 2n,
      hash: 'h',
      recordedAt: at,
      content: 'Redis and Postgres',
      placements: threads.map((t) => ({ thread: t.id, version: 2n, state: PlacementState.UNCHANGED, start: 0, end: 5 })),
    },
    listening: false,
    ended: false,
    threads,
    others: [],
    openedAt: 0,
    ...over,
  };
}

const input = (r: CachedReview, over: Partial<ThreadsInput> = {}): ThreadsInput => ({
  review: r,
  pending: [],
  answered: [],
  seen: {},
  ...over,
});

const newThread = (delivery: string, version: bigint, text = 'Why?', after = 0n): PendingComment => ({
  delivery,
  comment: { kind: 'thread', review: 'r1', text, anchor: { version, start: 6, end: 9, quote: 'and' } },
  after,
});

const newReply = (delivery: string, text: string, t = 7n, after = 0n): PendingComment => ({
  delivery,
  comment: { kind: 'reply', review: 'r1', text, thread: t },
  after,
});

describe('the threads shown', () => {
  it('give each owner comment its delivery state: sending, waiting, then picked up', () => {
    const r = review([thread(7n, [comment(1n, 'owner', 'Why?', true), comment(2n, 'owner', 'And?')])]);
    const [t] = shownThreads(input(r, { pending: [newReply('d1', 'Hello?')] }));
    expect(t.comments.map((c) => [c.text, c.delivery])).toEqual([
      ['Why?', 'pickedUp'],
      ['And?', 'waiting'],
      ['Hello?', 'sending'],
    ]);
  });

  it('show a sent comment once, when the instance’s event for it comes before its acknowledgement', () => {
    const r = review([thread(7n, [comment(1n, 'owner', 'Why?'), comment(2n, 'owner', 'Same')]), thread(8n, [comment(3n, 'owner', 'New thread')], { anchor: { version: 2n, start: 6, end: 9, quote: 'and' } })]);
    const shown = shownThreads(input(r, { pending: [newReply('d1', 'Same'), newReply('d2', 'Same'), newThread('d3', 2n, 'New thread')] }));
    expect(shown.map((t) => t.key)).toEqual(['t7', 't8']);
    // One of the two replies with the same text arrived, the other is still sending.
    expect(shown[0].comments.map((c) => [c.text, c.delivery])).toEqual([
      ['Why?', 'waiting'],
      ['Same', 'waiting'],
      ['Same', 'sending'],
    ]);
  });

  it('show a sent comment as sending while the review only has older comments with its text', () => {
    const r = review([thread(7n, [comment(1n, 'owner', 'OK', true)]), thread(8n, [comment(2n, 'owner', 'New thread')], { anchor: { version: 2n, start: 6, end: 9, quote: 'and' } })]);
    const shown = shownThreads(input(r, { pending: [newReply('d1', 'OK', 7n, 2n), newThread('d2', 2n, 'New thread', 2n), { ...newReply('d3', 'OK'), after: undefined }] }));
    expect(shown.map((t) => t.key)).toEqual(['t7', 't8', 'sd2']);
    expect(shown[0].comments.map((c) => [c.text, c.delivery])).toEqual([
      ['OK', 'pickedUp'],
      ['OK', 'sending'],
      ['OK', 'sending'],
    ]);
  });

  it('show a comment the instance acknowledged as sending until the review holds the id its reply names, then as posted', () => {
    const answered: AnsweredComment[] = [
      { delivery: 'd1', comment: newThread('d1', 2n, 'Mine').comment, thread: 9n, id: 5n },
      { delivery: 'd2', comment: newReply('d2', 'Later').comment, thread: 7n, id: 4n },
    ];
    const shown = (r: CachedReview) => shownThreads(input(r, { answered })).map((t) => [t.key, t.delivery, t.comments.map((c) => [c.text, c.delivery])]);
    expect(shown(review([thread(7n, [comment(1n, 'owner', 'Why?')])]))).toEqual([
      ['t7', undefined, [['Why?', 'waiting'], ['Later', 'sending']]],
      ['sd1', 'd1', [['Mine', 'sending']]],
    ]);
    const held = review([
      thread(7n, [comment(1n, 'owner', 'Why?'), comment(4n, 'owner', 'Later')]),
      thread(9n, [comment(5n, 'owner', 'Mine', false, 9n)], { anchor: { version: 2n, start: 6, end: 9, quote: 'and' } }),
    ]);
    expect(shown(held)).toEqual([
      ['t7', undefined, [['Why?', 'waiting'], ['Later', 'waiting']]],
      ['t9', 'd1', [['Mine', 'waiting']]],
    ]);
  });

  it('name the sending thread each of the instance’s took the place of, whether its event or its acknowledgement came first', () => {
    const taken = (id: bigint, text: string) => thread(id, [comment(id * 10n, 'owner', text, false, id)], { anchor: { version: 2n, start: 6, end: 9, quote: 'and' } });
    const r = review([thread(7n, [comment(1n, 'owner', 'Why?')]), taken(8n, 'By event'), taken(9n, 'By acknowledgement')]);
    const answered = [{ delivery: 'd2', comment: newThread('d2', 2n, 'By acknowledgement').comment, thread: 9n, id: 90n }];
    const shown = shownThreads(input(r, { pending: [newThread('d1', 2n, 'By event')], answered }));
    expect(shown.map((t) => [t.key, t.delivery])).toEqual([
      ['t7', undefined],
      ['t8', 'd1'],
      ['t9', 'd2'],
    ]);
  });

  it('draw a sending thread on its selection on the version it was made on, and as placing on a newer one', () => {
    const r = review([]);
    const [same, older] = shownThreads(input(r, { pending: [newThread('d1', 2n), newThread('d2', 1n)] }));
    expect(same).toMatchObject({ key: 'sd1', where: { kind: 'placed', start: 6, end: 9 }, quote: 'and' });
    expect(same.comments).toEqual([{ key: 'sd1', author: 'owner', text: 'Why?', delivery: 'sending', isNew: false }]);
    expect(older.where).toEqual({ kind: 'placing' });
  });

  it('draw a thread only where the instance placed it in the version shown', () => {
    const t = thread(7n, [comment(1n, 'owner', 'Why?')]);
    const r = review([t]);
    r.doc!.placements = [{ thread: 7n, version: 2n, state: PlacementState.REWRITTEN, start: 3, end: 8 }];
    expect(shownThreads(input(r))[0].where).toEqual({ kind: 'placed', start: 3, end: 8, state: PlacementState.REWRITTEN });
    r.doc!.placements = [{ thread: 7n, version: 2n, state: PlacementState.DETACHED, start: 0, end: 0 }];
    expect(shownThreads(input(r))[0].where).toStrictEqual({ kind: 'detached' });
    r.doc!.placements = [{ thread: 7n, version: 2n, state: PlacementState.DETACHED, start: 0, end: 0, at: 12 }];
    expect(shownThreads(input(r))[0].where).toEqual({ kind: 'detached', at: 12 });
    r.doc!.placements = [{ thread: 7n, version: 1n, state: PlacementState.UNCHANGED, start: 0, end: 5 }];
    expect(shownThreads(input(r))[0].where).toEqual({ kind: 'placing' });
  });

  it('carry the version a thread was made on, and its passage’s text in the version shown only while placed there', () => {
    const r = review([thread(7n, [comment(1n, 'owner', 'Why?')])]);
    r.doc!.placements = [{ thread: 7n, version: 2n, state: PlacementState.REWRITTEN, start: 10, end: 18 }];
    const [t] = shownThreads(input(r));
    expect(t.version).toBe(1n);
    expect(t.now).toEqual({ version: 2n, text: 'Postgres' });
    r.doc!.placements = [{ thread: 7n, version: 2n, state: PlacementState.DETACHED, start: 0, end: 0, at: 12 }];
    expect(shownThreads(input(r))[0].now).toBeUndefined();
    r.doc!.placements = [{ thread: 7n, version: 1n, state: PlacementState.UNCHANGED, start: 0, end: 5 }];
    expect(shownThreads(input(r))[0].now).toBeUndefined();
  });

  it('say the agent is working on a thread whose latest owner comment it picked up without replying, while it isn’t listening', () => {
    const working = (comments: Comment[], over: Partial<CachedReview> = {}, pending: PendingComment[] = []) =>
      shownThreads(input(review([thread(7n, comments)], over), { pending }))[0].agentWorking;
    expect(working([comment(1n, 'owner', 'Why?', true)])).toBe(true);
    expect(working([comment(1n, 'owner', 'Why?', true)], { listening: true })).toBe(false);
    expect(working([comment(1n, 'owner', 'Why?', true)], { ended: true })).toBe(false);
    expect(working([comment(1n, 'owner', 'Why?', false)])).toBe(false);
    expect(working([comment(1n, 'owner', 'Why?', true), comment(2n, 'agent', 'Speed.')])).toBe(false);
    expect(working([comment(1n, 'owner', 'Why?', true), comment(2n, 'agent', 'Speed.'), comment(3n, 'owner', 'OK', true)])).toBe(true);
    expect(working([comment(1n, 'owner', 'Why?', true)], {}, [newReply('d1', 'More')])).toBe(false);
  });

  it('give a guest’s comment, once the owner sent it, the states the owner’s have, and leave one that waits out of them', () => {
    const guests = (id: bigint, over: Partial<Comment> = {}): Comment => ({ ...comment(id, 'owner', 'Hm'), author: 'guest', guestName: 'Ana', ...over });
    const owners = comment(1n, 'owner', 'Why?', true);
    const reply = comment(3n, 'agent', 'Speed.');
    const seen = { '7': 9n };
    const state = (comments: Comment[]) => {
      const [t] = shownThreads(input(review([thread(7n, comments)]), { seen }));
      return [t.comments.find((c) => c.author === 'guest')?.delivery, threadState(t), t.agentWorking];
    };
    expect(state([guests(2n, { waiting: true })])).toEqual(['held', 'quiet', false]);
    expect(state([guests(2n)])).toEqual(['waiting', 'waiting', false]);
    expect(state([guests(2n, { pickedUp: true })])).toEqual(['pickedUp', 'agentOnIt', true]);
    // The agent stays at work on what it has while another waits for the owner.
    expect(state([owners, guests(2n, { waiting: true })])).toEqual(['held', 'agentOnIt', true]);
    expect(state([owners, guests(2n, { pickedUp: true }), reply])).toEqual(['pickedUp', 'quiet', false]);
    // Sent only after the agent's reply, which came after it in the thread and doesn't answer it.
    expect(state([owners, guests(2n), reply])).toEqual(['waiting', 'waiting', false]);
    expect(state([owners, guests(2n, { pickedUp: true, sentAfter: 3n }), reply])).toEqual(['pickedUp', 'agentOnIt', true]);
    expect(state([owners, guests(2n, { pickedUp: true, sentAfter: 3n }), reply, comment(4n, 'agent', 'And cost.')])).toEqual(['pickedUp', 'quiet', false]);
  });

  it('show a guest’s comment this device sent to the agent as sending while the review has it waiting, ahead of an older answer', () => {
    const waits = (id: bigint): Comment => ({ ...comment(id, 'owner', 'Hm'), author: 'guest', guestName: 'Ana', waiting: true });
    const r = review([thread(7n, [waits(1n), waits(2n), comment(3n, 'agent', 'Speed.')])]);
    const [t] = shownThreads({ ...input(r, { seen: { '7': 9n } }), guestsSent: new Set([2n]) });
    expect(t.comments.map((c) => c.delivery)).toEqual(['held', 'sending', undefined]);
    expect(threadState(t)).toBe('sending');
  });

  it('show a new comment at the end of a thread ahead of what the agent has in it', () => {
    const waits: Comment = { ...comment(2n, 'owner', 'Hm'), author: 'guest', guestName: 'Ana', waiting: true };
    const state = (seen: Record<string, bigint>) => threadState(shownThreads(input(review([thread(7n, [comment(1n, 'owner', 'Why?', true), waits])]), { seen }))[0]);
    expect(state({})).toBe('newReply');
    expect(state({ '7': 2n })).toBe('agentOnIt');
  });

  it('give a guest the delivery of its own comments alone', () => {
    const guests = (id: bigint, own: boolean): Comment => ({ ...comment(id, 'owner', 'Hm'), author: 'guest', guestName: 'Ana', ...(own && { own, waiting: true }) });
    const r = review([thread(7n, [comment(1n, 'owner', 'Why?'), guests(2n, false), guests(3n, true)])], { sharing: { guest: true, shared: true, asksOwner: false, sendsOnArrival: false } });
    expect(shownThreads(input(r))[0].comments.map((c) => [c.delivery, c.isNew])).toEqual([
      [undefined, true],
      [undefined, true],
      ['held', false],
    ]);
  });

  it('give an open edit conflict with no comment the agent on it, as its card says it is merging it', () => {
    const conflict = { base: 'Redis', mine: 'Redis 7', theirs: 'Valkey' };
    const state = (comments: Comment[], over: Partial<Thread> = {}) =>
      threadState(shownThreads(input(review([thread(7n, comments, { kind: 'edit_conflict', conflict, ...over })])))[0]);
    expect(state([])).toBe('agentOnIt');
    expect(state([comment(1n, 'agent', 'Which one?')])).toBe('newReply');
    expect(state([], { resolved: { by: 'owner', at } })).toBe('quiet');
  });

  it('mark the agent’s comments new until the owner has seen them', () => {
    const r = review([thread(7n, [comment(1n, 'owner', 'Why?'), comment(2n, 'agent', 'Speed.'), comment(3n, 'agent', 'Also cost.')])]);
    const isNew = (seen: Record<string, bigint>) => shownThreads(input(r, { seen }))[0].comments.map((c) => c.isNew);
    expect(isNew({})).toEqual([false, true, true]);
    expect(isNew({ '7': 2n })).toEqual([false, false, true]);
    expect(shownThreads(input(r))[0].latestNews).toBe(3n);
  });

  it('count a thread the agent opened as unseen from its first comment, a new comment and not a reply, until the owner has seen it', () => {
    const r = review([thread(7n, [comment(1n, 'agent', 'Postgres instead?'), comment(2n, 'agent', 'It’s already deployed.')])]);
    const [opened] = shownThreads(input(r));
    expect(opened.comments.map((c) => c.isNew)).toEqual([true, true]);
    expect([byAgent(opened), threadState(opened), newNoun(opened), newLabel(opened)]).toEqual([true, 'newReply', 'comment', '2 new comments']);
    expect(newLabel({ ...opened, comments: opened.comments.slice(0, 1) })).toBe('1 new comment');
    // Once the opening comment is seen, what the agent adds is a reply, as in the owner's threads.
    const [read] = shownThreads(input(r, { seen: { '7': 1n } }));
    expect([byAgent(read), newNoun(read), newLabel(read)]).toEqual([true, 'reply', '1 new reply']);
    const [theirs] = shownThreads(input(review([thread(7n, [comment(1n, 'owner', 'Why?'), comment(2n, 'agent', 'Speed.'), comment(3n, 'agent', 'Also cost.')])])));
    expect([byAgent(theirs), newNoun(theirs), newLabel(theirs)]).toEqual([false, 'reply', '2 new replies']);
  });
});

describe('the drafts shown', () => {
  const r = review([thread(7n, [comment(1n, 'owner', 'Why?')]), thread(8n, [comment(2n, 'owner', 'Done?', false, 8n)], { resolved: { by: 'agent', at } })]);
  const replies = { '7': [{ kind: 'text' as const, text: 'Half' }], '8': [{ kind: 'text' as const, text: 'Late' }] };
  const anchor = (version: bigint) => ({ version, start: 6, end: 9, quote: 'and' });
  const comments = { d1: { anchor: anchor(2n), text: 'On this one' }, d2: { anchor: anchor(1n), text: 'On an older one' }, d3: { anchor: anchor(2n), text: 'Being written' } };

  it('mark the open threads with a reply draft, and follow with each new comment not sent but the one being written', () => {
    const shown = withDrafts(shownThreads(input(r)), { replies, comments }, 2n, 'd3');
    expect(shown.map((t) => [t.key, t.draft, t.where.kind])).toEqual([
      ['t7', 'reply', 'placed'],
      ['t8', undefined, 'placed'],
      ['ud1', 'comment', 'placed'],
      ['ud2', 'comment', 'placing'],
    ]);
    expect(shown[2]).toMatchObject({ quote: 'and', where: { start: 6, end: 9 }, comments: [{ author: 'owner', text: 'On this one' }] });
    expect(shown[2].id).toBeUndefined();
    expect(threadState(shown[2])).toBe('draft');
    expect(threadState(shown[0])).toBe('waiting');
  });
});

describe('the threads beside the doc', () => {
  const t = (key: string, over: Partial<ShownThread> = {}): ShownThread => ({
    key,
    kind: 'comment',
    quote: 'Redis',
    version: 1n,
    where: { kind: 'placed', start: 0, end: 5, state: PlacementState.UNCHANGED },
    comments: [{ key: 'c1', author: 'owner', text: 'Why?', isNew: false }],
    agentWorking: false,
    ...over,
  });
  const unseen = [
    { key: 'c1', author: 'owner' as const, text: 'Why?', isNew: false },
    { key: 'c2', author: 'agent' as const, text: 'Because.', isNew: true },
  ];
  const resolved = { resolved: { by: 'agent' as const } };
  const detached = { where: { kind: 'detached' as const } };

  it.each([
    ['an open thread', true, t('t1')],
    ['an open one waiting to be placed', true, t('t1', { where: { kind: 'placing' } })],
    ['a resolved one', false, t('t1', resolved)],
    ['a resolved one with an unseen reply', true, t('t1', { ...resolved, comments: unseen })],
    ['an open detached one with no point', true, t('t1', detached)],
    ['an open detached one with a point', true, t('t1', { where: { kind: 'detached', at: 4 } })],
    ['a resolved detached one', false, t('t1', { ...resolved, ...detached })],
    ['a resolved detached one with an unseen reply', true, t('t1', { ...resolved, ...detached, comments: unseen })],
    ['the open thread, resolved', true, t('active', resolved)],
  ])('%s: %s', (_, beside, thread) => {
    expect(besideDoc(thread, 'active')).toBe(beside);
  });

  it('hold no resolved one for its replies when the browser doesn’t keep which were seen', () => {
    expect(besideDoc(t('t1', { ...resolved, comments: unseen }), 'active', false)).toBe(false);
  });
});

describe('the doc’s order', () => {
  const t = (key: string, where: ShownThread['where']): ShownThread => ({ key, kind: 'comment', quote: 'Redis', version: 1n, where, comments: [], agentWorking: false });
  const placed = (key: string, start: number) => t(key, { kind: 'placed', start, end: start + 5, state: PlacementState.UNCHANGED });
  const threads = [
    t('nowhere', { kind: 'detached' }),
    placed('late', 50),
    t('placing', { kind: 'placing' }),
    t('point', { kind: 'detached', at: 20 }),
    placed('early', 10),
  ];

  it('puts a detached thread at the point where its passage was, and those nowhere in the doc last', () => {
    expect(inDocOrder(threads).map((t) => t.key)).toEqual(['early', 'point', 'late', 'nowhere', 'placing']);
  });

  it('gives a detached thread its line, as a passage has one, and one with no point the first block’s, ahead of those on it', () => {
    const rect = (top: number) => [{ top, left: 0, width: 10, height: 16 }];
    const positions = new Map([
      ['nowhere', rect(100)],
      ['early', rect(100)],
      ['point', rect(100)],
      ['late', rect(300)],
    ]);
    const lines = markerLines(threads, positions);
    expect(Array.from(lines, ([top, ts]) => [top, ts.map((t) => t.key)])).toEqual([
      [100, ['nowhere', 'early', 'point']],
      [300, ['late']],
    ]);
  });

  it('keeps a thread the instance took a sending one’s place with at the sending one’s position until the frame reports its own', () => {
    const rect = (top: number) => [{ top, left: 0, width: 10, height: 16 }];
    const taken = (id: bigint, delivery: string) => ({ ...placed(`t${id}`, 10), id, delivery });
    const threads = [taken(1n, 'd1'), taken(2n, 'd2'), taken(3n, 'd3'), placed('t4', 10)];
    const positions = new Map([
      ['sd1', rect(100)],
      ['sd2', rect(200)],
      ['t2', rect(250)],
    ]);
    expect([...keptAcrossTaking(positions, threads)]).toEqual([...positions, ['t1', rect(100)]]);
    const own = new Map([['t1', rect(100)]]);
    expect(keptAcrossTaking(own, threads)).toBe(own);
  });
});

describe('Previous and Next, and the Unread stepper', () => {
  const t = (key: string, start: number, over: Partial<ShownThread> = {}): ShownThread => ({
    key,
    kind: 'comment',
    quote: 'Redis',
    version: 1n,
    where: { kind: 'placed', start, end: start + 5, state: PlacementState.UNCHANGED },
    comments: [{ key: `${key}c1`, author: 'owner', text: 'Why?', isNew: false }],
    agentWorking: false,
    ...over,
  });
  const unseen = { comments: [{ key: 'c1', author: 'owner' as const, text: 'Why?', isNew: false }, { key: 'c2', author: 'agent' as const, text: 'Because.', isNew: true }] };
  const threads = [
    t('d', 30, { ...unseen, resolved: { by: 'agent' } }),
    t('a', 0),
    t('e', 0, { ...unseen, where: { kind: 'detached' } }),
    t('b', 10, unseen),
    t('ux', 10, { draft: 'comment' }),
    t('c', 20),
    t('f', 40, unseen),
  ];
  const beside = new Set(['a', 'b', 'c', 'd', 'e']);
  const keys = (ts: (ShownThread | undefined)[]) => ts.map((t) => t?.key);

  it('step through the threads in the doc’s order, a new comment not sent after the sent ones on its start, those with no passage last', () => {
    expect(keys(stepOrder(threads, undefined, undefined).order)).toEqual(['a', 'b', 'ux', 'c', 'd', 'f', 'e']);
    expect(stepOrder(threads, undefined, 'c').at).toBe(3);
    expect(stepOrder(threads, undefined, undefined).at).toBe(-1);
    // The new comment being written is the open one, before the other one not sent on its start by key.
    expect(stepOrder(threads, t('uw', 10, { draft: 'comment' }), 'c').at).toBe(2);
  });

  it('count the threads beside the doc with unseen replies, and with none open step to the first and the last of them', () => {
    const u = unreadSteps(stepOrder(threads, undefined, undefined), beside);
    expect(u.count).toBe(3);
    expect(keys([u.next, u.previous])).toEqual(['b', 'e']);
  });

  it('don’t count the open one, its replies unseen still, and step to those around it', () => {
    const u = unreadSteps(stepOrder(threads, undefined, 'd'), beside);
    expect(u.count).toBe(2);
    expect(keys([u.previous, u.next])).toEqual(['b', 'e']);
  });

  it('step from the place in the doc of an open one with nothing unseen', () => {
    const u = unreadSteps(stepOrder(threads, undefined, 'c'), beside);
    expect(u.count).toBe(3);
    expect(keys([u.previous, u.next])).toEqual(['b', 'd']);
  });

  it('wrap around: next from the last is the first, previous from the first the last', () => {
    expect(unreadSteps(stepOrder(threads, undefined, 'e'), beside).next?.key).toBe('b');
    expect(unreadSteps(stepOrder(threads, undefined, 'b'), beside).previous?.key).toBe('e');
  });

  it('wrap around from an open one with nothing unseen past the last', () => {
    const seen = threads.map((x) => (x.key === 'f' ? { ...x, comments: [] } : x));
    const u = unreadSteps(stepOrder(seen, undefined, 'f'), new Set(['b', 'd']));
    expect(u.count).toBe(2);
    expect(keys([u.previous, u.next])).toEqual(['d', 'b']);
  });

  it('count none, with no next nor previous, when the open one is the only one', () => {
    expect(unreadSteps(stepOrder(threads, undefined, 'b'), new Set(['a', 'b']))).toEqual({ count: 0, next: undefined, previous: undefined });
  });

  it('step to a detached thread at the point where its passage was', () => {
    const point = t('p', 0, { ...unseen, where: { kind: 'detached', at: 15 } });
    const u = unreadSteps(stepOrder([...threads, point], undefined, 'b'), new Set([...beside, 'p']));
    expect(u.count).toBe(3);
    expect(u.next?.key).toBe('p');
  });

  it('count none with no unseen reply beside the doc', () => {
    expect(unreadSteps(stepOrder(threads, undefined, undefined), new Set(['a', 'c']))).toEqual({ count: 0, next: undefined, previous: undefined });
  });
});

describe('the comments a card opened in the column folds', () => {
  // A comment by its key, new when the key says so.
  const shown = (key: string) => ({ key, author: 'agent' as const, text: key, isNew: key.startsWith('new') });
  const folds = (...keys: string[]) => [...foldedComments(keys.map(shown))];

  it.each([
    ['none of one comment', ['a'], []],
    ['none of two', ['a', 'b'], []],
    ['none of three', ['a', 'b', 'c'], []],
    ['the one between the first and the one before the latest', ['a', 'b', 'c', 'd'], ['b']],
    ['those between the first and the one before the latest', ['a', 'b', 'c', 'd', 'e'], ['b', 'c']],
    ['those before the one before the oldest new reply', ['a', 'b', 'c', 'd', 'new1', 'e', 'new2'], ['b', 'c']],
    ['none when the oldest new reply comes second', ['a', 'new1', 'b', 'c'], []],
    ['none when the oldest new reply comes third', ['a', 'b', 'new1', 'c'], []],
    ['those before the one before the latest when it is the only new reply', ['a', 'b', 'c', 'd', 'new1'], ['b', 'c']],
    ['those before the one before the latest whatever the first is', ['new0', 'b', 'c', 'd', 'e'], ['b', 'c']],
  ])('are %s', (_, keys, folded) => {
    expect(folds(...keys)).toEqual(folded);
  });

  it.each([
    ['those before the one before the comment a reference led to', ['a', 'b', 'c', 'd', 'e', 'f'], 'd', ['b']],
    ['none when that comment is the third', ['a', 'b', 'c', 'd', 'e'], 'c', []],
    ['those before the one before the oldest new reply when it comes before that comment', ['a', 'b', 'c', 'new1', 'd', 'e'], 'd', ['b']],
    ['those before the one before the latest when that comment is the first', ['a', 'b', 'c', 'd', 'e'], 'a', ['b', 'c']],
    ['those before the one before the latest when that comment is the latest', ['a', 'b', 'c', 'd', 'e'], 'e', ['b', 'c']],
  ])('are %s', (_, keys, at, folded) => {
    expect([...foldedComments(keys.map(shown), at)]).toEqual(folded);
  });

  it.each([
    ['those before the one before the comment a reference shows in the open card', ['b', 'c', 'd'], 'd', ['b']],
    ['none when that comment is the second', ['b', 'c', 'd'], 'b', []],
    ['all of them when that comment is the first, never folded', ['b', 'c', 'd'], 'a', ['b', 'c', 'd']],
    ['all of them when that comment is the latest, never folded', ['b', 'c', 'd'], 'e', ['b', 'c', 'd']],
  ])('keep %s', (_, folded, at, kept) => {
    expect([...foldedBefore(new Set(folded), ['a', 'b', 'c', 'd', 'e'].map(shown), at)]).toEqual(kept);
  });
});

describe('the column', () => {
  it('stacks boxes so none overlaps, each as close to its passage as the ones above allow', () => {
    const tops = stack([
      { key: 'b', top: 110, height: 50 },
      { key: 'a', top: 100, height: 50 },
      { key: 'c', top: 400, height: 50 },
    ]);
    expect(Object.fromEntries(tops)).toEqual({ a: 100, b: 158, c: 400 });
  });

  it('keeps the active box level with its passage, moving those above it up', () => {
    const tops = stack(
      [
        { key: 'a', top: 100, height: 50 },
        { key: 'b', top: 110, height: 50 },
        { key: 'c', top: 120, height: 50 },
      ],
      'b',
    );
    expect(Object.fromEntries(tops)).toEqual({ a: 52, b: 110, c: 168 });
  });

  it('never moves a box above the column’s top', () => {
    const tops = stack(
      [
        { key: 'a', top: 0, height: 50 },
        { key: 'b', top: 10, height: 50 },
      ],
      'b',
    );
    expect(Object.fromEntries(tops)).toEqual({ a: 0, b: 58 });
  });

  it('starts its boxes where told, the active one too, none counted as off its passage for it', () => {
    const boxes = [
      { key: 'a', top: 0, height: 50 },
      { key: 'b', top: 10, height: 50 },
      { key: 'c', top: 400, height: 50 },
    ];
    expect(Object.fromEntries(stack(boxes, undefined, 8, 300))).toEqual({ a: 300, b: 358, c: 416 });
    expect(Object.fromEntries(stack(boxes, 'b', 8, 300))).toEqual({ a: 300, b: 358, c: 416 });
    expect(collapsing(boxes, { point: 0, start: 300 })).toEqual(new Set());
  });
});

describe('a crowded column', () => {
  // Previews 120 tall, the active card 300, passages a line apart from 100 down.
  const cards = (keys: string[], over: Partial<Record<string, Partial<Card>>> = {}): Card[] =>
    keys.map((key, i) => ({ key, top: 100 + 16 * i, height: 120, ...over[key] }));
  // From a point by the passages, all as near to it, but where a test says otherwise.
  const collapsed = (cs: Card[], active?: string, point = 100) => [...collapsing(cs, { point, active })].sort();

  it('keeps two threads in one sentence as cards when nothing is around them', () => {
    expect(collapsed(cards(['a', 'b']).map((c) => ({ ...c, top: 100 })))).toEqual([]);
  });

  it('collapses five in one paragraph but the active one', () => {
    expect(collapsed(cards(['a', 'b', 'c', 'd', 'e'], { a: { height: 300 } }), 'a')).toEqual(['b', 'c', 'd', 'e']);
  });

  it('collapses the cards furthest from their passages until the rest fit, leaving a lone one further down a card', () => {
    const run = [...cards(['a', 'b', 'c', 'd']), { key: 'lone', top: 500, height: 120 }];
    // Stacked, the run pushes the lone card 112 below its passage.
    expect(stack(run).get('lone')).toBe(612);
    expect(collapsed(run)).toEqual(['c', 'd']);
  });

  it('puts a collapsed line’s circle in the column where its card would have been, taking a marker’s room', () => {
    const run = [...cards(['a', 'b', 'c', 'd']), { key: 'lone', top: 500, height: 120 }];
    const boxes = withCircles(run, collapsing(run, { point: 100 }));
    expect(Object.fromEntries(stack(boxes))).toEqual({ a: 100, b: 228, 'circle@132': 356, 'circle@148': 408, lone: 500 });
    // Threads on one line share its circle.
    const line = cards(['a', 'b']).map((c) => ({ ...c, top: 100 }));
    expect(withCircles(line, new Set(['a', 'b'])).map((b) => [b.key, b.height])).toEqual([['circle@100', CIRCLE]]);
  });

  it('collapses only cards stacked against a crowded one', () => {
    // b is written in and pushed far off its passage; further down, q sits 168 below its own, short of crowded.
    const run = cards(['a', 'b'], { b: { keep: true } }).map((c) => ({ ...c, top: 100, height: 240 }));
    const far = [
      { key: 'p', top: 1000, height: 160 },
      { key: 'q', top: 1000, height: 120 },
    ];
    expect(collapsed([...run, ...far])).toEqual(['a']);
  });

  it('never collapses a card being written in', () => {
    expect(collapsed(cards(['a', 'b', 'c']).map((c) => ({ ...c, top: 100 })))).toEqual(['c']);
    expect(collapsed(cards(['a', 'b', 'c'], { c: { keep: true } }).map((c) => ({ ...c, top: 100 })))).toEqual(['b']);
  });

  it('never collapses the active card, even pushed off its passage', () => {
    const cs = [
      { key: 'writing', top: 100, height: 400, keep: true },
      { key: 'a', top: 120, height: 300 },
    ];
    expect(stack(cs, 'a').get('a')).toBe(408);
    expect(collapsed(cs, 'a')).toEqual([]);
  });

  it('collapses the cards above the active one that push it off its passage', () => {
    // Room above it for one card, not two.
    const cs = cards(['a', 'b', 'c'], { c: { height: 300 } }).map((c) => ({ ...c, top: 200 }));
    expect(stack(cs, 'c').get('c')).toBe(256);
    expect(collapsed(cs, 'c')).toEqual(['a']);
  });

  describe('around a point', () => {
    // A thread every 60 px, from a at 100 to l at 760.
    const dense = cards([...'abcdefghijkl']).map((c, i) => ({ ...c, top: 100 + 60 * i }));
    const kept = (cs: Card[], point: number) => cs.map((c) => c.key).filter((k) => !collapsed(cs, undefined, point).includes(k));

    it('keeps the cards near it, wherever it is', () => {
      expect(kept(dense, 100)).toEqual(['a', 'b', 'c', 'e']);
      expect(kept(dense, 430)).toEqual(['e', 'f', 'g', 'i']);
      expect(kept(dense, 760)).toEqual(['h', 'i', 'k', 'l']);
    });

    it('counts an unread one as half as far', () => {
      const unread = (key: string) => dense.map((c) => (c.key === key ? { ...c, unread: true } : c));
      expect(kept(unread('g'), 760)).toContain('g');
      expect(kept(unread('a'), 760)).not.toContain('a');
    });

    it('collapses nothing where the column isn’t crowded, however far it is', () => {
      const sparse = dense.map((c, i) => ({ ...c, top: 100 + 128 * i }));
      expect(collapsed(sparse, undefined, 5000)).toEqual([]);
    });

    it.each([
      ['a line each', [0, 16, 32, 48, 64], 2],
      ['two lines, two and three', [0, 0, 56, 56, 56], 3],
      ['three lines', [0, 0, 56, 84, 84], 3],
      ['one line', [0, 0, 0, 0, 0], 2],
    ])('keeps as many of five threads within four lines, on %s, whatever side it is on', (_, lines, count) => {
      const five = cards([...'abcde']).map((c, i) => ({ ...c, top: 1000 + lines[i] }));
      // Every distance, as where it falls between the lines may matter.
      for (let point = 0; point <= 2000; point += 10) expect([point, kept(five, point).length]).toEqual([point, count]);
    });

    it('brings back those that turn out to fit, though a card that never collapses stays crowded', () => {
      const writing = [
        { key: 'tall', top: 100, height: 400, keep: true },
        { key: 'pushed', top: 110, height: 120, keep: true },
      ];
      const fits = { key: 'fits', top: 500, height: 120 };
      // Stacked against the crowded one, short of crowded itself.
      expect(Object.fromEntries(stack([...writing, fits]))).toEqual({ tall: 100, pushed: 508, fits: 636 });
      expect(collapsed([...writing, fits])).toEqual([]);
      expect(collapsed([...writing, fits, { key: 'not', top: 120, height: 120 }])).toEqual(['not']);
    });

    it('brings back the nearest first', () => {
      // Either a or b fits by c, not both.
      const cs = [
        { key: 'a', top: 220, height: 200 },
        { key: 'b', top: 320, height: 200 },
        { key: 'c', top: 420, height: 200 },
        { key: 'd', top: 420, height: 120 },
      ];
      expect(kept(cs, 700)).toEqual(['b', 'c']);
    });
  });
});

describe('an exploded circle', () => {
  // Five threads on one line, with room above: a and b stay cards, and c, d and e share a circle.
  const line: Card[] = ['a', 'b', 'c', 'd', 'e'].map((key) => ({ key, top: 1000, height: 120 }));
  const collapsed = (cs: Card[], active?: string) => [...collapsing(cs, { point: 1000, active })].sort();

  it('orders its threads from the most pressing, in the doc’s order among equals', () => {
    const states: ThreadState[] = ['quiet', 'draft', 'agentOnIt', 'waiting', 'quiet', 'sending', 'newReply', 'waiting'];
    const threads = states.map((state, i) => ({ state, i }));
    expect(byPressing(threads, (t) => t.state).map((t) => `${t.state} ${t.i}`)).toEqual([
      'newReply 6',
      'sending 5',
      'waiting 3',
      'waiting 7',
      'agentOnIt 2',
      'draft 1',
      'quiet 0',
      'quiet 4',
    ]);
  });

  it('stacks its cards in the order given, where its circle was among the cards', () => {
    expect(collapsed(line)).toEqual(['c', 'd', 'e']);
    const cards = exploding(line, ['e', 'c', 'd']);
    expect(Object.fromEntries(stack(cards))).toEqual({ a: 1000, b: 1128, e: 1256, c: 1384, d: 1512 });
    // Whatever fraction of a pixel apart their passages start on the line.
    const uneven = line.map((c, i) => ({ ...c, top: 1000 + i / 10 }));
    expect([...stack(exploding(uneven, ['e', 'c', 'd'])).keys()]).toEqual(['a', 'b', 'e', 'c', 'd']);
  });

  it('never collapses its cards while they are out, and collapses the cards stacked against them to make room', () => {
    const cards = exploding(line, ['e', 'c', 'd']);
    const out = collapsing(cards, { point: 1000 });
    expect([...out].sort()).toEqual(['a', 'b']);
    expect(Object.fromEntries(stack(withCircles(cards, out)))).toEqual({ 'circle@1000': 1000, e: 1052, c: 1180, d: 1308 });
  });

  it('keeps the others out while one of them is open, which sits level with its passage', () => {
    const open = line.map((c) => (c.key === 'c' ? { ...c, height: 300 } : c));
    expect(collapsed(open, 'c')).toEqual(['a', 'd', 'e']);
    const cards = exploding(open, ['e', 'c', 'd']);
    const out = collapsing(cards, { point: 1000, active: 'c' });
    expect([...out].sort()).toEqual(['a', 'b']);
    expect(Object.fromEntries(stack(withCircles(cards, out), 'c'))).toEqual({ 'circle@1000': 820, e: 872, c: 1000, d: 1308 });
  });

  it('leaves the column as it is for threads that are no longer in it', () => {
    expect(exploding(line, ['x'])).toEqual(line);
    expect(exploding(line, ['x', 'e', 'd']).map((c) => c.key)).toEqual(['a', 'b', 'c', 'e', 'd']);
  });
});

describe('a circle’s panel', () => {
  // The column's part of a window 800 tall.
  const area = { top: 0, bottom: 800 };
  const circle = (top: number) => ({ top, bottom: top + CIRCLE });

  it('opens down from the circle where it fits, taking at most the room below', () => {
    expect(panelFit(circle(100), area, 300)).toEqual({ up: false, max: 692 });
  });

  it('opens upward from the circle’s bottom near the window’s end', () => {
    expect(panelFit(circle(600), area, 300)).toEqual({ up: true, max: 636 });
  });

  it('opens upward near the column’s end, inside the window', () => {
    expect(panelFit(circle(300), { top: 0, bottom: 450 }, 300)).toEqual({ up: true, max: 336 });
  });

  it('opens down, cut to the room below, where neither way fits and there is more room below', () => {
    expect(panelFit(circle(300), area, 900)).toEqual({ up: false, max: 492 });
  });

  it('keeps a circle’s height where the column shows less', () => {
    expect(panelFit(circle(0), { top: 0, bottom: 30 }, 300).max).toBe(CIRCLE);
  });
});
