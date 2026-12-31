// Which messages of the open card stay in place as those its divider hides show, by the last thing the owner did in the
// thread. heldPlace.test.ts has what happens when they are out of
// view, and e2e/go-to-passage.spec.ts where they are on screen.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { Passage } from '../api/threads';
import { typeInBox } from '../commentEditor/testing';
import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import { showHidden } from './heldCard';
import type { ScriptedReview } from './scriptedReview';
import { commentMessage, commentOf, fromFrame, liveScreen, threadMessage } from './screenTesting';

vi.mock('./heldCard', async (original) => {
  const real = await original<typeof import('./heldCard')>();
  return { ...real, showHidden: vi.fn(real.showHidden) };
});

const passages: Passage[] = [{ id: 5n, version: 2n, state: PlacementState.UNCHANGED, start: 2, end: 6 }];

const card = (quote = 'Spec') => screen.getByRole('article', { name: `Thread on “${quote}”` });
const message = (n: number) => card().querySelector<HTMLElement>(`li[data-key="c${n}"]`)!;
const replyBox = () => within(card()).getByRole('textbox', { name: 'Reply' });
const click = (el: HTMLElement) => act(() => el.click());
const clickPassage = () => fromFrame({ kind: 'highlight-click', id: 't7' });
const threadsButton = () => click(screen.getByRole('button', { name: /^Threads \(/ }));
const fromList = () => {
  threadsButton();
  click(within(screen.getByRole('complementary', { name: 'All threads' })).getByRole('button', { name: /Spec/ }));
};
const fromOther = (link: string) => () => {
  click(card('Other'));
  click(within(card('Other')).getByRole('link', { name: link }));
};
const linkIn = (n: number, name: string) => () => click(within(message(n)).getByRole('link', { name }));
const send = () => fireEvent.submit(card().querySelector('form.reply')!);
// The agent answers while the list covers the thread, if it's open, and the toast about it is clicked.
const toast = (review: ScriptedReview) => {
  threadsButton();
  act(() => review.event({ kind: 'commentAdded', comment: commentOf(commentMessage(6n, Author.AGENT, 'Sixth')) }));
  click(screen.getByRole('button', { name: 'The agent answered a thread' }));
};
const throughList = () => {
  threadsButton();
  threadsButton();
};

// The thread on Spec has five messages, all read or the last new, and the other thread links to two of them.
function shown(last: 'read' | 'last new') {
  const by = (n: number) => (last === 'last new' && n === 5 ? Author.AGENT : Author.OWNER);
  const texts = ['First, [here](shit:passage/5), [on](shit:comment/4)', 'Second', 'Third', 'Fourth', 'Fifth, [there](shit:passage/5), [back](shit:comment/1)'];
  const links = 'See [the fourth](shit:comment/4) and [the first](shit:comment/1)';
  return liveScreen(
    [
      threadMessage(7n, texts.map((text, i) => commentMessage(BigInt(i + 1), by(i + 1), text, true))),
      threadMessage(8n, [commentMessage(9n, Author.OWNER, links, true, 8n)], PlacementState.UNCHANGED, 'Other'),
    ],
    { passages },
  );
}

// Clicks the divider. Returns which messages stay.
function kept() {
  const divider = () => within(card()).queryByRole('button', { name: /other repl/ });
  click(divider()!);
  expect(divider()).not.toBeInTheDocument();
  return vi.mocked(showHidden).mock.lastCall![1];
}

describe('as the messages an open card hides show', () => {
  it.each([
    ['a preview clicked outside its messages', 'last new', () => click(card()), 'below'],
    ['the Unread stepper', 'last new', () => click(screen.getByRole('button', { name: 'Next unread' })), 'below'],
    ['Next', 'last new', () => fromFrame({ kind: 'step', to: 'next', unread: false }), 'below'],
    ['the list', 'last new', fromList, 'below'],
    ['a toast', 'read', toast, 'below'],
    ['a reference to a later message', 'read', fromOther('the fourth'), 'below'],
    ['a reference to its first message', 'read', fromOther('the first'), 'first'],
    ['a click on a later message of its preview', 'read', () => click(message(5)), 'below'],
    ['a click on the first message of its preview', 'last new', () => click(message(1)), 'first'],
    ['a link to the doc in a later message of its preview', 'read', linkIn(5, 'there'), 'below'],
    ['a link to the doc in the first message of its preview', 'last new', linkIn(1, 'here'), 'first'],
    ['its passage, with a new reply', 'last new', clickPassage, 'first'],
    ['its passage, with nothing new', 'read', clickPassage, 'first'],
    ['a preview clicked outside its messages, with nothing new', 'read', () => click(card()), 'first'],
    ['Next, with nothing new', 'read', () => fromFrame({ kind: 'step', to: 'next', unread: false }), 'first'],
    ['the list, with nothing new', 'read', fromList, 'first'],
  ] as const)('opened from %s (%s), the side it was opened at stays', (_, last, open, side) => {
    const { review } = shown(last);
    open(review);
    expect(kept()).toBe(side);
  });

  it('the first stays after opening from its circle, with a new reply', () => {
    // jsdom lays nothing out: cards this tall, a line apart from where the owner is taken to look, two thirds down the
    // window, collapse into circles.
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(120);
    onTestFinished(() => height.mockRestore());
    const five = [1n, 2n, 3n, 4n, 5n].map((id) => commentMessage(id, id === 5n ? Author.AGENT : Author.OWNER, `Message ${id}`, true));
    const others = [8n, 9n, 10n, 11n];
    liveScreen([...others.map((id) => threadMessage(id, [commentMessage(id * 10n, Author.OWNER, 'Why?', true, id)], PlacementState.UNCHANGED, `Other ${id}`)), threadMessage(7n, five)]);
    fromFrame({ kind: 'positions', seq: 1, positions: [...others, 7n].map((id, i) => ({ id: `t${id}`, rects: [{ top: 512 + 16 * i, left: 0, width: 100, height: 16 }] })) });
    click(document.querySelector<HTMLElement>('.circle-preview[data-threads="t7"] .marker')!);
    expect(card()).toHaveClass('active');
    expect(kept()).toBe('first');
  });

  // From a thread opened at its passage, whose first message would stay.
  it.each([
    ['a click on a later message', () => click(message(5))],
    ['a link to the doc in a later message', linkIn(5, 'there')],
    ['a link to a later message in the first', linkIn(1, 'on')],
    ['a toast’s new reply', toast],
    ['a click in the reply box', () => click(replyBox())],
    ['typing in the reply box', () => typeInBox(replyBox(), 'Hm')],
    ['r', () => fireEvent.keyDown(document.body, { key: 'r' })],
    ['another click on the passage', clickPassage],
    ['the list, after a click on a later message', () => (click(message(5)), throughList())],
  ])('those below stay after %s', (_, act) => {
    const { review } = shown('last new');
    clickPassage();
    act(review);
    expect(kept()).toBe('below');
  });

  it('those below stay after a reply sent, once typed and the first message read again', () => {
    shown('read');
    clickPassage();
    typeInBox(replyBox(), 'Hm');
    click(message(1));
    send();
    expect(kept()).toBe('below');
  });

  it.each([
    ['First message', () => click(within(card()).getByRole('button', { name: 'First message' }))],
    ['a click on it', () => click(message(1))],
    ['a link to the doc in it', linkIn(1, 'here')],
    ['a link to it in a later message', linkIn(5, 'back')],
  ])('the first stays after %s', (_, act) => {
    shown('last new');
    click(card());
    act();
    expect(kept()).toBe('first');
  });

  it('those that stay are chosen anew once the thread opens again', async () => {
    shown('last new');
    clickPassage();
    click(message(5));
    await waitFor(() => expect(within(card()).queryByText('New')).not.toBeInTheDocument());
    click(card('Other'));
    click(card());
    expect(kept()).toBe('first');
  });
});
