import { act, screen, waitFor, within } from '@testing-library/react';
import { flushSync } from 'react-dom';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { boxMarkdown, typeInBox } from '../commentEditor/testing';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { Author } from '../protogen/shit/app/v1/thread_pb';
import type { Call, ScriptedReview } from './scriptedReview';
import {
  busyText,
  commentMessage,
  commentOnSpec,
  doc,
  frame,
  fromFrame,
  highlights,
  liveScreen,
  nextCall,
  phone,
  selectSpec,
  settle,
  showChanges,
  threadMessage,
  threadOf,
} from './screenTesting';

// The thread the instance makes of the owner's "Rename it?" on "Spec", in doc version.
const renameIt = (version = 2n) => {
  const t = threadOf(threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Rename it?')]));
  return { ...t, anchor: { ...t.anchor, version }, placement: { ...t.placement!, version } };
};

describe('threads', () => {
  it('are started from a selection, drawn on it, and show each owner comment’s delivery state', async () => {
    const { review, posted } = liveScreen();
    commentOnSpec('Rename it?');
    const sent = await nextCall(review, 'createThread');
    expect(sent.args).toEqual([{ version: 2n, start: 2, end: 6, quote: 'Spec' }, 'Rename it?']);
    // Plain, since a column of several would flicker.
    expect(busyText(screen.getByText('Sending…'))).toBeNull();
    expect(screen.queryByRole('form', { name: 'New comment' })).not.toBeInTheDocument();
    const [{ delivery }] = review.state.device.pending;
    await waitFor(() => expect(highlights(posted)).toEqual([{ id: `s${delivery}`, seed: delivery, kind: 'thread', start: 2, end: 6, opens: false }]));

    // The event comes before the acknowledgement, and is shown as the thread sent.
    act(() => review.event({ kind: 'threadCreated', thread: renameIt() }));
    expect(screen.getByText('Not picked up yet')).toBeInTheDocument();
    expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
    await settle(() => sent.answer({ thread: 7n, comment: 1n }, { event: false }));
    expect(screen.getByText('Not picked up yet')).toBeInTheDocument();
    expect(screen.getAllByText('Rename it?')).toHaveLength(1);
    // Posting doesn't open it.
    expect(screen.getByRole('article', { name: 'Thread on “Spec”' })).toHaveClass('preview');
    await waitFor(() => expect(highlights(posted)).toEqual([{ id: 't7', seed: '7', kind: 'thread', start: 2, end: 6, opens: true }]));

    act(() => review.event({ kind: 'commentPickedUp', comments: [1n], threads: [] }));
    expect(screen.getByText('The agent is working on this')).toBeInTheDocument();
    expect(screen.queryByText('Picked up by the agent')).not.toBeInTheDocument();
    expect(screen.queryByText('Not picked up yet')).not.toBeInTheDocument();
  });

  it('are started with the comment shortcut in the doc, as Comment does, on a selection, from the frame alone', () => {
    const { posted } = liveScreen();
    const composer = () => screen.queryByRole('form', { name: 'New comment' });
    fromFrame({ kind: 'comment' });
    expect(composer()).not.toBeInTheDocument();

    selectSpec();
    fromFrame({ kind: 'comment' }, window);
    fromFrame('comment');
    fromFrame({ kind: ['comment'] });
    expect(composer()).not.toBeInTheDocument();
    fromFrame({ kind: 'comment' });
    expect(composer()!.querySelector('.quote')).toHaveTextContent('Spec');
    expect(document.querySelector('.comment-button')).toBeNull();
    expect(posted).toContainEqual({ kind: 'collapse', seq: 1 });
  });

  // As a browser delivers them: no render between the selection and the shortcut.
  it('are started with the comment shortcut on the selection reported right before it, not on the one shown', () => {
    liveScreen();
    const composer = () => screen.queryByRole('form', { name: 'New comment' });
    const at = { top: 10, left: 5, width: 30, height: 16 };
    const selectAndComment = (start: number, end: number, seq = 1) =>
      act(() => {
        const source = frame().contentWindow;
        window.dispatchEvent(new MessageEvent('message', { data: { kind: 'selection', seq, selection: { start, end, rect: at, focus: at, handles: [] } }, source }));
        window.dispatchEvent(new MessageEvent('message', { data: { kind: 'comment' }, source }));
      });

    selectAndComment(2, 6);
    expect(composer()!.querySelector('.quote')).toHaveTextContent('Spec');
    act(() => within(composer()!).getByRole('button', { name: 'Discard' }).click());

    selectSpec();
    selectAndComment(7, 9);
    expect(composer()!.querySelector('.quote')).toHaveTextContent('v2');
    act(() => within(composer()!).getByRole('button', { name: 'Discard' }).click());

    // A report of an older render is dropped, and the selection accepted before it goes too.
    selectSpec();
    selectAndComment(7, 9, 0);
    expect(composer()).not.toBeInTheDocument();
  });

  it('are not started on a selection past the snapshot’s quote bound, which the page says in Comment’s place, again on the shortcut', () => {
    liveScreen([], { bounds: { comment: 20000, quote: 4 } });
    const composer = () => screen.queryByRole('form', { name: 'New comment' });
    const note = () => screen.queryByRole('alert');
    // "Spec", at the bound.
    selectSpec();
    expect(screen.getByRole('button', { name: 'Comment' })).toBeInTheDocument();
    expect(note()).not.toBeInTheDocument();

    // "Spec v2", past it.
    const at = { top: 10, left: 5, width: 30, height: 16 };
    const longer = { kind: 'selection', seq: 1, selection: { start: 2, end: 9, rect: at, focus: at, handles: [] } };
    fromFrame(longer);
    expect(screen.queryByRole('button', { name: 'Comment' })).not.toBeInTheDocument();
    expect(note()).toHaveTextContent('Too long to comment on: select at most 4 characters');
    expect(note()).not.toHaveClass('refused');
    const shown = note();

    // The frame reports the selection again with the shortcut.
    fromFrame(longer);
    fromFrame({ kind: 'comment' });
    expect(composer()).not.toBeInTheDocument();
    expect(note()).toHaveClass('refused');
    expect(note()).not.toBe(shown);
    const refused = note();
    fromFrame(longer);
    fromFrame({ kind: 'comment' });
    expect(composer()).not.toBeInTheDocument();
    expect(note()).not.toBe(refused);

    // Selected again after another selection, without the shortcut: no shake.
    selectSpec();
    fromFrame(longer);
    expect(note()).toBeInTheDocument();
    expect(note()).not.toHaveClass('refused');
  });

  it.each([
    ['MacIntel', '⌘⌥M', 'Meta+Alt+M'],
    ['Win32', 'Ctrl+Alt+M', 'Control+Alt+M'],
  ])('hint at the comment shortcut on the desktop’s Comment button on %s', (platform, hint, keys) => {
    const spy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    onTestFinished(() => spy.mockRestore());
    liveScreen();
    selectSpec();
    const button = screen.getByRole('button', { name: 'Comment' });
    expect(button).toHaveTextContent(`Comment${hint}`);
    expect(button).toHaveAttribute('aria-keyshortcuts', keys);
  });

  // The window is 768 tall: Chrome's search panel may cover it from 648 down, the bottom bar does from 708.
  it('on a phone show Comment by the selection rather than in the bottom bar: below it and its handles, or above it while that is in the window’s bottom', () => {
    phone();
    liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    // Three lines selected with the focus on the middle one, which the button is neither below nor above.
    const select = (top: number) =>
      fromFrame({ kind: 'selection', seq: 1, selection: { start: 2, end: 6, rect: { top, left: 5, width: 30, height: 48 }, focus: { top: top + 16, left: 35, width: 0, height: 16 }, handles: [] } });
    const button = () => screen.getByRole('button', { name: 'Comment' });
    const height = (value: number) => Object.defineProperty(window, 'innerHeight', { value, configurable: true });
    onTestFinished(() => void height(768));

    select(10);
    expect(button()).toHaveTextContent(/^Comment$/);
    expect(button().closest('.doc-area')).not.toBeNull();
    expect(within(screen.getByRole('navigation', { name: 'Threads' })).queryByRole('button', { name: 'Comment' })).not.toBeInTheDocument();
    // Past the room the platform's handles take below the selection.
    expect(button().style.top).toBe('94px');

    select(564);
    expect(button().style.top).toBe('648px');
    select(565);
    expect(button().style.top).toBe('561px');

    // The window is 20 taller, and so the search panel's strip 20 lower, then as it was.
    height(788);
    act(() => void window.dispatchEvent(new Event('resize')));
    expect(button().style.top).toBe('649px');
    height(768);
    act(() => void window.dispatchEvent(new Event('resize')));
    expect(button().style.top).toBe('561px');

    // The page scrolled down by 300: below the selection is above the window's bottom again.
    const rect = vi.mocked(Element.prototype.getBoundingClientRect);
    const phoneRect = rect.getMockImplementation()!;
    rect.mockImplementation(function (this: Element) {
      return this.matches('.doc-area') ? new DOMRect(0, -300, 400, 2000) : phoneRect.call(this);
    });
    act(() => void window.dispatchEvent(new Event('scroll')));
    expect(button().style.top).toBe('649px');
    rect.mockImplementation(phoneRect);

    // An open thread's sheet covers the window from 400 down.
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 40, left: 0, width: 100, height: 16 }] }] });
    act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
    expect(screen.getByRole('dialog', { name: 'Thread' })).toBeInTheDocument();
    select(316);
    expect(button().style.top).toBe('400px');
    select(317);
    expect(button().style.top).toBe('313px');
  });

  // The instance takes the thread sent on version: its acknowledgement, after which the thread opened
  // still shows as sending, then its event, after which it shows its reply box. Which comes first is
  // shownThreads' (threadsModel.test.ts).
  async function take(review: ScriptedReview, sent: Call, opened: () => HTMLElement, version = 2n) {
    await settle(() => sent.answer({ thread: 7n, comment: 1n }, { event: false }));
    expect(within(opened()).queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
    act(() => review.event({ kind: 'threadCreated', thread: renameIt(version) }));
    expect(within(opened()).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
  }

  it('on a desktop, opened from their card while sending, stay open once the instance’s takes its place, keeping their passage revealed over the change stepped to', async () => {
    const { review, posted } = liveScreen();
    act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3, longer') }));
    await showChanges();
    commentOnSpec('Rename it?', (posted.findLast((m) => (m as { kind: string }).kind === 'render') as { seq: number }).seq);
    const sent = await nextCall(review, 'createThread');
    expect(screen.getByText('Sending…')).toBeInTheDocument();
    act(() => screen.getByRole('article', { name: 'Thread on “Spec”' }).click());
    const reveals = () => posted.flatMap((m) => ((m as { kind: string }).kind === 'reveal' ? [(m as { id: string }).id] : []));
    const [{ delivery }] = review.state.device.pending;
    expect(reveals()).toEqual(['change-0', `s${delivery}`]);

    const card = () => screen.getByRole('article', { name: 'Thread on “Spec”' });
    await take(review, sent, card, 3n);
    expect(card()).toHaveClass('active');
    await waitFor(() => expect(reveals()).toEqual(['change-0', `s${delivery}`, 't7']));
  });

  it('on a phone, opened from their marker while sending, stay open once the instance’s takes its place', async () => {
    phone();
    const { review, posted } = liveScreen();
    commentOnSpec('Rename it?');
    await nextCall(review, 'createThread');
    const [{ delivery }] = review.state.device.pending;
    expect(highlights(posted)).toHaveLength(1);
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: `s${delivery}`, rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
    act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
    expect(screen.getByRole('dialog', { name: 'Thread' })).toBeInTheDocument();

    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
    await take(review, await nextCall(review, 'createThread'), sheet);
  });

  it('on a phone, keep their marker, the same one, at their passage once the instance’s takes its place, before the frame reports the passage again', async () => {
    phone();
    const { review, posted } = liveScreen();
    commentOnSpec('Rename it?');
    const sent = await nextCall(review, 'createThread');
    const [{ delivery }] = review.state.device.pending;
    expect(highlights(posted)).toHaveLength(1);
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: `s${delivery}`, rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
    const marker = screen.getByRole('button', { name: 'Thread, sending' });

    await settle(() => sent.answer({ thread: 7n, comment: 1n }, { event: false }));
    act(() => review.event({ kind: 'threadCreated', thread: renameIt() }));
    expect(marker).toHaveAccessibleName(/^Thread, waiting/);
    expect(screen.getAllByRole('button', { name: /^Thread,/ })).toEqual([marker]);
    expect(marker.style.top).toBe('100px');
  });

  it('show a thread started on a version the doc moved on from as placing, undrawn, until the instance places it', async () => {
    const { review, posted } = liveScreen();
    commentOnSpec('Rename it?');
    await nextCall(review, 'createThread');
    expect(highlights(posted)).toHaveLength(1);
    act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# The Spec v3') }));
    expect(screen.getByText('Placing…')).toBeInTheDocument();
    await waitFor(() => expect(highlights(posted)).toEqual([]));
  });

  it('name the version their selection was made in, and take none made before a version arrived', async () => {
    const { review, posted } = liveScreen();
    const lastSeq = () => (posted.findLast((m) => (m as { kind: string }).kind === 'render') as { seq: number }).seq;
    const composer = () => screen.queryByRole('form', { name: 'New comment' });
    // A version arrives while the comment is written.
    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# A Spec v3') }));
    typeInBox(within(composer()!).getByRole('textbox', { name: 'Comment' }), 'Rename it?');
    act(() => within(composer()!).getByRole('button', { name: 'Comment' }).click());
    const sent = await nextCall(review, 'createThread');
    expect(sent.args[0]).toEqual({ version: 2n, start: 2, end: 6, quote: 'Spec' });

    // One arrives between the selection and Comment, before the frame reports the selection gone.
    const selection = { start: 4, end: 8, rect: { top: 10, left: 5, width: 30, height: 16 }, focus: { top: 10, left: 35, width: 0, height: 16 }, handles: [] };
    fromFrame({ kind: 'selection', seq: lastSeq(), selection });
    expect(screen.getByRole('button', { name: 'Comment' })).toBeInTheDocument();
    act(() => review.event({ kind: 'docChanged', doc: doc(4n, '# The Spec v4') }));
    await waitFor(() => expect(lastSeq()).toBe(3));
    expect(screen.queryByRole('button', { name: 'Comment' })).not.toBeInTheDocument();
    fromFrame({ kind: 'comment' });
    expect(composer()).not.toBeInTheDocument();
  });

  it('show a comment the instance acknowledged before its event once, as posted once the event comes', async () => {
    const { review } = liveScreen();
    commentOnSpec('Rename it?');
    const sent = await nextCall(review, 'createThread');
    await settle(() => sent.answer({ thread: 7n, comment: 1n }, { event: false }));
    expect(screen.getAllByText('Rename it?')).toHaveLength(1);
    expect(screen.getByText('Sending…')).toBeInTheDocument();

    act(() => review.event({ kind: 'threadCreated', thread: renameIt() }));
    expect(screen.getByText('Not picked up yet')).toBeInTheDocument();
    expect(screen.getAllByText('Rename it?')).toHaveLength(1);
    expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
  });

  it('keep a comment the instance refused for another reason, with its text and the instance’s, until dismissed', async () => {
    const { review } = liveScreen();
    commentOnSpec('Far too long');
    const sent = await nextCall(review, 'createThread');
    await settle(() => sent.refuse(ErrorCode.FAILED_PRECONDITION, 'A comment can be at most 20,000 characters'));
    const notice = screen.getByRole('region', { name: 'Comments not delivered' });
    expect(notice).toHaveTextContent('Not delivered: A comment can be at most 20,000 characters. Your comment:');
    expect(notice).not.toHaveTextContent('the review ended');
    expect(notice).toHaveTextContent('Far too long');
    expect(screen.queryByText('Sending…')).not.toBeInTheDocument();

    act(() => within(notice).getByRole('button', { name: 'Dismiss' }).click());
    expect(screen.queryByRole('region', { name: 'Comments not delivered' })).not.toBeInTheDocument();
  });

  it('show a comment kept as refused from an earlier load', () => {
    const comment = { review: 'r1', text: 'Far too long', kind: 'thread' as const, anchor: { version: 2n, start: 2, end: 6, quote: 'Spec' } };
    liveScreen([], {}, { undelivered: [{ delivery: 'd9', comment, code: ErrorCode.FAILED_PRECONDITION, message: 'A comment can be at most 20,000 characters' }] });
    const kept = screen.getByRole('region', { name: 'Comments not delivered' });
    expect(kept).toHaveTextContent('Not delivered: A comment can be at most 20,000 characters. Your comment:');
    expect(kept).toHaveTextContent('Far too long');
  });

  it('show a comment another tab sent as sending, and as posted once its event comes, keeping the open thread and its reply', () => {
    const { review } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    const open = screen.getByRole('article', { name: 'Thread on “Spec”' });
    act(() => open.click());
    typeInBox(within(open).getByRole('textbox', { name: 'Reply' }), 'Half a reply');
    act(() => void review.sentElsewhere({ review: 'r1', text: 'From the other tab', kind: 'thread', anchor: { version: 2n, start: 2, end: 6, quote: 'Spec' } }));
    expect(screen.getByText('From the other tab')).toBeInTheDocument();
    expect(screen.getByText('Sending…')).toBeInTheDocument();

    // Asked for after a revision a reply named: not live.
    const t8 = threadOf(threadMessage(8n, [commentMessage(2n, Author.OWNER, 'From the other tab', false, 8n)]));
    act(() => review.event({ kind: 'threadCreated', thread: t8 }, false));
    expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
    expect(screen.getAllByText('From the other tab')).toHaveLength(1);
    expect(boxMarkdown(within(open).getByRole('textbox', { name: 'Reply' }))).toBe('Half a reply');
  });

  it('put back a comment or reply this browser couldn’t keep, saying it wasn’t sent', async () => {
    const { review } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const full = () => new DOMException('storage is full', 'QuotaExceededError');

    commentOnSpec('Kept here');
    const created = await nextCall(review, 'createThread');
    await settle(() => created.fail(full()));
    const composer = screen.getByRole('form', { name: 'New comment' });
    expect(boxMarkdown(within(composer).getByRole('textbox', { name: 'Comment' }))).toBe('Kept here');
    expect(within(composer).getByRole('alert')).toHaveTextContent('Not sent');
    act(() => within(composer).getByRole('button', { name: 'Discard' }).click());

    const open = screen.getByRole('article', { name: 'Thread on “Spec”' });
    act(() => open.click());
    typeInBox(within(open).getByRole('textbox', { name: 'Reply' }), 'Well?');
    act(() => within(open).getByRole('button', { name: 'Reply' }).click());
    const replied = await nextCall(review, 'reply');
    await settle(() => replied.fail(full()));
    expect(boxMarkdown(within(open).getByRole('textbox', { name: 'Reply' }))).toBe('Well?');
    expect(within(open).getByRole('alert')).toHaveTextContent('Not sent');
    expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
  });

  // React stops the page after 50 updates in a row that each leave another waiting, which threads arriving one right
  // after another would reach, each drawn with what the last one left.
  it.each(['no thread', 'a thread'])('leave nothing waiting to be drawn with the next one, with %s open', async (open) => {
    // Taller than the room between their passages, so that each thread changes which cards collapse.
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
    onTestFinished(() => height.mockRestore());
    // Each card is in the window once it's drawn.
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          queueMicrotask(() => flushSync(() => this.callback([{ target, isIntersecting: true }] as unknown as IntersectionObserverEntry[], this as unknown as IntersectionObserver)));
        }
        unobserve() {}
        disconnect() {}
      },
    );
    onTestFinished(() => void vi.unstubAllGlobals());
    const onDrawn = vi.fn();
    const { review } = liveScreen([threadMessage(1000n, [commentMessage(1n, Author.OWNER, 'Why?', true, 1000n)])], {}, { onDrawn });
    const positions = [{ id: 't1000', rects: [{ top: 20, left: 0, width: 100, height: 16 }] }];
    fromFrame({ kind: 'positions', seq: 1, positions });
    if (open === 'a thread') act(() => screen.getByRole('article', { name: 'Thread on “Spec”' }).click());
    // React draws as it does in the browser: act() would draw what is waiting too.
    const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    environment.IS_REACT_ACT_ENVIRONMENT = false;
    onTestFinished(() => void (environment.IS_REACT_ACT_ENVIRONMENT = true));
    const microtasks = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };

    const left: number[] = [];
    for (const id of [1n, 2n, 3n, 4n]) {
      review.event({ kind: 'threadCreated', thread: threadOf(threadMessage(id, [commentMessage(id * 100n, Author.AGENT, 'Why?', false, id)], undefined, `Topic ${id}`)) });
      await microtasks();
      positions.push({ id: `t${id}`, rects: [{ top: Number(id) * 40, left: 0, width: 100, height: 16 }] });
      window.dispatchEvent(new MessageEvent('message', { data: { kind: 'positions', seq: 1, positions: [...positions] }, source: frame().contentWindow }));
      await microtasks();
      const drawn = onDrawn.mock.calls.length;
      // What waits is drawn in a later task.
      for (let i = 0; i < 3; i++) await new Promise((done) => setTimeout(done));
      left.push(onDrawn.mock.calls.length - drawn);
    }
    expect(document.querySelectorAll('.threads-column article')).toHaveLength(5);
    expect(left).toEqual([0, 0, 0, 0]);
  });
});
