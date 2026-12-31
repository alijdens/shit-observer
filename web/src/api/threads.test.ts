// @vitest-environment node
import 'fake-indexeddb/auto';

import { create, fromBinary, toBinary, type DescMessage, type MessageInitShape } from '@bufbuild/protobuf';
import { anyPack, anyUnpack, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';

import { EditDocRequestSchema, EditDocResponseSchema, TellAgentRequestSchema, TellAgentResponseSchema } from '../protogen/shit/app/v1/edit_pb';
import { ErrorCode, RequestSchema, ResponseSchema } from '../protogen/shit/app/v1/envelope_pb';
import { SendGuestCommentsRequestSchema, SendGuestCommentsResponseSchema } from '../protogen/shit/app/v1/share_pb';
import { DeliveryAckSchema } from '../protogen/shit/channel/v1/channel_pb';
import {
  Author,
  CreateFileThreadRequestSchema,
  CreateFileThreadResponseSchema,
  CreateThreadRequestSchema,
  CreateThreadResponseSchema,
  RenderBlock,
  ReopenThreadRequestSchema,
  ReopenThreadResponseSchema,
  ReplyRequestSchema,
  ReplyResponseSchema,
  ReportRenderProblemRequestSchema,
  ReportRenderProblemResponseSchema,
  ResolveThreadRequestSchema,
  ResolveThreadResponseSchema,
  ThreadKind,
  ThreadPlacementSchema,
  ThreadSchema,
} from '../protogen/shit/app/v1/thread_pb';
import { acknowledge, nextRequest, setup } from './testing';
import {
  createFileThread,
  createThread,
  PlacementState,
  reopenThread,
  repliedRevision,
  reply,
  reportRenderProblem,
  resolveThread,
  sentComment,
  sentCommentOutcome,
  thread,
  threadPlacement,
} from './threads';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

const createdAt = new Date('2026-12-06T10:00:00Z');
const resolvedAt = new Date('2026-12-06T10:05:00Z');
const commentMessage = (id: bigint, author: Author, text: string) => ({
  id,
  thread: 7n,
  author,
  text,
  createdAt: timestampFromDate(createdAt),
});
const threadMessage = {
  id: 7n,
  kind: ThreadKind.COMMENT,
  anchor: { version: 1n, start: 15n, end: 24n, quote: '**Redis**' },
  placement: { thread: 7n, version: 3n, state: PlacementState.UNCHANGED, start: 23n, end: 32n },
  createdAt: timestampFromDate(createdAt),
  comments: [commentMessage(1n, Author.OWNER, 'Why Redis?'), commentMessage(2n, Author.AGENT, 'Speed.')],
};
const wantThread = {
  id: 7n,
  kind: 'comment',
  anchor: { version: 1n, start: 15, end: 24, quote: '**Redis**' },
  placement: { thread: 7n, version: 3n, state: PlacementState.UNCHANGED, start: 23, end: 32 },
  createdAt,
  comments: [
    { id: 1n, thread: 7n, author: 'owner', text: 'Why Redis?', createdAt, pickedUp: false },
    { id: 2n, thread: 7n, author: 'agent', text: 'Speed.', createdAt, pickedUp: false },
  ],
};

describe('thread commands', () => {
  it('creates a thread on an anchor', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const created = createThread(client, 'r1', { version: 1n, start: 15, end: 24, quote: '**Redis**' }, 'Why Redis?');
    const request = await acknowledge(instance, 'CreateThread', CreateThreadResponseSchema, { thread: 7n, comment: 1n, revision: 4n });
    expect(anyUnpack(request.params!, CreateThreadRequestSchema)).toMatchObject({
      review: 'r1',
      anchor: { version: 1n, start: 15n, end: 24n, quote: '**Redis**' },
      text: 'Why Redis?',
    });
    expect(await created).toEqual({ thread: 7n, comment: 1n, revision: 4n });
  });

  it('creates a thread on another file by its path', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const created = createFileThread(client, 'r1', 'docs/plan.md', { version: 2n, start: 12, end: 21, quote: '**Redis**' }, 'Why Redis?');
    const request = await acknowledge(instance, 'CreateFileThread', CreateFileThreadResponseSchema, { thread: 8n, comment: 2n, revision: 5n });
    expect(anyUnpack(request.params!, CreateFileThreadRequestSchema)).toMatchObject({
      review: 'r1',
      path: 'docs/plan.md',
      anchor: { version: 2n, start: 12n, end: 21n, quote: '**Redis**' },
      text: 'Why Redis?',
    });
    expect(await created).toEqual({ thread: 8n, comment: 2n, revision: 5n });
  });

  it('replies', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const replied = reply(client, 'r1', 7n, 'And?');
    const request = await acknowledge(instance, 'Reply', ReplyResponseSchema, { comment: 3n, revision: 5n });
    expect(anyUnpack(request.params!, ReplyRequestSchema)).toMatchObject({ review: 'r1', thread: 7n, text: 'And?' });
    expect(await replied).toEqual({ comment: 3n, revision: 5n });
  });

  it('resolves and reopens', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const resolved = resolveThread(client, 'r1', 7n);
    let request = await acknowledge(instance, 'ResolveThread', ResolveThreadResponseSchema, { revision: 6n });
    expect(anyUnpack(request.params!, ResolveThreadRequestSchema)).toMatchObject({ review: 'r1', thread: 7n, blockDraws: false });
    expect(await resolved).toBe(6n);

    const reopened = reopenThread(client, 'r1', 7n);
    request = await acknowledge(instance, 'ReopenThread', ReopenThreadResponseSchema, { revision: 7n });
    expect(anyUnpack(request.params!, ReopenThreadRequestSchema)).toMatchObject({ review: 'r1', thread: 7n });
    expect(await reopened).toBe(7n);
  });

  it('reports a render problem', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const anchor = { version: 2n, start: 0, end: 20, quote: '```mermaid\ngraph\n```' };
    const reported = reportRenderProblem(client, 'r1', anchor, 'mermaid', 'Parse error');
    const request = await acknowledge(instance, 'ReportRenderProblem', ReportRenderProblemResponseSchema, {
      thread: 7n,
      comment: 1n,
      opened: true,
      revision: 3n,
    });
    expect(anyUnpack(request.params!, ReportRenderProblemRequestSchema)).toMatchObject({
      review: 'r1',
      anchor: { version: 2n, start: 0n, end: 20n, quote: anchor.quote },
      block: RenderBlock.MERMAID,
      error: 'Parse error',
    });
    expect(await reported).toEqual({ thread: 7n, comment: 1n, opened: true, revision: 3n });
  });

  it('resolves a render problem as the device', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const resolved = resolveThread(client, 'r1', 7n, true);
    const request = await acknowledge(instance, 'ResolveThread', ResolveThreadResponseSchema, { revision: 2n });
    expect(anyUnpack(request.params!, ResolveThreadRequestSchema)).toMatchObject({ review: 'r1', thread: 7n, blockDraws: true });
    expect(await resolved).toBe(2n);
  });

  it('rejects with the error the instance answered', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const replied = expect(reply(client, 'r1', 7n, 'late')).rejects.toMatchObject({ code: ErrorCode.FAILED_PRECONDITION });
    const { request, delivery } = await nextRequest(instance);
    const res = create(ResponseSchema, {
      id: request.id,
      outcome: { case: 'error', value: { code: ErrorCode.FAILED_PRECONDITION, message: 'review "r1" ended: it is read-only' } },
    });
    await instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: delivery!, reply: anyPack(ResponseSchema, res) }));
    await replied;
  });
});

describe('repliedRevision', () => {
  const request = <I extends DescMessage>(method: string, schema: I, params: MessageInitShape<I>) =>
    create(RequestSchema, { id: 'q1', method, params: anyPack(schema, create(schema, params)) });
  const result = <O extends DescMessage>(schema: O, value: MessageInitShape<O>) =>
    create(ResponseSchema, { id: 'q1', outcome: { case: 'result', value: anyPack(schema, create(schema, value)) } });

  it.each([
    ['CreateThread', request('CreateThread', CreateThreadRequestSchema, { review: 'r1' }), result(CreateThreadResponseSchema, { revision: 5n })],
    ['CreateFileThread', request('CreateFileThread', CreateFileThreadRequestSchema, { review: 'r1' }), result(CreateFileThreadResponseSchema, { revision: 5n })],
    ['Reply', request('Reply', ReplyRequestSchema, { review: 'r1' }), result(ReplyResponseSchema, { revision: 5n })],
    ['ReportRenderProblem', request('ReportRenderProblem', ReportRenderProblemRequestSchema, { review: 'r1' }), result(ReportRenderProblemResponseSchema, { revision: 5n })],
    ['ResolveThread', request('ResolveThread', ResolveThreadRequestSchema, { review: 'r1' }), result(ResolveThreadResponseSchema, { revision: 5n })],
    ['ReopenThread', request('ReopenThread', ReopenThreadRequestSchema, { review: 'r1' }), result(ReopenThreadResponseSchema, { revision: 5n })],
    ['EditDoc', request('EditDoc', EditDocRequestSchema, { review: 'r1' }), result(EditDocResponseSchema, { revision: 5n })],
    ['TellAgent', request('TellAgent', TellAgentRequestSchema, { review: 'r1' }), result(TellAgentResponseSchema, { revision: 5n })],
    ['SendGuestComments', request('SendGuestComments', SendGuestCommentsRequestSchema, { review: 'r1' }), result(SendGuestCommentsResponseSchema, { revision: 5n })],
  ])('reads the review and revision of a %s reply', (_, req, res) => {
    expect(repliedRevision(req, res)).toEqual({ review: 'r1', revision: 5n });
  });

  it('reads nothing from a refusal, or from another command', () => {
    const refused = create(ResponseSchema, { id: 'q1', outcome: { case: 'error', value: { code: ErrorCode.FAILED_PRECONDITION, message: 'ended' } } });
    expect(repliedRevision(request('Reply', ReplyRequestSchema, { review: 'r1' }), refused)).toBeUndefined();
    expect(repliedRevision(request('Other', ReplyRequestSchema, { review: 'r1' }), result(ReplyResponseSchema, { revision: 5n }))).toBeUndefined();
  });
});

describe('sent comments', () => {
  const request = <I extends DescMessage>(method: string, schema: I, params: MessageInitShape<I>) =>
    create(RequestSchema, { id: 'q1', method, params: anyPack(schema, create(schema, params)) });
  const result = <O extends DescMessage>(schema: O, value: MessageInitShape<O>) =>
    create(ResponseSchema, { id: 'q1', outcome: { case: 'result', value: anyPack(schema, create(schema, value)) } });
  const anchor = { version: 2n, start: 12n, end: 21n, quote: '**Redis**' };

  it('read a new thread’s comment on another file with its path, and one on the shared doc with none', () => {
    const onFile = request('CreateFileThread', CreateFileThreadRequestSchema, { review: 'r1', path: 'docs/plan.md', anchor, text: 'Why?' });
    expect(sentComment(onFile)).toEqual({ kind: 'thread', review: 'r1', text: 'Why?', anchor: { version: 2n, start: 12, end: 21, quote: '**Redis**' }, path: 'docs/plan.md' });
    const onDoc = request('CreateThread', CreateThreadRequestSchema, { review: 'r1', anchor, text: 'Why?' });
    expect(sentComment(onDoc)).toEqual({ kind: 'thread', review: 'r1', text: 'Why?', anchor: { version: 2n, start: 12, end: 21, quote: '**Redis**' } });
  });

  it('read the ids the instance made for a thread on another file', () => {
    expect(sentCommentOutcome(result(CreateFileThreadResponseSchema, { thread: 8n, comment: 2n, revision: 5n }))).toEqual({ thread: 8n, comment: 2n });
  });
});

describe('threads', () => {
  it('read a thread as the instance sent it', () => {
    expect(thread(create(ThreadSchema, threadMessage))).toEqual(wantThread);
    const resolved = create(ThreadSchema, { ...threadMessage, resolvedBy: Author.OWNER, resolvedAt: timestampFromDate(resolvedAt) });
    expect(thread(resolved)).toEqual({ ...wantThread, resolved: { by: 'owner', at: resolvedAt } });
  });

  it('read a render problem’s reports as the device’s, never the owner’s', () => {
    const chrome = { id: 'b1', description: 'Chrome on Android' };
    const m = create(ThreadSchema, {
      ...threadMessage,
      kind: ThreadKind.RENDER_PROBLEM,
      reporter: chrome,
      comments: [{ ...commentMessage(1n, Author.DEVICE, "Mermaid couldn't draw this diagram: Parse error"), device: chrome }],
    });
    expect(thread(m)).toMatchObject({
      kind: 'render_problem',
      reporter: chrome,
      comments: [{ author: 'device', device: chrome, text: "Mermaid couldn't draw this diagram: Parse error" }],
    });
  });

  it('read an edit conflict’s texts, and whether the agent picked it up', () => {
    const conflict = { base: 'The relay keeps little state.', mine: 'The relay keeps no state.', theirs: 'The relay keeps some state.' };
    const m = create(ThreadSchema, { ...threadMessage, kind: ThreadKind.EDIT_CONFLICT, conflict, pickedUp: true, comments: [] });
    expect(thread(m)).toEqual({ ...wantThread, kind: 'edit_conflict', conflict, pickedUp: true, comments: [] });
    expect(thread(create(ThreadSchema, { ...threadMessage, conflict, pickedUp: true }))).not.toHaveProperty('conflict');
  });

  it('read a guest’s comment with its name on one line and cut, and those of others as no guest’s', () => {
    const guests = { ...commentMessage(1n, Author.GUEST, 'Hm'), guestName: ` Ana\n${'x'.repeat(80)}`, waiting: true, own: true };
    const sent = create(ThreadSchema, { ...threadMessage, comments: [guests, { ...commentMessage(2n, Author.AGENT, 'Speed.'), guestName: 'Ana', own: true }] });
    const [first, second] = thread(sent).comments;
    expect(first).toMatchObject({ author: 'guest', guestName: `Ana ${'x'.repeat(56)}`, waiting: true, own: true });
    expect(second).toEqual({ ...second, author: 'agent' });
    expect(second).not.toHaveProperty('guestName');
    expect(second).not.toHaveProperty('own');
  });

  it('read an author, a kind or a resolver this app doesn’t know, as a newer shit may send, as unknown', () => {
    const newer = 99;
    const sent = create(ThreadSchema, {
      ...threadMessage,
      kind: newer as ThreadKind,
      reporter: { id: 'b1', description: 'Chrome on Android' },
      comments: [{ ...commentMessage(1n, newer as Author, 'From someone new'), device: { id: 'b1', description: 'Chrome on Android' } }],
      resolvedBy: newer as Author,
      resolvedAt: timestampFromDate(resolvedAt),
    });
    const m = fromBinary(ThreadSchema, toBinary(ThreadSchema, sent));
    expect(m.kind).toBe(newer);
    const t = thread(m);
    expect(t).toMatchObject({ kind: 'unknown', resolved: { by: 'unknown' }, comments: [{ author: 'unknown', text: 'From someone new' }] });
    expect(t.reporter).toBeUndefined();
    expect(t.comments[0].device).toBeUndefined();
  });
});

describe('placements', () => {
  it('carry where a detached thread’s passage was, and no point when the instance sent none', () => {
    const detached = { thread: 7n, version: 3n, state: PlacementState.DETACHED };
    expect(threadPlacement(create(ThreadPlacementSchema, { ...detached, lostAt: 0n }))).toEqual({ ...detached, start: 0, end: 0, at: 0 });
    expect(threadPlacement(create(ThreadPlacementSchema, detached))).toStrictEqual({ ...detached, start: 0, end: 0 });
  });
});
