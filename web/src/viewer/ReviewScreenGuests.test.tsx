// Who wrote each comment of a shared review, on the owner's page and on a guest's: the names and what they
// are marked as, what is new to each, the toasts, and what a guest's comment says while it waits for the owner.
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { typeInBox } from '../commentEditor/testing';
import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import { card, cardsInWindow } from './agentActivityTesting';
import type { InstanceEvent } from './scriptedReview';
import { commentMessage, commentOf, commentOnSpec, fromFrame, liveScreen, nextCall, phone, settle, threadMessage, threadOf, type LiveOptions, type ReviewOver, type ThreadInit } from './screenTesting';

const message = (author: Author, id: bigint, text: string, thread = 7n, pickedUp = false) => commentMessage(id, author, text, pickedUp, thread);
const guest = (name: string, id: bigint, text: string, over: { thread?: bigint; waiting?: boolean; own?: boolean; pickedUp?: boolean } = {}) => ({
  ...message(Author.GUEST, id, text, over.thread, over.pickedUp),
  guestName: name,
  waiting: over.waiting ?? false,
  own: over.own ?? false,
});

const OWNERS: ReviewOver = { agentName: 'Claude', sharing: { guest: false, shared: true, asksOwner: true, sendsOnArrival: false, ownerName: 'Sam' } };
const GUESTS: ReviewOver = { agentName: 'Claude', sharing: { guest: true, shared: true, asksOwner: false, sendsOnArrival: false, ownerName: 'Sam' } };

const about = (id: bigint, quote: string, comments: ReturnType<typeof commentMessage>[]) => threadMessage(id, comments, PlacementState.UNCHANGED, quote);
const added = (c: ReturnType<typeof commentMessage>): InstanceEvent => ({ kind: 'commentAdded', comment: commentOf(c) });
const created = (t: ThreadInit): InstanceEvent => ({ kind: 'threadCreated', thread: threadOf(t) });

// Who wrote each comment in root, as it reads.
const authors = (root: HTMLElement) => [...root.querySelectorAll('.comment-meta .comment-author')].map((a) => a.textContent);
// A column on a desktop, a sheet on a phone.
const list = () => screen.queryByRole('dialog', { name: 'All threads' }) ?? screen.getByRole('complementary', { name: 'All threads' });
const openList = () => act(() => screen.getByRole('button', { name: /^Threads/ }).click());
const newToast = (name: string) => screen.getByRole('button', { name });

// The open thread's card beside the doc, or its sheet over it on a phone.
const LAYOUTS = [
  { layout: 'a desktop', on: () => {}, opened: () => card('Spec') },
  { layout: 'a phone', on: phone, opened: () => screen.getByRole('dialog', { name: 'Thread' }) },
];

const show = (threads: ThreadInit[], over: ReviewOver, o?: LiveOptions) => liveScreen(threads, over, o);

const conversation = (mine: 'owner' | 'guest') =>
  about(7n, 'Spec', [
    message(Author.OWNER, 1n, 'From the owner'),
    guest('Ana', 2n, 'From Ana', { own: mine === 'guest' }),
    guest('Bo', 3n, 'From Bo'),
    message(Author.AGENT, 4n, 'From the agent'),
  ]);

describe.each(LAYOUTS)('who wrote a comment, on $layout', ({ on, opened }) => {
  const thread = () => {
    fromFrame({ kind: 'highlight-click', id: 't7' });
    return opened();
  };

  it('is You for the owner, and a guest by name, marked Guest', () => {
    on();
    show([conversation('owner')], OWNERS);
    expect(authors(thread())).toEqual(['You', 'Ana Guest', 'Bo Guest', 'Claude']);
  });

  it('is the owner by name, marked Owner, on a guest’s page, where the guest’s own are You', () => {
    on();
    show([conversation('guest')], GUESTS);
    expect(authors(thread())).toEqual(['Sam Owner', 'You', 'Bo Guest', 'Claude']);
  });

  it('changes on every comment at once with the owner’s name, and is Owner alone without one', () => {
    on();
    const { review } = show([about(7n, 'Spec', [message(Author.OWNER, 1n, 'One'), message(Author.OWNER, 2n, 'Two')])], GUESTS);
    const shown = thread();
    act(() => review.event({ kind: 'ownerNameChanged', name: 'Samira' }));
    expect(authors(shown)).toEqual(['Samira Owner', 'Samira Owner']);
    act(() => review.event({ kind: 'ownerNameChanged' }));
    expect(authors(shown)).toEqual(['Owner', 'Owner']);
  });

  it('stays marked Guest for one who took the name of the owner, the agent or You', () => {
    on();
    const names = ['Sam', 'Claude', 'You', 'Owner'];
    show([about(7n, 'Spec', names.map((n, i) => guest(n, BigInt(i + 1), 'Trust me')))], OWNERS);
    expect(authors(thread())).toEqual(['Sam Guest', 'Claude Guest', 'You Guest', 'Owner Guest']);
  });

  it('is shown as text, whatever the name holds', () => {
    on();
    show([about(7n, 'Spec', [guest('<b>Ana</b>\n**Bo**', 1n, 'Hi')])], OWNERS);
    expect(authors(thread())).toEqual(['<b>Ana</b> **Bo** Guest']);
  });

  it('is the one the list shows too', () => {
    on();
    show([about(7n, 'Spec', [message(Author.OWNER, 1n, 'Why?')]), about(8n, 'Other', [guest('Ana', 2n, 'Because', { thread: 8n })])], GUESTS);
    openList();
    expect(within(list()).getByRole('button', { name: /Spec/ })).toHaveTextContent('Sam Owner: Why?');
    expect(within(list()).getByRole('button', { name: /Other/ })).toHaveTextContent('Ana Guest: Because');
  });

  it('leaves the list’s row saying what is on its way to the agent, when the agent replied since', () => {
    on();
    show([about(7n, 'Spec', [guest('Ana', 1n, 'Why?'), message(Author.AGENT, 2n, 'Speed.')])], OWNERS, { seen: { '7': 2n } });
    openList();
    expect(within(list()).getByRole('button', { name: /Spec/ })).toHaveTextContent('Not picked up yet');
  });

  it('says that a guest’s comment waits, to the owner and to the guest who wrote it, until the owner sends it', () => {
    on();
    const waits = (own: boolean) => [about(7n, 'Spec', [guest('Ana', 1n, 'Hi', { waiting: true, own })])];
    const { review, unmount } = show(waits(false), OWNERS);
    const owners = thread();
    expect(within(owners).getByText('Claude hasn’t got this')).toBeInTheDocument();
    act(() => review.event({ kind: 'guestCommentsSent', comments: [1n] }));
    expect(within(owners).queryByText('Claude hasn’t got this')).not.toBeInTheDocument();
    expect(within(owners).getByText('Not picked up yet')).toBeInTheDocument();
    act(() => review.event({ kind: 'commentPickedUp', comments: [1n], threads: [] }));
    expect(within(owners).getByText('Claude is working on this')).toBeInTheDocument();
    unmount();

    const guests = show(waits(true), GUESTS);
    const own = thread();
    expect(within(own).getByText('Sam decides when Claude gets this')).toBeInTheDocument();
    act(() => guests.review.event({ kind: 'ownerNameChanged' }));
    expect(within(own).getByText('The owner decides when Claude gets this')).toBeInTheDocument();
  });

  it('is told of the owner who resolved the thread too, on a guest’s page', () => {
    on();
    const { review } = show([about(7n, 'Spec', [message(Author.OWNER, 1n, 'Why?')])], GUESTS);
    const shown = thread();
    act(() => review.event({ kind: 'threadUpdated', thread: 7n, resolved: { by: 'owner', at: new Date() } }));
    expect(within(shown).getByText('Resolved by Sam')).toBeInTheDocument();
    act(() => review.event({ kind: 'ownerNameChanged' }));
    expect(within(shown).getByText('Resolved by the owner')).toBeInTheDocument();
  });
});

describe('what is new to the reader', () => {
  it('is a guest’s comment to the owner, in the New tab until read, and none of the owner’s own', async () => {
    const { review } = show([about(7n, 'Spec', [message(Author.OWNER, 1n, 'Mine')]), about(8n, 'Other', [guest('Ana', 2n, 'Hers', { thread: 8n })])], OWNERS);
    expect(within(card('Other')).getByText('New')).toBeInTheDocument();
    expect(within(card('Spec')).queryByText('New')).not.toBeInTheDocument();
    openList();
    expect(within(list()).getByRole('tab', { name: 'New (1)' })).toBeInTheDocument();
    act(() => within(list()).getByRole('button', { name: /Other/ }).click());
    await waitFor(() => expect(review.state.device.seen).toEqual({ '8': 2n }));
    expect(screen.queryByText('New')).not.toBeInTheDocument();
  });

  it('is everyone’s but their own to a guest', () => {
    show(
      [
        about(7n, 'Spec', [guest('Ana', 1n, 'Mine', { own: true })]),
        about(8n, 'Other', [message(Author.OWNER, 2n, 'The owner’s', 8n)]),
        about(9n, 'Third', [guest('Bo', 3n, 'Another guest’s', { thread: 9n })]),
        about(10n, 'Fourth', [message(Author.AGENT, 4n, 'The agent’s', 10n)]),
      ],
      GUESTS,
    );
    openList();
    expect(within(list()).getByRole('tab', { name: 'New (3)' })).toBeInTheDocument();
    act(() => within(list()).getByRole('tab', { name: /^New/ }).click());
    expect(within(list()).queryByRole('button', { name: /Mine/ })).not.toBeInTheDocument();
  });
});

describe('the toast of what others wrote', () => {
  const spec = about(7n, 'Spec', [message(Author.OWNER, 1n, 'Why?')]);

  it('names the guest who commented on a passage, marked Guest, and opens the thread', () => {
    cardsInWindow();
    const { review } = show([spec], OWNERS);
    act(() => review.event(created(about(8n, 'Other', [guest('Ana', 2n, 'Hm', { thread: 8n, waiting: true })]))));
    act(() => newToast('Ana Guest commented on a passage').click());
    expect(within(card('Other')).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
  });

  it('counts the comments when several people wrote them', () => {
    cardsInWindow();
    const { review } = show([spec], OWNERS);
    act(() => review.event(added(guest('Ana', 2n, 'One'))));
    expect(newToast('Ana Guest replied')).toBeInTheDocument();
    act(() => review.event(added(guest('Ana', 3n, 'Two'))));
    expect(newToast('Ana Guest replied')).toBeInTheDocument();
    act(() => review.event(added(guest('Bo', 4n, 'Three'))));
    expect(newToast('3 new comments')).toBeInTheDocument();
  });

  it('names the owner on a guest’s page, on a phone, and never tells of the guest’s own', () => {
    phone();
    const { review } = show([spec], GUESTS);
    act(() => review.event(added(guest('Ana', 2n, 'Mine', { own: true, waiting: true }))));
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
    act(() => review.event(added(message(Author.OWNER, 3n, 'Because'))));
    expect(newToast('Sam Owner replied')).toBeInTheDocument();
  });
});

describe('what a guest writes', () => {
  it('reads as theirs while it is sent and once it arrives, shown once', async () => {
    const { review } = show([], GUESTS);
    commentOnSpec('Is this right?');
    const call = await nextCall(review, 'createThread');
    expect(authors(card('Spec'))).toEqual(['You']);
    expect(within(card('Spec')).getByText('Sending…')).toBeInTheDocument();
    await settle(() => call.answer({ thread: 9n, comment: 90n }));
    expect(screen.getAllByText('Is this right?')).toHaveLength(1);
    expect(authors(card('Spec'))).toEqual(['You']);
    expect(within(card('Spec')).getByText('Sam decides when Claude gets this')).toBeInTheDocument();
  });

  it('reads as theirs once when it arrives before the answer to sending it', async () => {
    const { review } = show([about(7n, 'Spec', [message(Author.OWNER, 1n, 'Why?')])], GUESTS);
    act(() => card('Spec').click());
    typeInBox(within(card('Spec')).getByRole('textbox', { name: 'Reply' }), 'Because');
    act(() => within(card('Spec')).getByRole('button', { name: 'Reply' }).click());
    await nextCall(review, 'reply');
    expect(authors(card('Spec'))).toEqual(['Sam Owner', 'You']);
    act(() => review.event(added(guest('Ana', 2n, 'Because', { own: true, waiting: true }))));
    await waitFor(() => expect(within(card('Spec')).queryByText('Sending…')).not.toBeInTheDocument());
    expect(authors(card('Spec'))).toEqual(['Sam Owner', 'You']);
  });

  it('reads as theirs in a draft', async () => {
    show([], GUESTS, { drafts: { replies: {}, comments: { d1: { anchor: { version: 2n, start: 2, end: 6, quote: 'Spec' }, text: 'Half a thought' } } } });
    await settle(() => {});
    openList();
    expect(within(list()).getByRole('button', { name: /Spec/ })).toHaveTextContent('You: Half a thought');
  });
});
