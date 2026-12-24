import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import { commentMessage, commentOf, doc, fromFrame, liveScreen, phone, scrollEnds, selectSpec, showChanges, threadMessage } from './screenTesting';

describe('threads', () => {
  it('mark agent replies new, live, until the owner opened their thread', async () => {
    const { review } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?', true)])]);
    act(() => review.event({ kind: 'commentAdded', comment: commentOf(commentMessage(2n, Author.AGENT, 'Speed.')) }));
    const thread = screen.getByRole('article', { name: 'Thread on “Spec”' });
    expect(within(thread).getByText('Speed.')).toBeInTheDocument();
    expect(within(thread).getByText('New')).toBeInTheDocument();
    act(() => thread.click());
    await waitFor(() => expect(within(thread).queryByText('New')).not.toBeInTheDocument());
    expect(review.state.device.seen).toEqual({ '7': 2n });
  });

  it('on a phone, show their state on their marker, live: waiting, the agent on it, a new reply until opened', async () => {
    phone();
    const { review } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
    expect(screen.getByRole('button', { name: 'Thread, waiting for the agent' })).toBeInTheDocument();

    act(() => review.event({ kind: 'commentPickedUp', comments: [1n], threads: [] }));
    expect(screen.getByRole('button', { name: 'Thread, the agent is on it' })).toBeInTheDocument();

    act(() => review.event({ kind: 'commentAdded', comment: commentOf(commentMessage(2n, Author.AGENT, 'Speed.')) }));
    const marker = screen.getByRole('button', { name: 'Thread, 2 messages, new reply' });
    act(() => marker.click());
    expect(screen.getByRole('dialog', { name: 'Thread' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Thread, 2 messages' })).toBeInTheDocument();
  });

  it('are read-only once the review ended', () => {
    liveScreen(
      [
        threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
        { ...threadMessage(8n, [commentMessage(2n, Author.OWNER, 'Settled', false, 8n)], PlacementState.UNCHANGED, 'Done'), resolvedBy: Author.OWNER },
      ],
      { ended: true },
    );
    selectSpec();
    fromFrame({ kind: 'comment' });
    expect(screen.queryByRole('form', { name: 'New comment' })).not.toBeInTheDocument();
    const open = screen.getByRole('article', { name: 'Thread on “Spec”' });
    act(() => open.click());
    expect(screen.queryByRole('button', { name: 'Comment' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    act(() => screen.getByRole('tab', { name: 'Resolved (1)' }).click());
    act(() => screen.getByRole('button', { name: /Done/ }).click());
    expect(screen.queryByRole('button', { name: /^(Resolve|Reopen)$/ })).not.toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Thread on “Done”' })).toHaveTextContent('Resolved by you');
  });

  it('stay open once the review ended on a shit that keeps it open', () => {
    liveScreen(
      [
        threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
        { ...threadMessage(8n, [commentMessage(2n, Author.OWNER, 'Settled', false, 8n)], PlacementState.UNCHANGED, 'Done'), resolvedBy: Author.OWNER },
      ],
      { ended: true, staysOpen: true },
    );
    selectSpec();
    fromFrame({ kind: 'comment' });
    expect(screen.getByRole('form', { name: 'New comment' })).toBeInTheDocument();
    act(() => screen.getByRole('article', { name: 'Thread on “Spec”' }).click());
    expect(screen.getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resolve' })).toBeInTheDocument();
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    act(() => screen.getByRole('tab', { name: 'Resolved (1)' }).click());
    act(() => screen.getByRole('button', { name: /Done/ }).click());
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument();
  });

  it('on a desktop, are listed from Threads (n) in the review bar, counting the open ones, pressed until pressed again or Escape', () => {
    liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?'), commentMessage(2n, Author.AGENT, 'Speed.')]),
      threadMessage(8n, [commentMessage(3n, Author.OWNER, 'Where did it go?', false, 8n)], PlacementState.DETACHED, 'lost words'),
      { ...threadMessage(9n, [commentMessage(4n, Author.OWNER, 'Settled', true, 9n)], PlacementState.UNCHANGED, 'Done'), resolvedBy: Author.AGENT },
    ]);
    const threads = within(screen.getByRole('banner')).getByRole('button', { name: 'Threads (2)' });
    const list = () => screen.queryByRole('complementary', { name: 'All threads' });
    const column = screen.getByRole('complementary', { name: 'Threads beside the doc' });
    expect(threads).toHaveAttribute('aria-pressed', 'false');

    act(() => threads.click());
    expect(within(list()!).getAllByRole('tab').map((t) => t.textContent)).toEqual(['New (1)', 'Open (1)', 'Resolved (1)', 'Detached (1)']);
    expect(column).not.toBeInTheDocument();
    expect(threads).toHaveAttribute('aria-pressed', 'true');
    expect(threads).toHaveAccessibleName('Threads (2)');
    act(() => threads.click());
    expect(list()).not.toBeInTheDocument();
    expect(threads).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('complementary', { name: 'Threads beside the doc' })).toBeInTheDocument();

    // Escape on the page, the Threads button taking the focus the list had, and in the doc's frame.
    act(() => threads.click());
    within(list()!).getByRole('tab', { name: 'Open (1)' }).focus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(list()).not.toBeInTheDocument();
    expect(threads).toHaveFocus();
    act(() => threads.click());
    fromFrame({ kind: 'escape' });
    expect(list()).not.toBeInTheDocument();
    expect(threads).toHaveAttribute('aria-pressed', 'false');
  });

  it('are listed with Open, Resolved and Detached tabs, and open at their passage', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo');
    const { review, posted } = liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?'), commentMessage(2n, Author.AGENT, 'Speed.')]),
      threadMessage(8n, [commentMessage(3n, Author.OWNER, 'Where did it go?', false, 8n)], PlacementState.DETACHED, 'lost words'),
      { ...threadMessage(9n, [commentMessage(4n, Author.OWNER, 'Settled', true, 9n)], PlacementState.UNCHANGED, 'Done'), resolvedBy: Author.AGENT },
    ]);
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    const list = screen.getByRole('complementary', { name: 'All threads' });
    expect(within(list).getByRole('tab', { name: 'Open (1)' })).toHaveAttribute('aria-selected', 'true');
    const item = within(within(list).getByRole('list', { name: 'Threads' })).getByRole('button');
    expect(item).toHaveTextContent('Spec');
    expect(item).toHaveTextContent('Agent: Speed.');
    expect(item).toHaveTextContent('1 new reply');

    act(() => within(list).getByRole('tab', { name: 'Resolved (1)' }).click());
    expect(within(list).getByRole('button', { name: /Done/ })).toHaveTextContent('Resolved by the agent');

    act(() => within(list).getByRole('tab', { name: 'Detached (1)' }).click());
    act(() => within(list).getByRole('button', { name: /lost words/ }).click());
    expect(screen.queryByRole('complementary', { name: 'All threads' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'Thread on “lost words”' })).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
    expect(posted.some((m) => (m as { kind: string }).kind === 'reveal')).toBe(false);

    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    act(() => within(screen.getByRole('complementary', { name: 'All threads' })).getByRole('button', { name: /Spec/ }).click());
    expect(screen.queryByRole('complementary', { name: 'All threads' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'Thread on “Spec”' })).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();

    // The frame shows the passage within its table's or diagram's box first; the page scrolls to where it is then, once.
    expect(posted.at(-1)).toEqual({ kind: 'reveal', seq: 1, id: 't7' });
    const passageAt = (top: number) => [{ id: 't7', rects: [{ top, left: 0, width: 100, height: 16 }] }];
    fromFrame({ kind: 'positions', seq: 1, positions: passageAt(900) });
    expect(scrollTo).not.toHaveBeenCalled();
    fromFrame({ kind: 'positions', seq: 1, positions: passageAt(1000), revealed: 't7' });
    fromFrame({ kind: 'positions', seq: 1, positions: passageAt(2000), revealed: 't7' });
    expect(scrollTo.mock.calls).toEqual([[{ top: 1000 - window.innerHeight / 3, behavior: 'smooth' }]]);
    scrollEnds();

    // The thread's reveal ends at the change stepped to after it, and when the thread is closed: hiding
    // the changes doesn't bring it back, nor does a later render.
    const reveals = () => posted.flatMap((m) => ((m as { kind: string }).kind === 'reveal' ? [(m as { id: string }).id] : []));
    const placements = [{ thread: 7n, version: 3n, state: PlacementState.UNCHANGED, start: 2, end: 6 }];
    act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3, longer', placements) }));
    await showChanges();
    act(() => screen.getByRole('button', { name: 'Hide highlights' }).click());
    expect(reveals()).toEqual(['t7', 't7', 'change-0']);
    // Threads (n) is back in the bar once the changes are closed.
    act(() => screen.getByRole('button', { name: 'Done' }).click());
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    act(() => within(screen.getByRole('complementary', { name: 'All threads' })).getByRole('button', { name: /Spec/ }).click());
    act(() => screen.getByRole('button', { name: 'Resolve' }).click());
    act(() => screen.getByRole('button', { name: 'Source' }).click());
    expect(reveals()).toEqual(['t7', 't7', 'change-0', 't7']);

    // A detached thread has no passage to bring into view.
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    act(() => within(screen.getByRole('complementary', { name: 'All threads' })).getByRole('button', { name: /lost words/ }).click());
    expect(screen.getByRole('article', { name: 'Thread on “lost words”' })).toBeInTheDocument();
    expect(reveals()).toEqual(['t7', 't7', 'change-0', 't7']);
  });

  it('with agent replies not opened yet are listed on a New tab, counted live', async () => {
    // Every card shows whole.
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return this.matches('article') ? new DOMRect(0, 100, 300, 300) : new DOMRect();
    });
    onTestFinished(() => rect.mockRestore());
    const { review } = liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?', true), commentMessage(2n, Author.AGENT, 'Speed.')]),
      threadMessage(8n, [commentMessage(3n, Author.OWNER, 'Where did it go?', true, 8n)], PlacementState.DETACHED, 'lost words'),
      { ...threadMessage(9n, [commentMessage(4n, Author.OWNER, 'Settled?', true, 9n), commentMessage(5n, Author.AGENT, 'Yes.', false, 9n)], PlacementState.UNCHANGED, 'Done'), resolvedBy: Author.AGENT },
    ]);
    const list = () => screen.getByRole('complementary', { name: 'All threads' });
    const newTab = () => within(list()).getByRole('tab', { name: /^New/ });
    const openNew = () => {
      act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
      act(() => newTab().click());
    };

    openNew();
    expect(newTab()).toHaveTextContent('New (2)');
    const items = within(within(list()).getByRole('list', { name: 'Threads' })).getAllByRole('button');
    expect(items.map((i) => i.querySelector('.quote')!.textContent)).toEqual(['Spec', 'Done']);

    act(() => review.event({ kind: 'commentAdded', comment: commentOf(commentMessage(6n, Author.AGENT, 'Gone.', false, 8n)) }));
    expect(newTab()).toHaveTextContent('New (3)');
    expect(within(list()).getByRole('button', { name: /lost words/ })).toHaveTextContent('Detached · 1 new reply');

    // The thread open doesn't count, even as replies come to it, until another one opens.
    act(() => within(list()).getByRole('button', { name: /Spec/ }).click());
    expect(screen.queryByRole('complementary', { name: 'All threads' })).not.toBeInTheDocument();
    act(() => review.event({ kind: 'commentAdded', comment: commentOf(commentMessage(7n, Author.AGENT, 'And size.')) }));
    expect(screen.getByText('And size.')).toBeInTheDocument();
    openNew();
    expect(newTab()).toHaveTextContent('New (2)');
    act(() => within(list()).getByRole('button', { name: /lost words/ }).click());
    openNew();
    await waitFor(() => expect(newTab()).toHaveTextContent('New (1)'));
    act(() => within(list()).getByRole('button', { name: /Done/ }).click());
    openNew();
    await waitFor(() => expect(newTab()).toHaveTextContent('New (0)'));
    expect(within(list()).getByText('No new replies.')).toBeInTheDocument();
  });

  describe('the Unread stepper', () => {
    // Spec and Done have agent replies not opened yet, Other none; all three on one passage, in this order.
    const threeThreads = () => [
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?', true), commentMessage(2n, Author.AGENT, 'Speed.')]),
      threadMessage(8n, [commentMessage(3n, Author.OWNER, 'And this?', true, 8n)], PlacementState.UNCHANGED, 'Other'),
      { ...threadMessage(9n, [commentMessage(4n, Author.OWNER, 'Settled?', true, 9n), commentMessage(5n, Author.AGENT, 'Yes.', false, 9n)], PlacementState.UNCHANGED, 'Done'), resolvedBy: Author.AGENT },
    ];
    const stepper = () => screen.queryByRole('group', { name: 'Unread replies' });
    const press = (name: string) => act(() => within(stepper()!).getByRole('button', { name }).click());
    const card = (quote: string) => screen.queryByRole('article', { name: `Thread on “${quote}”` });

    it('on a desktop, in the review bar after the view switch and Threads, before ⋯, steps through the threads with unseen replies in the doc’s order, counting them, and hides with none', async () => {
      liveScreen(threeThreads());
      const bar = screen.getByRole('banner');
      expect(within(bar).getByRole('group', { name: 'Unread replies' })).toHaveTextContent('Unread 2');
      const order = [
        within(bar).getByRole('group', { name: 'Show the doc' }),
        within(bar).getByRole('button', { name: /^Threads \(/ }),
        stepper()!,
        within(bar).getByRole('button', { name: 'More' }),
      ];
      for (const [i, el] of order.slice(1).entries()) expect(order[i].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByRole('complementary', { name: 'Threads beside the doc' })).not.toContainElement(stepper());
      expect(within(stepper()!).getByRole('button', { name: 'Previous unread' })).toBeEnabled();

      press('Next unread');
      expect(card('Spec')).toHaveClass('active');
      expect(stepper()).toHaveTextContent('Unread 1');
      await waitFor(() => expect(within(card('Spec')!).queryByText('New')).not.toBeInTheDocument());
      expect(stepper()).toHaveTextContent('Unread 1');

      // The middle steps on as › does, past Other, which has nothing unseen, to the last to read.
      press('Unread 1');
      expect(card('Done')).toHaveClass('active');
      expect(stepper()).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^New \(/ })).not.toBeInTheDocument();
    });

    it('on a desktop, keep no room at the column’s top, the first card level with its passage there', () => {
      // jsdom lays nothing out: every box of the column is 40 tall.
      const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40);
      onTestFinished(() => height.mockRestore());
      liveScreen(threeThreads());
      expect(stepper()).toBeInTheDocument();
      fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 0, left: 0, width: 100, height: 16 }] }] });
      expect(card('Spec')!.closest<HTMLElement>('.column-box')!.style.top).toBe('0px');
    });

    it('with none open, ‹ opens the last, and from an open thread with nothing unseen it steps to those around it', async () => {
      liveScreen(threeThreads());
      press('Previous unread');
      expect(card('Done')).toHaveClass('active');
      expect(stepper()).toHaveTextContent('Unread 1');

      act(() => card('Other')!.click());
      await waitFor(() => expect(stepper()).toHaveTextContent('Unread 1'));
      press('Previous unread');
      expect(card('Spec')).toHaveClass('active');
    });
  });

  it('show in the column collapsed but for the open one, which a click on another collapses', () => {
    liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?'), commentMessage(2n, Author.AGENT, 'Speed.'), commentMessage(3n, Author.OWNER, 'Sure?'), commentMessage(4n, Author.AGENT, 'Yes.')]),
      threadMessage(8n, [commentMessage(5n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Other'),
    ]);
    const card = (quote: string) => screen.getByRole('article', { name: `Thread on “${quote}”` });
    expect(card('Spec')).toHaveClass('preview');
    expect(card('Spec')).toHaveTextContent('2 more replies');
    expect(within(card('Spec')).queryByText('Speed.')).not.toBeInTheDocument();

    act(() => card('Spec').click());
    expect(card('Spec')).not.toHaveClass('preview');
    expect(within(card('Spec')).getByText('Speed.')).toBeInTheDocument();
    expect(within(card('Spec')).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
    expect(card('Other')).toHaveClass('preview');

    act(() => card('Other').click());
    expect(card('Spec')).toHaveClass('preview');
    expect(card('Other')).not.toHaveClass('preview');
  });
});
