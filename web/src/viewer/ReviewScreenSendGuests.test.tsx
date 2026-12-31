// Sending guests' comments to the agent from the owner's page: one from its card, or those picked in a preview of all
// that wait.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import { card } from './agentActivityTesting';
import type { InstanceEvent } from './scriptedReview';
import { commentMessage, commentOf, doc, fromFrame, liveScreen, media, nextCall, phone, settle, threadMessage, threadOf, type LiveOptions, type ReviewOver, type ThreadInit } from './screenTesting';

const guest = (name: string, id: bigint, text: string, thread = 7n, waiting = true) => ({ ...commentMessage(id, Author.GUEST, text, false, thread), guestName: name, waiting });
const about = (id: bigint, quote: string, comments: ReturnType<typeof commentMessage>[], over: Partial<ThreadInit> = {}): ThreadInit => ({
  ...threadMessage(id, comments, PlacementState.UNCHANGED, quote),
  ...over,
});
const at = (id: bigint, start: bigint): Partial<ThreadInit> => ({ placement: { thread: id, version: 2n, state: PlacementState.UNCHANGED, start, end: start + 2n } }) as Partial<ThreadInit>;
const came = (c: ReturnType<typeof commentMessage>): InstanceEvent => ({ kind: 'commentAdded', comment: commentOf(c) });

const OWNERS: ReviewOver = { agentName: 'Claude', sharing: { guest: false, shared: true, asksOwner: true, sendsOnArrival: false, ownerName: 'Sam' } };

// Two threads, the second further up the doc and resolved.
const waiting = (): ThreadInit[] => [
  about(7n, 'Spec', [commentMessage(1n, Author.OWNER, 'Why?'), guest('Ana', 2n, '**Speed**'), guest('Bo', 3n, 'And cost')], at(7n, 2n)),
  about(8n, 'Other', [guest('Ana', 4n, 'Is it done?', 8n)], { ...at(8n, 0n), resolvedBy: Author.OWNER }),
];

const desktop = () => media({ wide: true });
// Where the strip shows: over the column's cards, or in the threads' sheet on a phone.
const LAYOUTS = [
  { layout: 'a desktop', on: desktop, wide: true, threads: () => screen.getByRole('complementary', { name: 'Threads beside the doc' }), opened: () => card('Spec') },
  {
    layout: 'a phone',
    on: phone,
    wide: false,
    threads: () => screen.queryByRole('dialog', { name: 'All threads' }) ?? (openThreads(), screen.getByRole('dialog', { name: 'All threads' })),
    opened: () => screen.getByRole('dialog', { name: 'Thread' }),
  },
];

const openThreads = () => act(() => screen.getByRole('button', { name: /^Threads/ }).click());
const show = (threads: ThreadInit[], over: ReviewOver = OWNERS, o?: LiveOptions) => liveScreen(threads, over, o);
const strip = () => screen.queryByRole('region', { name: 'Guests’ comments' });
const preview = () => screen.queryByRole('dialog', { name: /^Send guest comments/ });
const review = () => act(() => within(strip()!).getByRole('button', { name: 'Review and send' }).click());
const boxes = () => within(preview()!).getAllByRole<HTMLInputElement>('checkbox');
const named = (name: string) => within(preview()!).getByRole<HTMLInputElement>('checkbox', { name });
const sendButton = () => within(preview()!).getByRole('button', { name: /^Send \d+ comments?$/ });
const sendToClaude = (root: HTMLElement) => within(root).queryAllByRole('button', { name: 'Send to Claude' });
const said = () => screen.getAllByRole('status').filter((s) => /guest comment/i.test(s.textContent));

describe.each(LAYOUTS)('a guest’s comment that waits, on $layout', ({ on, opened }) => {
  const open = () => {
    fromFrame({ kind: 'highlight-click', id: 't7' });
    return opened();
  };

  it('is sent alone, says it is on its way until the review has it, and then what the owner’s own say', async () => {
    on();
    const { review } = show(waiting());
    const thread = open();
    expect(sendToClaude(thread)).toHaveLength(2);
    expect(sendToClaude(thread)[0]).toHaveAccessibleDescription(/^Ana Guest/);
    act(() => sendToClaude(thread)[0].click());
    const item = within(thread).getByText('Speed').closest<HTMLElement>('li.comment')!;
    expect(within(item).getByText('Sending…')).toBeInTheDocument();
    expect(sendToClaude(thread)).toHaveLength(1);
    expect(item).toHaveFocus();
    const call = await nextCall(review, 'sendGuestComments');
    expect(call.args).toEqual([[2n]]);
    // Answered ahead of its event, it still waits in the review.
    await settle(() => call.answer(undefined, { event: false }));
    expect(within(item).getByText('Sending…')).toBeInTheDocument();
    await settle(() => review.event({ kind: 'guestCommentsSent', comments: [2n] }));
    expect(within(item).getByText('Not picked up yet')).toBeInTheDocument();
    expect(item).toHaveFocus();
  });

  it('is on its way still after a reload', () => {
    on();
    show(waiting(), OWNERS, { guestsSent: [2n] });
    const thread = open();
    expect(within(within(thread).getByText('Speed').closest('li')!).getByText('Sending…')).toBeInTheDocument();
    expect(sendToClaude(thread)).toHaveLength(1);
  });

  it('waits again when it couldn’t be sent', async () => {
    on();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const { review } = show(waiting());
    const thread = open();
    act(() => sendToClaude(thread)[0].click());
    const call = await nextCall(review, 'sendGuestComments');
    await settle(() => call.refuse(ErrorCode.INTERNAL, 'no'));
    expect(sendToClaude(thread)).toHaveLength(2);
    expect(logged).toHaveBeenCalled();
  });

  it('has nothing to send it with on a guest’s page, or where the review is read-only', () => {
    on();
    const { unmount } = show(waiting(), { ...OWNERS, sharing: { guest: true, shared: true, asksOwner: false, sendsOnArrival: false, ownerName: 'Sam' } });
    expect(sendToClaude(open())).toEqual([]);
    openThreads();
    expect(strip()).not.toBeInTheDocument();
    unmount();
    show(waiting(), OWNERS, { props: { commands: undefined } });
    expect(sendToClaude(open())).toEqual([]);
    expect(strip()).not.toBeInTheDocument();
  });
});

it('a guest’s comment is sent from its preview card, without opening the thread', async () => {
  desktop();
  const { review } = show(waiting());
  act(() => sendToClaude(card('Spec'))[0].click());
  // The last of the two a preview shows.
  expect((await nextCall(review, 'sendGuestComments')).args).toEqual([[3n]]);
  expect(within(card('Spec')).queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
});

describe.each(LAYOUTS)('the strip, on $layout', ({ on, threads }) => {
  it('says above the threads how many wait, and goes with the last', async () => {
    on();
    const { review } = show(waiting());
    expect(threads()).toContainElement(strip());
    expect(strip()).toHaveTextContent('3 guest comments are waiting for you');
    await settle(() => review.event({ kind: 'guestCommentsSent', comments: [2n, 3n] }));
    expect(strip()).toHaveTextContent('1 guest comment is waiting for you');
    await settle(() => review.event({ kind: 'guestCommentsSent', comments: [4n] }));
    expect(strip()).not.toBeInTheDocument();
  });

  it('isn’t there with none waiting, nor is anything said', () => {
    on();
    show([about(7n, 'Spec', [guest('Ana', 2n, 'Sent', 7n, false)])]);
    expect(threads()).toBeInTheDocument();
    expect(strip()).not.toBeInTheDocument();
    expect(said()).toEqual([]);
  });

  it('has its count said once as it changes', async () => {
    on();
    const { review } = show(waiting());
    expect(threads()).toContainElement(strip());
    await settle(() => review.event(came(guest('Bo', 5n, 'One more'))));
    expect(said().map((s) => s.textContent)).toEqual(['4 guest comments are waiting for you.']);
    expect(strip()!.querySelector('[aria-live], [role="status"]')).toBeNull();
    await settle(() => review.event({ kind: 'guestCommentsSent', comments: [2n, 3n, 4n, 5n] }));
    expect(said().map((s) => s.textContent)).toEqual(['No guest comments are waiting for you.']);
  });

  it('leaves the focus on the threads as it goes under it', async () => {
    on();
    const { review } = show(waiting());
    threads();
    act(() => within(strip()!).getByRole('button').focus());
    await settle(() => review.event({ kind: 'guestCommentsSent', comments: [2n, 3n, 4n] }));
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toHaveAccessibleName(/^(Threads|Open) \(1\)$/);
  });
});

it('a desktop’s list of all threads has the strip over it', () => {
  desktop();
  show(waiting());
  openThreads();
  expect(screen.getByRole('complementary', { name: 'All threads' })).toContainElement(strip());
});

it('a phone’s bottom bar says nothing of the comments that wait', () => {
  phone();
  show(waiting());
  expect(screen.getByRole('navigation', { name: 'Threads' })).not.toHaveTextContent(/guest|send/i);
  expect(strip()).not.toBeInTheDocument();
});

describe.each(LAYOUTS)('the preview, on $layout', ({ on, threads, wide }) => {
  const opened = (t = waiting(), over?: ReviewOver, o?: LiveOptions) => {
    on();
    const shown = show(t, over, o);
    threads();
    review();
    return shown;
  };

  it('lists every comment that waits, a resolved thread’s too, under its passage in the doc’s order, rendered and ticked', () => {
    opened();
    const passages = within(within(preview()!).getByRole('list', { name: 'Passages' })).getAllByRole('blockquote');
    expect(passages.map((p) => p.textContent)).toEqual(['Other', 'Spec']);
    expect(boxes().map((b) => [b, b.checked])).toEqual([
      [named('Ana Guest Is it done?'), true],
      [named('Ana Guest Speed'), true],
      [named('Bo Guest And cost'), true],
    ]);
    expect(within(preview()!).getByText('Speed').closest('strong')).toBeInTheDocument();
    expect(within(preview()!).queryByText('Why?')).not.toBeInTheDocument();
  });

  it('lists those on the review’s other files after the shared doc’s, by their file, and sends them', async () => {
    const { review } = opened(waiting(), {
      ...OWNERS,
      files: [{ path: 'docs/plan.md', version: doc(4n, '# Plan'), threads: [threadOf(about(9n, 'Plan', [guest('Bo', 9n, 'When?', 9n)]))] }],
    });
    expect(boxes()).toHaveLength(4);
    expect(boxes()[3]).toBe(named('Bo Guest When?'));
    expect(within(preview()!).getByText('docs/plan.md')).toBeInTheDocument();
    act(() => sendButton().click());
    expect((await nextCall(review, 'sendGuestComments')).args).toEqual([[4n, 2n, 3n, 9n]]);
  });

  it('counts the ticked ones on its button, off with none, and sends exactly those', async () => {
    const { review } = opened();
    expect(sendButton()).toHaveTextContent('Send 3 comments');
    act(() => boxes().forEach((b) => b.click()));
    expect(sendButton()).toBeDisabled();
    act(() => named('Bo Guest And cost').click());
    expect(sendButton()).toHaveTextContent(/^Send 1 comment$/);
    act(() => sendButton().click());
    expect(preview()).not.toBeInTheDocument();
    expect((await nextCall(review, 'sendGuestComments')).args).toEqual([[3n]]);
    // Those left unticked wait still.
    expect(strip()).toHaveTextContent('2 guest comments are waiting for you');
  });

  it('leaves the focus on the threads once all are sent', async () => {
    const { review } = opened();
    act(() => sendButton().click());
    await nextCall(review, 'sendGuestComments');
    expect(strip()).not.toBeInTheDocument();
    expect(document.activeElement).toHaveAccessibleName(/^(Threads|Open) \(1\)$/);
  });

  it('leaves out one that arrives while it is open, saying there are new ones', async () => {
    const { review } = opened();
    await settle(() => review.event(came(guest('Cy', 5n, 'Late'))));
    expect(boxes()).toHaveLength(3);
    expect(within(preview()!).getByRole('status')).toHaveTextContent('1 new comment to review after these');
    await settle(() => review.event(came(guest('Cy', 6n, 'Later'))));
    expect(within(preview()!).getByRole('status')).toHaveTextContent('2 new comments to review after these');
    act(() => sendButton().click());
    expect((await nextCall(review, 'sendGuestComments')).args).toEqual([[4n, 2n, 3n]]);
  });

  it('keeps one sent from elsewhere meanwhile in its place, no longer to send', async () => {
    const { review } = opened();
    await settle(() => review.event({ kind: 'guestCommentsSent', comments: [2n] }));
    expect(boxes()).toHaveLength(3);
    expect(named('Ana Guest Speed')).toBeDisabled();
    expect(within(preview()!).getByText('Already sent')).toBeInTheDocument();
    act(() => sendButton().click());
    expect((await nextCall(review, 'sendGuestComments')).args).toEqual([[4n, 3n]]);
  });

  it('tells of the setting that sends them on arrival, why it is off and its command, but not with it on', async () => {
    const { review } = opened();
    expect(within(preview()!).getByText('shit config set sharing.send_guest_comments true')).toBeInTheDocument();
    expect(preview()).toHaveTextContent('It’s off because anyone with the link could then steer your agent.');
    await settle(() => review.event({ kind: 'sendsOnArrivalChanged', sendsOnArrival: true }));
    // Those from before still wait.
    expect(boxes()).toHaveLength(3);
    expect(within(preview()!).queryByText(/shit config set/)).not.toBeInTheDocument();
  });

  it('closes by Escape, its Close and a press outside, but not by a selection that ends there', () => {
    opened();
    const closes = (how: () => void) => {
      expect(preview()).toBeInTheDocument();
      act(how);
      expect(preview()).not.toBeInTheDocument();
      review();
    };
    closes(() => void fireEvent(preview()!, new Event('cancel', { cancelable: true })));
    closes(() => within(preview()!).getByRole('button', { name: 'Close' }).click());
    closes(() => {
      fireEvent.pointerDown(preview()!);
      fireEvent.click(preview()!);
    });
    fireEvent.pointerDown(within(preview()!).getByText(/^shit config set/));
    fireEvent.click(preview()!);
    expect(preview()).toBeInTheDocument();
    expect(within(preview()!).queryByRole('button', { name: 'Cancel' }) !== null).toBe(wide);
  });
});

it('on a phone, Back closes the preview, and then the threads’ sheet', async () => {
  phone();
  show(waiting(), OWNERS, { router: 'browser' });
  openThreads();
  review();
  act(() => window.history.back());
  await waitFor(() => expect(preview()).not.toBeInTheDocument());
  expect(screen.getByRole('dialog', { name: 'All threads' })).toBeInTheDocument();
  act(() => window.history.back());
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'All threads' })).not.toBeInTheDocument());
});
