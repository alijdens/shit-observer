// What the agent did, told by a toast when the owner wouldn't see it otherwise, and glowing where the owner
// sees it: a reply landing in the open card. The thread opened from a toast glows too
// (ReviewScreenAgentGlow tests).
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { boxMarkdown, typeInBox } from '../commentEditor/testing';
import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import type { InstanceEvent } from './scriptedReview';
import { agentReply, asked, card, cardsInWindow, glowing, other, resolvedNow, spec, toast } from './agentActivityTesting';
import {
  commentMessage,
  doc,
  fromChip,
  fromFrame,
  lastRender,
  liveScreen,
  media,
  nextCall,
  phone,
  settle,
  showChanges,
  threadMessage,
  threadOf,
  versionNews,
} from './screenTesting';

const info = (number: bigint) => ({ number, hash: `hash${number}`, recordedAt: new Date('2026-12-06T10:00:00Z') });

describe('what the agent did', () => {
  it('shows a toast for a reply on a thread whose card isn’t in the window, which opens it; the reply in a card in it glows instead', () => {
    const inWindow = cardsInWindow();
    const { review } = liveScreen([spec, other]);
    inWindow('t7');

    act(() => review.event(agentReply(1n, 7n)));
    expect(within(card('Spec')).getByText('Answer 1')).toBeInTheDocument();
    expect(glowing(card('Spec'))).toEqual(['Answer 1']);
    expect(card('Spec')).not.toHaveClass('glow');
    expect(toast()).not.toBeInTheDocument();

    act(() => review.event(agentReply(2n, 8n)));
    const shown = screen.getByRole('button', { name: 'The agent answered a thread' });
    expect(shown.closest('[role="status"]')).not.toBeNull();
    expect(glowing(card('Other'))).toEqual([]);
    act(() => shown.click());
    expect(within(card('Other')).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
    expect(toast()).not.toBeInTheDocument();

    // A resolve of a card in the window shows nothing but the count's glow.
    inWindow('t7', 't8');
    act(() => review.event(resolvedNow(spec)));
    expect(card('Spec')).toHaveClass('resolved');
    expect(screen.getByRole('button', { name: /^Threads \(/ }).querySelector('.count')).toHaveClass('glow');
    expect(toast()).not.toBeInTheDocument();
  });

  it('says who did it by the name the harness gave the agent: in the header, the toast, its comments, the list and resolves', () => {
    const inWindow = cardsInWindow();
    const { review } = liveScreen([spec, other], { agentName: 'Claude', listening: true });
    inWindow('t7');
    expect(screen.getByText('Claude listening')).toBeInTheDocument();
    expect(within(card('Spec')).getByText('Picked up by Claude')).toBeInTheDocument();

    act(() => review.event(agentReply(81n, 8n)));
    act(() => screen.getByRole('button', { name: 'Claude answered a thread' }).click());
    expect(within(card('Other')).getByText('Answer 81').closest('li')!.querySelector('.comment-author')).toHaveTextContent(/^Claude$/);

    act(() => review.event(resolvedNow(spec)));
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    const list = screen.getByRole('complementary', { name: 'All threads' });
    expect(within(list).getByRole('button', { name: /Other/ })).toHaveTextContent('Claude: Answer 81');
    act(() => within(list).getByRole('tab', { name: /^Resolved/ }).click());
    expect(within(list).getByRole('button', { name: /Spec/ })).toHaveTextContent('Resolved by Claude');

    act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3') }));
    expect(versionNews()).toHaveTextContent(/^Claude changed the doc: v2 → v3/);
  });

  it('on a desktop shows a toast for a reply on a thread collapsed into its circle, though its hidden card is in the window', () => {
    const inWindow = cardsInWindow();
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(120);
    onTestFinished(() => height.mockRestore());
    const ids = [7n, 8n, 9n, 10n, 11n];
    const { review } = liveScreen(ids.map((id) => asked(id, `Q${id}`)));
    fromFrame({ kind: 'positions', seq: 1, positions: ids.map((id, i) => ({ id: `t${id}`, rects: [{ top: 100 + 16 * i, left: 0, width: 100, height: 16 }] })) });
    expect(document.querySelector('article[data-thread="t11"]')!.closest('.column-box')).toHaveClass('folded');
    inWindow(...ids.map((id) => `t${id}`));

    act(() => review.event(agentReply(1n, 11n)));
    expect(screen.getByRole('button', { name: 'The agent answered a thread' })).toBeInTheDocument();
  });

  it('shows a toast for a reply on a thread whose card was in the window until it left the column or the list replaced the column', () => {
    const inWindow = cardsInWindow();
    const { review } = liveScreen([spec, other, { ...asked(9n, 'Settled'), resolvedBy: Author.AGENT }]);
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    act(() => screen.getByRole('tab', { name: 'Resolved (1)' }).click());
    act(() => screen.getByRole('button', { name: /Settled/ }).click());
    inWindow('t7', 't9');
    act(() => card('Spec').click());
    expect(document.querySelector('article[data-thread="t9"]')).toBeNull();
    act(() => review.event(agentReply(1n, 9n)));
    expect(screen.getByRole('button', { name: 'The agent answered a thread' })).toBeInTheDocument();
    act(() => screen.getByRole('button', { name: 'Dismiss' }).click());

    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    act(() => review.event(agentReply(2n, 7n)));
    expect(screen.getByRole('button', { name: 'The agent answered a thread' })).toBeInTheDocument();
  });

  it('on a desktop opens the thread in the column when the toast is clicked under the versions, closing them', async () => {
    const inWindow = cardsInWindow();
    const { review } = liveScreen([spec, other]);
    inWindow('t7', 't8');
    fromChip('All versions');
    const listing = await nextCall(review, 'listVersions');
    await settle(() => listing.answer([info(2n)]));
    // The column hidden under the versions leaves the window.
    inWindow();

    act(() => review.event(agentReply(1n, 7n)));
    act(() => screen.getByRole('button', { name: 'The agent answered a thread' }).click());
    expect(screen.queryByRole('complementary', { name: 'Versions' })).not.toBeInTheDocument();
    expect(within(card('Spec')).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
  });

  it('on a phone keeps a comment being written as a draft when the toast is clicked', () => {
    phone();
    const { review } = liveScreen([spec, other]);
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 2, end: 6, rect: { top: 10, left: 5, width: 30, height: 16 }, focus: { top: 10, left: 35, width: 0, height: 16 }, handles: [] } });
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    const comment = () => within(screen.getByRole('dialog', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' });
    typeInBox(comment(), 'Half a thought');

    act(() => review.event(agentReply(1n, 7n)));
    act(() => screen.getByRole('button', { name: 'The agent answered a thread' }).click());
    expect(screen.getByRole('dialog', { name: 'Thread' })).toBeInTheDocument();
    act(() => within(screen.getByRole('dialog', { name: 'Thread' })).getByRole('button', { name: 'Close' }).click());
    act(() => screen.getByRole('button', { name: /^Threads/ }).click());
    act(() => within(screen.getByRole('dialog', { name: 'All threads' })).getByRole('button', { name: /Half a thought/ }).click());
    expect(boxMarkdown(comment())).toBe('Half a thought');
  });

  it('shows one toast for several threads, opening the list on the New tab, or the Resolved one when all were resolves', () => {
    cardsInWindow();
    const { review } = liveScreen([spec, other, asked(9n, 'Third'), asked(10n, 'Fourth')]);
    act(() => review.event(agentReply(1n, 7n)));
    act(() => review.event(resolvedNow(other)));
    expect(screen.getByRole('button', { name: 'The agent answered 1 thread and resolved 1' })).toBeInTheDocument();
    act(() => screen.getByRole('button', { name: 'Dismiss' }).click());
    expect(toast()).not.toBeInTheDocument();

    act(() => review.event(agentReply(2n, 7n)));
    act(() => review.event(resolvedNow(asked(9n, 'Third'))));
    act(() => screen.getByRole('button', { name: 'The agent answered 1 thread and resolved 1' }).click());
    let list = screen.getByRole('complementary', { name: 'All threads' });
    expect(within(list).getByRole('tab', { name: 'New (1)' })).toHaveAttribute('aria-selected', 'true');

    act(() => review.event(resolvedNow(spec)));
    act(() => review.event(resolvedNow(asked(10n, 'Fourth'))));
    act(() => screen.getByRole('button', { name: 'The agent resolved 2 threads' }).click());
    list = screen.getByRole('complementary', { name: 'All threads' });
    expect(within(list).getByRole('tab', { name: 'Resolved (4)' })).toHaveAttribute('aria-selected', 'true');
  });

  it('shows a toast for a thread the agent opens, as its comment on a passage, which opens it; several opened together are one, which opens the New tab', async () => {
    cardsInWindow();
    const { review } = liveScreen([spec], { agentName: 'Claude' });
    const opened = (id: bigint, quote: string): InstanceEvent => ({
      kind: 'threadCreated',
      thread: threadOf(threadMessage(id, [commentMessage(id * 10n, Author.AGENT, `About ${quote}`, false, id)], PlacementState.UNCHANGED, quote)),
    });
    act(() => review.event(opened(8n, 'Asked')));
    const one = screen.getByRole('button', { name: 'Claude commented on a passage' });
    expect(within(card('Asked')).getByRole('img', { name: '1 new comment' })).toBeInTheDocument();
    act(() => one.click());
    expect(within(card('Asked')).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
    expect(within(card('Asked')).getByText('About Asked').closest('li')!.querySelector('.comment-author')).toHaveTextContent(/^Claude$/);
    await waitFor(() => expect(within(card('Asked')).queryByRole('img', { name: /new/ })).not.toBeInTheDocument());

    act(() => review.event(opened(9n, 'Second')));
    act(() => review.event(opened(10n, 'Third')));
    act(() => screen.getByRole('button', { name: 'Claude commented on 2 passages' }).click());
    const list = screen.getByRole('complementary', { name: 'All threads' });
    expect(within(list).getByRole('tab', { name: 'New (2)' })).toHaveAttribute('aria-selected', 'true');
    expect(within(list).getByRole('button', { name: /Second/ })).toHaveTextContent('1 new comment');
  });

  it('shows nothing on an older version or in a comparison of two, nor on coming back to the latest', async () => {
    cardsInWindow();
    const { review, posted } = liveScreen([spec, other]);
    const placed = (version: bigint) => [7n, 8n].map((thread) => ({ thread, version, state: PlacementState.UNCHANGED, start: 2, end: 6 }));
    act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3', placed(3n)) }));
    expect(screen.getByText('v3')).toBeInTheDocument();

    fromChip('All versions');
    const listing = await nextCall(review, 'listVersions');
    await settle(() => listing.answer([1n, 2n, 3n].map(info)));
    const versions = screen.getByRole('complementary', { name: 'Versions' });
    act(() => within(versions).getByRole('button', { name: /^v2/ }).click());
    const fetching = await nextCall(review, 'getVersion');
    await settle(() => fetching.answer(doc(2n, '# Spec v2', placed(2n))));
    expect(lastRender(posted)?.source).toBe('# Spec v2');
    // The threads, hidden, take in each change before the next step.
    act(() => review.event(agentReply(1n, 7n)));
    expect(screen.getByText('Answer 1')).toBeInTheDocument();

    const [from, to] = within(versions).getAllByRole('combobox');
    fireEvent.change(from, { target: { value: '1' } });
    fireEvent.change(to, { target: { value: '2' } });
    act(() => within(versions).getByRole('button', { name: 'Compare' }).click());
    const older = await nextCall(review, 'getVersion');
    await settle(() => older.answer(doc(1n, '# Spec v1')));
    expect(screen.getByText('Changes from v1 to v2')).toBeInTheDocument();
    // Past the frames the threads beside the doc settle in, which keep the resolved one.
    await act(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))));
    act(() => review.event(resolvedNow(other)));
    expect(screen.getByRole('article', { name: 'Thread on “Other”', hidden: true })).toHaveClass('resolved');

    act(() => within(screen.getByRole('region', { name: 'Changes' })).getByRole('button', { name: 'Close' }).click());
    expect(lastRender(posted)?.source).toBe('# Spec v3');
    act(() => within(screen.getByRole('complementary', { name: 'Versions' })).getByRole('button', { name: 'Close' }).click());
    expect(toast()).not.toBeInTheDocument();
    expect(card('Spec')).not.toHaveClass('glow');
  });

  it('shows nothing for replies replayed after a reconnect, or that came while a linked doc showed', async () => {
    cardsInWindow();
    const { review, setProps } = liveScreen([spec, other]);
    act(() => review.setStatus('offline'));
    setProps({ connection: 'server-unreachable' });
    expect(screen.getByRole('status', { name: 'Viewing the offline version' })).toBeInTheDocument();
    act(() => review.event(agentReply(1n, 7n), false));
    act(() => review.setStatus('live'));
    setProps({});
    expect(within(card('Spec')).getByText('Answer 1')).toBeInTheDocument();
    expect(toast()).not.toBeInTheDocument();

    fromFrame({ kind: 'link', href: 'plan.md' });
    const linked = await nextCall(review, 'openFile');
    await settle(() => linked.answer({ kind: 'markdown', path: 'docs/specs/plan.md', content: '# Plan', sharedDoc: false, fragment: '', line: 0 }));
    expect(screen.getByText('plan.md')).toBeInTheDocument();
    act(() => review.event(agentReply(2n, 8n)));
    act(() => screen.getByRole('link', { name: 'Back to spec.md' }).click());
    expect(within(card('Other')).getByText('Answer 2')).toBeInTheDocument();
    expect(toast()).not.toBeInTheDocument();
  });

  it('on a phone makes the reply in the open sheet glow, and otherwise toasts above the bars and sheets at the bottom of the screen', async () => {
    media({ wide: false });
    const style = document.createElement('style');
    style.textContent = '.sheet, .bottom-bar { position: fixed; }';
    document.head.append(style);
    // A window 768 tall, whose sheet covers it from 400 down, its bottom bar from 708 and the changes'
    // navigator in the bottom bar's place from 640. The thread shows whole in the sheet.
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('.sheet')) return new DOMRect(0, 400, 400, 368);
      if (this.matches('.sheet :is(article, .comments, li.comment)')) return new DOMRect(0, 450, 400, 200);
      if (this.matches('.bottom-bar')) return this.querySelector('.changes-bar') ? new DOMRect(0, 640, 400, 128) : new DOMRect(0, 708, 400, 60);
      return new DOMRect();
    });
    onTestFinished(() => {
      style.remove();
      rect.mockRestore();
    });
    const region = () => screen.getByRole('button', { name: /^The agent / }).closest<HTMLElement>('[role="status"]')!;
    const { review } = liveScreen([spec, other]);
    act(() => screen.getByRole('button', { name: 'Threads (2)' }).click());
    act(() => within(screen.getByRole('dialog', { name: 'All threads' })).getByRole('button', { name: /Spec/ }).click());

    act(() => review.event(agentReply(1n, 7n)));
    const sheet = screen.getByRole('dialog', { name: 'Thread' });
    expect(within(sheet).getByText('Answer 1')).toBeInTheDocument();
    expect(glowing(within(sheet).getByRole('article'))).toEqual(['Answer 1']);
    expect(toast()).not.toBeInTheDocument();

    act(() => review.event(agentReply(2n, 8n)));
    expect(screen.getByRole('button', { name: 'The agent answered a thread' })).toBeInTheDocument();
    expect(region().style.bottom).toBe(`${768 - 400}px`);
    act(() => within(sheet).getByRole('button', { name: 'Close' }).click());
    expect(region().style.bottom).toBe(`${768 - 708}px`);

    act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3') }));
    await showChanges();
    expect(region().style.bottom).toBe(`${768 - 640}px`);
  });

  it('on a phone toasts a reply to the thread whose sheet is minimized, which hides it, and opens the sheet whole from the toast', () => {
    media({ wide: false });
    const { review } = liveScreen([spec, other]);
    act(() => screen.getByRole('button', { name: 'Threads (2)' }).click());
    act(() => within(screen.getByRole('dialog', { name: 'All threads' })).getByRole('button', { name: /Spec/ }).click());
    const sheet = screen.getByRole('dialog', { name: 'Thread' });
    act(() => within(sheet).getByRole('button', { name: 'Minimize' }).click());

    act(() => review.event(agentReply(1n, 7n)));
    act(() => screen.getByRole('button', { name: 'The agent answered a thread' }).click());
    expect(sheet).not.toHaveClass('minimized');
    expect(within(sheet).getByText('Answer 1')).toBeVisible();
  });

  it('on a desktop scrolls the open card, not the page, to a reply landing below the window, whose glow plays again once it’s there', () => {
    const inWindow = cardsInWindow();
    const { review } = liveScreen([spec, other]);
    act(() => card('Spec').click());
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }], revealed: 't7' });
    inWindow('t7');
    // A window 768 tall, the card from 500 to 900, and the reply from 780.
    const page = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { value: scrollTo, configurable: true });
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('.column-box.held')) return new DOMRect(0, 0, 300, 768);
      if (this.matches('article[data-thread="t7"]')) return new DOMRect(0, 500, 300, 400);
      if (this.matches('li.comment') && this.textContent!.includes('Answer 1')) return new DOMRect(0, 780, 300, 60);
      return new DOMRect();
    });
    onTestFinished(() => {
      page.mockRestore();
      delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
      rect.mockRestore();
    });
    // The card is measured again as laid out now, its end in view.
    act(() => void window.dispatchEvent(new Event('resize')));

    act(() => review.event(agentReply(1n, 7n)));
    const reply = within(card('Spec')).getByText('Answer 1').closest('li')!;
    expect(scrollTo.mock.calls).toEqual([[{ top: 900 - 768, behavior: 'smooth' }]]);
    expect(scrollTo.mock.contexts[0]).toBe(card('Spec').closest('.column-box'));
    expect(page).not.toHaveBeenCalled();
    expect(glowing(card('Spec'))).toEqual(['Answer 1']);
    const classes = new MutationObserver(() => {});
    classes.observe(reply, { attributeFilter: ['class'] });
    act(() => void card('Spec').closest('.column-box')!.dispatchEvent(new Event('scrollend')));
    expect(classes.takeRecords().length).toBeGreaterThanOrEqual(2);
    expect(glowing(card('Spec'))).toEqual(['Answer 1']);
  });
});
