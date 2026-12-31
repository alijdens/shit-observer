// How the comments the owner sends reach the instance and come back: what the page shows of them for a
// given state is ReviewScreen's (ReviewScreenNewThreads, ReviewScreenReplies).
import { anyUnpack } from '@bufbuild/protobuf/wkt';
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { event, eventMessage, nextRequest, setup } from '../api/testing';
import { createThread } from '../api/threads';
import { DraftKeeper } from '../cache/drafts';
import { ReviewCache } from '../cache/reviewCache';
import { SentComments } from '../cache/sentComments';
import { Deliveries } from '../channel/delivery';
import { boxMarkdown, typeInBox } from '../commentEditor/testing';
import { EditDocRequestSchema, EditDocResponseSchema } from '../protogen/shit/app/v1/edit_pb';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { DocChangedSchema } from '../protogen/shit/app/v1/review_pb';
import { GuestCommentsSentSchema, SendGuestCommentsRequestSchema, SendGuestCommentsResponseSchema } from '../protogen/shit/app/v1/share_pb';
import {
  Author,
  CreateThreadRequestSchema,
  CreateThreadResponseSchema,
  PlacementState,
  ReopenThreadRequestSchema,
  ReplyRequestSchema,
  ResolveThreadRequestSchema,
  ThreadCreatedSchema,
} from '../protogen/shit/app/v1/thread_pb';
import {
  acknowledge,
  commentMessage,
  commentOnSpec,
  docVersion,
  frameReady,
  fromFrame,
  highlights,
  live,
  nextOf,
  phone,
  selectSpec,
  start,
  subscribe,
  threadMessage,
} from './testing';

it('an edit made from a phone’s tap is sent to the instance, and its field closes on the outcome', async () => {
  phone();
  const load = vi.spyOn(DraftKeeper.prototype, 'load');
  onTestFinished(() => load.mockRestore());
  const { instance } = await live([], { takesEdits: true });
  // No block opens before the drafts are read, which may hold an edit.
  await waitFor(() => expect(load).toHaveBeenCalled());
  await act(async () => void (await load.mock.results[0].value));
  selectSpec();
  act(() => screen.getByRole('button', { name: 'Edit options' }).click());
  act(() => screen.getByRole('menuitem', { name: 'Edit heading' }).click());
  fromFrame({ kind: 'edit-save', id: 1, text: '# Spec, edited' });
  const sent = await nextOf(instance, 'EditDoc');
  expect(anyUnpack(sent.request.params!, EditDocRequestSchema)).toMatchObject({
    review: 'r1',
    baseVersion: 2n,
    range: { start: 0n, end: 9n },
    oldText: '# Spec v2',
    newText: '# Spec, edited',
  });
  await acknowledge(instance, sent, { schema: EditDocResponseSchema, value: { outcome: { case: 'saved', value: { version: 3n } }, revision: 4n } });
  expect(screen.getByRole('group', { name: 'Editing' })).toBeInTheDocument();
  await event(instance, 4n, DocChangedSchema, { change: { case: 'version', value: docVersion(3n, '# Spec, edited') } }, 'r1');
  await waitFor(() => expect(screen.queryByRole('group', { name: 'Editing' })).not.toBeInTheDocument());
});

describe('threads', () => {
  it('are sent as the owner wrote them, show as sending, then as the instance’s once it takes them', async () => {
    const { instance } = await live();
    commentOnSpec('Rename it?');
    const sent = await nextOf(instance, 'CreateThread');
    expect(anyUnpack(sent.request.params!, CreateThreadRequestSchema)).toMatchObject({
      review: 'r1',
      text: 'Rename it?',
      anchor: { version: 2n, start: 2n, end: 6n, quote: 'Spec' },
    });
    expect(await screen.findByText('Sending…')).toBeInTheDocument();

    await acknowledge(instance, sent, { schema: CreateThreadResponseSchema, value: { thread: 7n, comment: 1n, revision: 4n } });
    await event(instance, 4n, ThreadCreatedSchema, { thread: threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Rename it?')]) });
    expect(await screen.findByText('Not picked up yet')).toBeInTheDocument();
    expect(screen.getAllByText('Rename it?')).toHaveLength(1);
    expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
  });

  it('put back a comment this browser couldn’t keep, saying it wasn’t sent', async () => {
    await live();
    const send = vi.spyOn(Deliveries.prototype, 'send').mockRejectedValue(new DOMException('storage is full', 'QuotaExceededError'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => {
      send.mockRestore();
      logged.mockRestore();
    });

    commentOnSpec('Kept here');
    const composer = await screen.findByRole('form', { name: 'New comment' });
    expect(boxMarkdown(within(composer).getByRole('textbox', { name: 'Comment' }))).toBe('Kept here');
    expect(within(composer).getByRole('alert')).toHaveTextContent('Not sent');
  });

  it('keep a comment written while the relay says the instance is offline pending, and send it once it is back', async () => {
    const first = await live();
    first.instance.close();
    await first.page.offline();
    await screen.findByRole('status', { name: 'Viewing the offline version' });
    commentOnSpec('Written offline');
    expect(await screen.findByText('Sending…')).toBeInTheDocument();
    await first.page.offline();

    const { request } = await nextOf(await first.page.accept(), 'CreateThread');
    expect(anyUnpack(request.params!, CreateThreadRequestSchema)).toMatchObject({ text: 'Written offline' });
  });

  it('keep a comment written offline through a reload, and send it once connected', async () => {
    const first = await live();
    first.instance.close();
    await first.page.unreachable();
    await screen.findByRole('status', { name: 'Viewing the offline version' });
    commentOnSpec('Written offline');
    expect(await screen.findByText('Sending…')).toBeInTheDocument();
    first.page.unmount();

    const page = await start(undefined, '/r/r1', undefined, first.page.peers);
    await page.unreachable();
    expect(await screen.findByText('Written offline')).toBeInTheDocument();
    expect(screen.getByText('Sending…')).toBeInTheDocument();
    const instance = await page.accept();
    const sent = await nextOf(instance, 'CreateThread');
    expect(anyUnpack(sent.request.params!, CreateThreadRequestSchema)).toMatchObject({ text: 'Written offline' });

    // Taken as the tab that sent it would take it.
    await acknowledge(instance, sent, { schema: CreateThreadResponseSchema, value: { thread: 7n, comment: 1n, revision: 4n } });
    await event(instance, 4n, ThreadCreatedSchema, { thread: threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Written offline')]) });
    expect(await screen.findByText('Not picked up yet')).toBeInTheDocument();
    expect(screen.getAllByText('Written offline')).toHaveLength(1);
    expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
  });

  it('keep a comment the instance refused for another reason, with its text and the instance’s, until dismissed', async () => {
    const first = await live();
    commentOnSpec('Far too long');
    await acknowledge(first.instance, await nextOf(first.instance, 'CreateThread'), {
      code: ErrorCode.FAILED_PRECONDITION,
      message: 'A comment can be at most 20,000 characters',
    });
    const notice = await screen.findByRole('region', { name: 'Comments not delivered' });
    expect(notice).toHaveTextContent('Far too long');
    first.page.unmount();

    const page = await start(undefined, '/r/r1', undefined, first.page.peers);
    await page.unreachable();
    const kept = await screen.findByRole('region', { name: 'Comments not delivered' });
    expect(kept).toHaveTextContent('Not delivered: A comment can be at most 20,000 characters. Your comment:');
    expect(kept).toHaveTextContent('Far too long');
    act(() => within(kept).getByRole('button', { name: 'Dismiss' }).click());
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Comments not delivered' })).not.toBeInTheDocument());
  });

  it('show a comment another tab of the browser sent as sending, without a reload', async () => {
    const { page } = await live();
    const otherTab = await setup(page.peers);
    void createThread(otherTab.client, 'r1', { version: 2n, start: 2, end: 6, quote: 'Spec' }, 'From the other tab').catch(() => {});
    expect(await screen.findByText('From the other tab')).toBeInTheDocument();
    expect(screen.getByText('Sending…')).toBeInTheDocument();
  });

  it('show a comment another tab sent as posted once its event comes, when the other tab’s connection got the acknowledgement', async () => {
    const { page, instance } = await live();
    const otherTab = await setup(page.peers);
    const otherInstance = await otherTab.connect();
    const created = createThread(otherTab.client, 'r1', { version: 2n, start: 2, end: 6, quote: 'Spec' }, 'From the other tab');
    expect(await screen.findByText('Sending…')).toBeInTheDocument();
    // A bare client, the other tab records nothing about the comment it sent: this tab can tell the
    // event's thread is that comment only once told of the acknowledgement, which it reads the comments
    // sent again for.
    const pending = vi.spyOn(SentComments.prototype, 'pending');
    const undelivered = vi.spyOn(ReviewCache.prototype, 'undelivered');
    onTestFinished(() => {
      pending.mockRestore();
      undelivered.mockRestore();
    });
    await acknowledge(otherInstance, await nextOf(otherInstance, 'CreateThread'), {
      schema: CreateThreadResponseSchema,
      value: { thread: 7n, comment: 1n, revision: 4n },
    });
    await created;
    await waitFor(() => expect(pending).toHaveBeenCalled());
    await act(() => Promise.all([pending.mock.results.at(-1)!.value, undelivered.mock.results.at(-1)!.value]));

    await event(instance, 4n, ThreadCreatedSchema, { thread: threadMessage(7n, [commentMessage(1n, Author.OWNER, 'From the other tab')]) });
    expect(await screen.findByText('Not picked up yet')).toBeInTheDocument();
    expect(screen.getAllByText('From the other tab')).toHaveLength(1);
    expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
    otherInstance.close();
    otherTab.client.close();
  });

  it('ask for the events after the review’s revision when an acknowledgement names a later one and its event doesn’t come, keeping the open thread and its reply', async () => {
    const { page, instance } = await live([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])], {}, undefined, 0);
    const open = screen.getByRole('article', { name: 'Thread on “Spec”' });
    act(() => open.click());
    typeInBox(within(open).getByRole('textbox', { name: 'Reply' }), 'Half a reply');
    const otherTab = await setup(page.peers);
    const otherInstance = await otherTab.connect();
    const created = createThread(otherTab.client, 'r1', { version: 2n, start: 2, end: 6, quote: 'Spec' }, 'From the other tab');
    expect(await screen.findByText('Sending…')).toBeInTheDocument();
    await acknowledge(otherInstance, await nextOf(otherInstance, 'CreateThread'), {
      schema: CreateThreadResponseSchema,
      value: { thread: 8n, comment: 2n, revision: 4n },
    });
    await created;
    // This tab's connection sends the outbox too; the other tab's took the acknowledgement.
    expect((await nextRequest(instance)).request.method).toBe('CreateThread');

    const t8 = threadMessage(8n, [commentMessage(2n, Author.OWNER, 'From the other tab', false, 8n)]);
    const since = await subscribe(instance, {
      state: { case: 'events', value: { revision: 4n, events: [eventMessage(4n, ThreadCreatedSchema, { thread: t8 })] } },
    });
    expect(since).toBe(3n);
    await waitFor(() => expect(screen.queryByText('Sending…')).not.toBeInTheDocument());
    expect(screen.getAllByText('From the other tab')).toHaveLength(1);
    expect(boxMarkdown(within(open).getByRole('textbox', { name: 'Reply' }))).toBe('Half a reply');
    expect(screen.queryByRole('status', { name: 'Viewing the offline version' })).not.toBeInTheDocument();
    otherInstance.close();
    otherTab.client.close();
  });

  it('keep a comment from a tab that closed before the instance answered, when this tab’s connection gets the refusal', async () => {
    const { page, instance } = await live();
    const otherTab = await setup(page.peers);
    const otherInstance = await otherTab.connect();
    void createThread(otherTab.client, 'r1', { version: 2n, start: 2, end: 6, quote: 'Spec' }, 'Sent, then closed').catch(() => {});
    expect((await nextRequest(otherInstance)).request.method).toBe('CreateThread');
    otherInstance.close();
    otherTab.client.close();

    await acknowledge(instance, await nextOf(instance, 'CreateThread'), { code: ErrorCode.FAILED_PRECONDITION, message: 'the review ended' });
    const notice = await screen.findByRole('region', { name: 'Comments not delivered' });
    expect(notice).toHaveTextContent('Sent, then closed');
    expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
  });

  it('take replies, and resolve and reopen', async () => {
    const { instance } = await live([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      { ...threadMessage(8n, [commentMessage(2n, Author.OWNER, 'Settled', false, 8n)], PlacementState.UNCHANGED, 'Done'), resolvedBy: Author.AGENT },
    ]);
    const open = screen.getByRole('article', { name: 'Thread on “Spec”' });
    act(() => open.click());
    typeInBox(within(open).getByRole('textbox', { name: 'Reply' }), 'Well?');
    act(() => within(open).getByRole('button', { name: 'Reply' }).click());
    const replied = await nextOf(instance, 'Reply');
    expect(anyUnpack(replied.request.params!, ReplyRequestSchema)).toMatchObject({ review: 'r1', thread: 7n, text: 'Well?' });
    expect(await within(open).findByText('Sending…')).toBeInTheDocument();

    act(() => within(open).getByRole('button', { name: 'Resolve' }).click());
    expect(anyUnpack((await nextOf(instance, 'ResolveThread')).request.params!, ResolveThreadRequestSchema)).toMatchObject({ thread: 7n });

    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    act(() => screen.getByRole('tab', { name: 'Resolved (1)' }).click());
    act(() => screen.getByRole('button', { name: /Done/ }).click());
    act(() => within(screen.getByRole('article', { name: 'Thread on “Done”' })).getByRole('button', { name: 'Reopen' }).click());
    expect(anyUnpack((await nextOf(instance, 'ReopenThread')).request.params!, ReopenThreadRequestSchema)).toMatchObject({ thread: 8n });
  });

  describe('drafts', () => {
    // The drafts the browser's cache holds once the page is closed or hidden, as a phone's browser is when
    // put in the background, where it may be killed.
    async function stored(peers: { pub: Uint8Array }) {
      act(() => void window.dispatchEvent(new Event('pagehide')));
      const cache = await ReviewCache.open(peers.pub);
      onTestFinished(() => cache.close());
      return cache.drafts('r1');
    }

    it('keep a reply and a new comment through a reload, on their passage, and in the cache once the page is hidden', async () => {
      const first = await live([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
      const card = () => screen.getByRole('article', { name: 'Thread on “Spec”' });
      act(() => card().click());
      typeInBox(within(card()).getByRole('textbox', { name: 'Reply' }), 'Half a reply');
      selectSpec();
      act(() => screen.getByRole('button', { name: 'Comment' }).click());
      typeInBox(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }), 'Half a comment');

      const drafts = await stored(first.page.peers);
      expect(drafts.replies).toEqual({ '7': [{ kind: 'text', text: 'Half a reply' }] });
      expect(Object.values(drafts.comments)).toEqual([{ anchor: { version: 2n, start: 2, end: 6, quote: 'Spec' }, text: 'Half a comment' }]);
      first.page.unmount();

      const page = await start(undefined, '/r/r1', undefined, first.page.peers);
      await page.unreachable();
      const unsent = await screen.findByRole('article', { name: 'New comment on “Spec”' });
      expect(unsent).toHaveTextContent('Half a comment');
      expect(card().querySelector('.draft-line')).toHaveTextContent('Your reply is a draft');
      const posted = frameReady();
      await waitFor(() => expect(highlights(posted)).toContainEqual(expect.objectContaining({ id: unsent.dataset.thread, kind: 'thread', start: 2, end: 6, opens: true })));
      act(() => card().click());
      expect(boxMarkdown(within(card()).getByRole('textbox', { name: 'Reply' }))).toBe('Half a reply');
    });
  });
});

it('a guest’s comment sent to the agent offline is on its way through a reload, and until the review has it', async () => {
  const guests = { ...commentMessage(1n, Author.GUEST, 'Because'), guestName: 'Ana', waiting: true };
  const first = await live([threadMessage(7n, [guests])]);
  first.instance.close();
  await first.page.offline();
  await screen.findByRole('status', { name: 'Viewing the offline version' });
  act(() => screen.getByRole('button', { name: 'Send to the agent' }).click());
  expect(await screen.findByText('Sending…')).toBeInTheDocument();
  first.page.unmount();

  const page = await start(undefined, '/r/r1', undefined, first.page.peers);
  await page.unreachable();
  expect(await screen.findByText('Sending…')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Send to the agent' })).not.toBeInTheDocument();
  const instance = await page.accept();
  const sent = await nextOf(instance, 'SendGuestComments');
  expect(anyUnpack(sent.request.params!, SendGuestCommentsRequestSchema)).toMatchObject({ review: 'r1', comments: [1n] });
  await acknowledge(instance, sent, { schema: SendGuestCommentsResponseSchema, value: { revision: 4n, sent: 1 } });
  expect(screen.getByText('Sending…')).toBeInTheDocument();
  await event(instance, 4n, GuestCommentsSentSchema, { comments: [1n] });
  expect(await screen.findByText('Not picked up yet')).toBeInTheDocument();
});
