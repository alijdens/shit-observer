import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { boxMarkdown, typeInBox } from '../commentEditor/testing';
import type { SourceHighlight } from '../frame/messages';
import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import type { ScriptedReview } from './scriptedReview';
import { commentMessage, commentOf, fromFrame, highlights, liveScreen, nextCall, scrollEnds, settle, threadMessage, type ThreadInit } from './screenTesting';

// Past the frames the column settles in after the passages moved.
const settled = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))));

// The agent resolves t, or the owner does.
const resolvedNow = (review: ScriptedReview, t: ThreadInit, by: 'agent' | 'owner' = 'agent') =>
  act(() => review.event({ kind: 'threadUpdated', thread: t.id, resolved: { by, at: new Date() } }));

describe('threads', () => {
  describe('opened in the column, fold their earlier replies', () => {
    const asked = (id: bigint, text: string) => commentMessage(id, Author.OWNER, text, true);
    const answered = (id: bigint, text: string) => commentMessage(id, Author.AGENT, text);
    const card = (quote: string) => screen.getByRole('article', { name: `Thread on “${quote}”` });
    // The text of each comment the card shows, and the button for those it folds.
    const shown = (card: HTMLElement) =>
      [...card.querySelectorAll('.comments > li')].map((li) => li.querySelector('.comment-text')?.textContent ?? li.textContent);
    const other = threadMessage(8n, [commentMessage(9n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Other');
    const longer = threadMessage(7n, [asked(1n, 'Why?'), asked(2n, 'Well?'), asked(3n, 'Hello?'), answered(4n, 'Speed.'), asked(5n, 'Sure?'), answered(6n, 'Yes.')]);

    it('but for new replies, the fold fixed while open, until the button shows them, and again once opened again', async () => {
      const { review } = liveScreen([longer, other]);
      act(() => card('Spec').click());
      expect(shown(card('Spec'))).toEqual(['Why?', '1 other reply', 'Hello?', 'Speed.', 'Sure?', 'Yes.']);

      // Seen once opened, its replies stay; the agent's answer comes after them.
      await waitFor(() => expect(within(card('Spec')).queryByText('New')).not.toBeInTheDocument());
      expect(review.state.device.seen).toEqual({ '7': 6n });
      expect(shown(card('Spec'))).toEqual(['Why?', '1 other reply', 'Hello?', 'Speed.', 'Sure?', 'Yes.']);
      act(() => review.event({ kind: 'commentAdded', comment: commentOf(answered(7n, 'Faster.')) }));
      expect(shown(card('Spec'))).toEqual(['Why?', '1 other reply', 'Hello?', 'Speed.', 'Sure?', 'Yes.', 'Faster.']);

      act(() => within(card('Spec')).getByRole('button', { name: '1 other reply' }).click());
      expect(shown(card('Spec'))).toEqual(['Why?', 'Well?', 'Hello?', 'Speed.', 'Sure?', 'Yes.', 'Faster.']);

      act(() => card('Other').click());
      act(() => card('Spec').click());
      expect(shown(card('Spec'))).toEqual(['Why?', '4 other replies', 'Yes.', 'Faster.']);
    });

    it('the same after the list of threads takes the column’s place and gives it back, as the thread stays open', async () => {
      const { review } = liveScreen([longer, other]);
      act(() => card('Spec').click());
      await waitFor(() => expect(within(card('Spec')).queryByText('New')).not.toBeInTheDocument());
      expect(review.state.device.seen).toEqual({ '7': 6n });
      const throughList = () => {
        act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
        act(() => screen.getByRole('button', { name: /^Threads \(/, pressed: true }).click());
      };
      throughList();
      expect(card('Spec')).toHaveClass('active');
      expect(shown(card('Spec'))).toEqual(['Why?', '1 other reply', 'Hello?', 'Speed.', 'Sure?', 'Yes.']);

      act(() => within(card('Spec')).getByRole('button', { name: '1 other reply' }).click());
      throughList();
      expect(shown(card('Spec'))).toEqual(['Why?', 'Well?', 'Hello?', 'Speed.', 'Sure?', 'Yes.']);
    });

    it('none when opened from a preview’s line for the replies it hides', () => {
      liveScreen([threadMessage(7n, [asked(1n, 'Why?'), asked(2n, 'Well?'), asked(3n, 'Sure?'), asked(4n, 'Now?')]), other]);
      act(() => within(card('Spec')).getByText('2 more replies').click());
      expect(card('Spec')).toHaveClass('active');
      expect(shown(card('Spec'))).toEqual(['Why?', 'Well?', 'Sure?', 'Now?']);

      act(() => card('Other').click());
      act(() => card('Spec').click());
      expect(shown(card('Spec'))).toEqual(['Why?', '1 other reply', 'Sure?', 'Now?']);
    });

    it('as a resolved thread opened from the list', () => {
      liveScreen([{ ...threadMessage(7n, [asked(1n, 'Why?'), asked(2n, 'Well?'), asked(3n, 'Sure?'), asked(4n, 'Now?')], PlacementState.DETACHED), resolvedBy: Author.AGENT }]);
      act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
      act(() => screen.getByRole('tab', { name: 'Resolved (1)' }).click());
      act(() => screen.getByRole('button', { name: /Spec/ }).click());
      expect(shown(card('Spec'))).toEqual(['Why?', '1 other reply', 'Sure?', 'Now?']);
    });
  });

  it('open at their passage from a card in the column, leaving the page where it is when the passage shows', () => {
    const scrollTo = vi.spyOn(window, 'scrollTo');
    const { posted } = liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Other'),
    ]);
    const passages = (revealed: string) => ({
      kind: 'positions',
      seq: 1,
      positions: [
        { id: 't7', rects: [{ top: 300, left: 0, width: 100, height: 16 }] },
        { id: 't8', rects: [{ top: 2000, left: 0, width: 100, height: 16 }] },
      ],
      revealed,
    });

    act(() => screen.getByRole('article', { name: 'Thread on “Spec”' }).click());
    expect(posted.at(-1)).toEqual({ kind: 'reveal', seq: 1, id: 't7' });
    fromFrame(passages('t7'));
    expect(scrollTo).not.toHaveBeenCalled();

    act(() => screen.getByRole('article', { name: 'Thread on “Other”' }).click());
    expect(posted.at(-1)).toEqual({ kind: 'reveal', seq: 1, id: 't8' });
    fromFrame(passages('t8'));
    expect(scrollTo.mock.calls).toEqual([[{ top: 2000 - window.innerHeight / 3, behavior: 'smooth' }]]);
    scrollEnds();
  });

  it('open from a click on their highlight, only those placed in the version shown, over a comment being written, which stays a draft', async () => {
    const { review, posted } = liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      threadMessage(8n, [commentMessage(2n, Author.OWNER, 'Where did it go?', false, 8n)], PlacementState.DETACHED, 'lost words'),
    ]);
    const reveals = () => posted.filter((m) => (m as { kind: string }).kind === 'reveal');
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());

    for (const id of ['t99', 't8', 'draft', '7', 42]) fromFrame({ kind: 'highlight-click', id });
    expect(screen.getByRole('complementary', { name: 'All threads' })).toBeInTheDocument();
    expect(reveals()).toEqual([]);

    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(screen.queryByRole('complementary', { name: 'All threads' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'Thread on “Spec”' })).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
    expect(reveals()).toEqual([{ kind: 'reveal', seq: 1, id: 't7' }]);

    const select = () =>
      fromFrame({ kind: 'selection', seq: 1, selection: { start: 2, end: 6, rect: { top: 10, left: 5, width: 30, height: 16 }, focus: { top: 10, left: 35, width: 0, height: 16 }, handles: [] } });
    // Nothing typed, nothing lost.
    select();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    typeInBox(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }), ' ');
    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(screen.queryByRole('form', { name: 'New comment' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'Thread on “Spec”' })).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();

    select();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    typeInBox(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }), 'Half a thought');
    expect(highlights(posted)).toContainEqual({ id: 'draft', seed: 'draft', kind: 'draft', start: 2, end: 6 });
    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(screen.queryByRole('form', { name: 'New comment' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'Thread on “Spec”' })).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
    const unsent = await waitFor(() => {
      const h = highlights(posted).find((h) => (h as SourceHighlight).id.startsWith('u')) as SourceHighlight;
      expect(h).toMatchObject({ kind: 'thread', start: 2, end: 6, opens: true });
      return h;
    });
    fromFrame({ kind: 'highlight-click', id: unsent.id });
    const composer = screen.getByRole('form', { name: 'New comment' });
    expect(boxMarkdown(within(composer).getByRole('textbox', { name: 'Comment' }))).toBe('Half a thought');
    expect(screen.queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();

    // Sent, it has no thread to open until the instance has it.
    act(() => within(composer).getByRole('button', { name: 'Comment' }).click());
    await nextCall(review, 'createThread');
    expect(screen.getByText('Sending…')).toBeInTheDocument();
    fromFrame({ kind: 'highlight-click', id: `s${review.state.device.pending[0].delivery}` });
    expect(screen.queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
    expect(reveals()).toHaveLength(3);
  });

  it('on a desktop put the cursor in the reply box when their highlight is clicked, again on the one open, but not when the card is nor when the column is drawn again', () => {
    const scrollTo = vi.spyOn(window, 'scrollTo');
    liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Other'),
    ]);
    const reply = (quote: string) => within(screen.getByRole('article', { name: `Thread on “${quote}”` })).getByRole('textbox', { name: 'Reply' });

    act(() => screen.getByRole('article', { name: 'Thread on “Spec”' }).click());
    expect(reply('Spec')).not.toHaveFocus();

    fromFrame({ kind: 'highlight-click', id: 't8' });
    expect(reply('Other')).toHaveFocus();
    // Where opening the thread scrolls the page to, and no further: the box's editor focuses without scrolling
    // where the browser can, which jsdom can't.
    expect(scrollTo).not.toHaveBeenCalled();

    (document.activeElement as HTMLElement).blur();
    fromFrame({ kind: 'highlight-click', id: 't8' });
    expect(reply('Other')).toHaveFocus();

    (document.activeElement as HTMLElement).blur();
    act(() => screen.getByRole('article', { name: 'Thread on “Spec”' }).click());
    expect(reply('Spec')).not.toHaveFocus();
    act(() => screen.getByRole('article', { name: 'Thread on “Other”' }).click());
    expect(reply('Other')).not.toHaveFocus();

    fromFrame({ kind: 'highlight-click', id: 't8' });
    expect(reply('Other')).toHaveFocus();
    (document.activeElement as HTMLElement).blur();
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    act(() => screen.getByRole('button', { name: /^Threads \(/, pressed: true }).click());
    expect(reply('Other')).not.toHaveFocus();
  });

  it('on a desktop open a resolved thread from a click on their highlight as before', () => {
    const done = { ...threadMessage(8n, [commentMessage(20n, Author.OWNER, 'About Done', true, 8n)], PlacementState.UNCHANGED, 'Done'), resolvedBy: Author.AGENT };
    liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]), done]);
    fromFrame({ kind: 'highlight-click', id: 't8' });
    const card = screen.getByRole('article', { name: 'Thread on “Done”' });
    expect(card).toHaveClass('active');
    expect(within(card).queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });

  it('on a desktop let go of the open thread when the doc is clicked away from a highlight, not over a comment being written', () => {
    const { posted } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    const kind = () => (highlights(posted) as { id: string; kind: string }[]).find((h) => h.id === 't7')?.kind;
    const reveals = () => posted.filter((m) => (m as { kind: string }).kind === 'reveal').length;

    fromFrame({ kind: 'doc-click' });
    expect(reveals()).toBe(0);
    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(kind()).toBe('open');
    fromFrame({ kind: 'doc-click' });
    expect(kind()).toBe('thread');
    expect(reveals()).toBe(1);

    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(kind()).toBe('open');
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 2, end: 6, rect: { top: 10, left: 5, width: 30, height: 16 }, focus: { top: 10, left: 35, width: 0, height: 16 }, handles: [] } });
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    typeInBox(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }), 'Half a thought');
    fromFrame({ kind: 'doc-click' });
    expect(boxMarkdown(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }))).toBe('Half a thought');
  });

  it('leave a tap on a desktop’s doc selecting the word the browser selects, with a thread open or not', () => {
    const { posted } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    fromFrame({ kind: 'highlight-click', id: 't7' });
    fromFrame({ kind: 'doc-click' });
    expect(posted.filter((m) => (m as { kind: string }).kind === 'tap-selects')).toEqual([]);
  });

  it('on a desktop collapse a crowded run of cards into circles where their cards would have been, in the doc’s order, which open their thread', async () => {
    // jsdom lays nothing out: every box of the column is 120 tall, its card's margin of 8 included.
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get');
    const heights = (card: (el: HTMLElement) => number) =>
      height.mockImplementation(function (this: HTMLElement) {
        return this.matches('article') ? card(this) : 120;
      });
    heights(() => 112);
    onTestFinished(() => height.mockRestore());
    const quotes = ['A', 'B', 'C', 'D', 'E'];
    const ids = quotes.map((_, i) => BigInt(7 + i));
    const resized = new Set<() => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: () => void) {}
        observe() {
          resized.add(this.callback);
        }
        disconnect() {
          resized.delete(this.callback);
        }
      },
    );
    onTestFinished(() => void vi.unstubAllGlobals());
    const { review } = liveScreen(ids.map((id, i) => threadMessage(id, [commentMessage(id * 10n, Author.OWNER, 'Why?', false, id)], PlacementState.UNCHANGED, quotes[i])));
    // One paragraph, a line apart.
    fromFrame({ kind: 'positions', seq: 1, positions: ids.map((id, i) => ({ id: `t${id}`, rects: [{ top: 300 + 16 * i, left: 0, width: 100, height: 16 }] })) });
    const column = screen.getByRole('complementary', { name: 'Threads beside the doc' });
    const shown = () =>
      [...column.querySelectorAll<HTMLElement>('article, .marker')]
        .filter((el) => !el.closest('.folded'))
        .map((el) => (el.matches('.marker') ? `circle at ${el.style.top}` : el.getAttribute('aria-label')));
    // Stacked below B's card, a circle's room apart.
    expect(shown()).toEqual(['Thread on “A”', 'Thread on “B”', 'circle at 556px', 'circle at 608px', 'circle at 660px']);
    // A collapsed card shrinks into its circle.
    expect(screen.getByRole('article', { name: 'Thread on “C”', hidden: true }).closest<HTMLElement>('.column-box')!.style.top).toBe('556px');

    act(() => within(column).getAllByRole('button', { name: 'Thread, waiting for the agent' })[1].click());
    const d = screen.getByRole('article', { name: 'Thread on “D”' });
    expect(d).toHaveClass('active');
    // The column keeps room for it level with its passage: the cards above that would push it off collapse in turn.
    expect(shown()).toEqual(['circle at 116px', 'circle at 168px', 'Thread on “C”', 'Thread on “D”', 'Thread on “E”']);

    // Once the heights settle, the open card growing as the owner types would push E off its passage, but
    // the column holds until a comment is added.
    await settled();
    heights((el) => (el.matches('[aria-label="Thread on “D”"]') ? 392 : 112));
    act(() => resized.forEach((r) => r()));
    expect(shown()).toEqual(['circle at 116px', 'circle at 168px', 'Thread on “C”', 'Thread on “D”', 'Thread on “E”']);
    // The owner's, from another device: an agent's would bring the Unread stepper, whose room moves the cards.
    act(() => review.event({ kind: 'commentAdded', comment: commentOf(commentMessage(200n, Author.OWNER, 'Because.', false, 11n)) }));
    await waitFor(() => expect(shown()).toEqual(['circle at 116px', 'circle at 168px', 'Thread on “C”', 'Thread on “D”', 'circle at 756px']));
    heights(() => 112);
    act(() => resized.forEach((r) => r()));

    // A card holding a reply being written stays one when another thread opens, and those that fit around both.
    typeInBox(within(d).getByRole('textbox', { name: 'Reply' }), 'Hm');
    act(() => within(column).getAllByRole('button', { name: 'Thread, waiting for the agent' })[1].click());
    expect(shown()).toEqual(['Thread on “A”', 'Thread on “B”', 'circle at 444px', 'Thread on “D”', 'circle at 624px']);
  });

  describe('in a crowded column, as the owner scrolls', () => {
    // Twenty, on a line every 60px from 60 down, the last two on one, in a window 768 tall. jsdom lays nothing out: every
    // box of the column is 120 tall, and the doc's area is where the page is scrolled to.
    const ids = Array.from({ length: 20 }, (_, i) => BigInt(i + 1));
    const quote = (id: bigint) => `Q${id}`;
    const key = (id: bigint) => `.threads-column article[data-thread="t${id}"]`;
    const card = (id: bigint) => document.querySelector<HTMLElement>(key(id))!;
    const isCard = (id: bigint) => !card(id).closest('.folded');
    const circle = (id: bigint) => document.querySelector<HTMLElement>(`.circle-preview[data-threads~="t${id}"] .marker`);
    const crowded = async () => {
      const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(120);
      let y = 0;
      Object.defineProperty(window, 'scrollY', { get: () => y, configurable: true });
      onTestFinished(() => {
        height.mockRestore();
        delete (window as { scrollY?: unknown }).scrollY;
      });
      const { review } = liveScreen(ids.map((id) => threadMessage(id, [commentMessage(id * 10n, Author.OWNER, 'Why?', true, id)], PlacementState.UNCHANGED, quote(id))));
      document.querySelector('.doc-area')!.getBoundingClientRect = () => new DOMRect(0, -y, 100, 4000);
      const top = (id: bigint) => 60 * Number(id === 20n ? 19n : id);
      fromFrame({ kind: 'positions', seq: 1, positions: ids.map((id) => ({ id: `t${id}`, rects: [{ top: top(id), left: 0, width: 100, height: 16 }] })) });
      await settled();
      const scrollTo = async (to: number) => {
        act(() => {
          y = to;
          window.dispatchEvent(new Event('scroll'));
        });
        await settled();
      };
      const commented = (id: bigint) => act(() => review.event({ kind: 'commentAdded', comment: commentOf(commentMessage(900n + id, Author.OWNER, 'And?', true, id)) }));
      return { review, scrollTo, commented };
    };

    it('the cards ahead of them come back and those behind collapse, but the one that holds the focus, until the column is laid out again', async () => {
      const { scrollTo, commented } = await crowded();
      expect([isCard(8n), isCard(17n)]).toEqual([true, false]);
      act(() => card(8n).click());
      fromFrame({ kind: 'escape' });
      await settled();
      expect(card(8n)).toHaveFocus();

      await scrollTo(700);
      expect([isCard(3n), isCard(8n), isCard(17n)]).toEqual([false, true, true]);
      expect(card(8n)).toHaveFocus();
      commented(12n);
      expect(isCard(8n)).toBe(false);
    });

    it('a circle that holds the focus as its cards come back passes it to the first', async () => {
      const { scrollTo } = await crowded();
      act(() => circle(17n)!.focus());
      await scrollTo(700);
      expect(circle(17n)).toBeNull();
      expect(card(17n)).toHaveFocus();
    });

    it('takes no focus back from where the owner put it since', async () => {
      const { scrollTo, commented } = await crowded();
      act(() => card(8n).click());
      fromFrame({ kind: 'escape' });
      await settled();
      act(() => card(8n).blur());
      await scrollTo(700);
      expect(isCard(8n)).toBe(false);
      commented(12n);
      await settled();
      expect(document.body).toHaveFocus();
    });

    it('an exploded circle’s cards stay out, and a resolved thread stays beside the doc, until the column is laid out again', async () => {
      const { review, scrollTo, commented } = await crowded();
      act(() => circle(19n)!.click());
      expect([isCard(19n), isCard(20n)]).toEqual([true, true]);
      await resolvedNow(review, threadMessage(2n, []));
      await scrollTo(400);
      expect(circle(19n)).toBeNull();
      expect(card(2n)).toBeInTheDocument();
      commented(12n);
      expect(circle(19n)).not.toBeNull();
      expect(card(2n)).not.toBeInTheDocument();
    });
  });

  describe('resolved', () => {
    const resolvedOn = (id: bigint, quote: string, state = PlacementState.UNCHANGED, start = 2n): ThreadInit => {
      const t = threadMessage(id, [commentMessage(id * 10n, Author.OWNER, `About ${quote}`, true, id)], state, quote);
      if (state !== PlacementState.DETACHED) t.placement = { ...t.placement, start, end: start + 1n };
      return { ...t, resolvedBy: Author.AGENT };
    };
    // With a reply the owner hasn't seen.
    const answered = (t: ThreadInit): ThreadInit => ({ ...t, comments: [...t.comments, commentMessage(t.id * 10n + 1n, Author.AGENT, 'Done it.', false, t.id)] });
    const count = () => screen.getByRole('button', { name: /^Threads \(/ }).querySelector('.count')!;
    const card = (quote: string) => screen.getByRole('article', { name: `Thread on “${quote}”` });
    const column = () => screen.getByRole('complementary', { name: 'Threads beside the doc' });
    const articles = (within: HTMLElement) => [...within.querySelectorAll('article')].map((a) => a.getAttribute('aria-label'));
    const rect = (top: number) => [{ top, left: 0, width: 100, height: 16 }];
    const open = threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]);

    it('stay at their passage while they hold a reply the owner hasn’t seen, a detached one at the column’s top, and leave once read and closed', async () => {
      const { review, posted } = liveScreen([
        open,
        resolvedOn(8n, 'Done', PlacementState.UNCHANGED, 4n),
        answered(resolvedOn(9n, 'lost words', PlacementState.DETACHED)),
        resolvedOn(10n, 'gone', PlacementState.DETACHED),
        answered(resolvedOn(11n, '#', PlacementState.UNCHANGED, 8n)),
      ]);
      fromFrame({ kind: 'positions', seq: 1, positions: [7, 8, 11].map((id) => ({ id: `t${id}`, rects: rect(100 * id) })) });

      expect(articles(column())).toEqual(['Thread on “lost words”', 'Thread on “Spec”', 'Thread on “#”']);
      expect(within(column()).queryByRole('region')).not.toBeInTheDocument();
      expect(card('lost words').closest<HTMLElement>('.column-box')!.style.top).toBe('0px');
      expect(card('#').closest<HTMLElement>('.column-box')!.style.top).toBe('1100px');
      expect(card('#')).toHaveClass('resolved', 'preview');
      expect(card('#')).toHaveTextContent('Resolved by the agent');
      expect(card('#').querySelector('.new-count')).toHaveTextContent('1');
      // Their passages stay unpainted. A detached one with no point is at the doc's start, for a phone's marker.
      expect(highlights(posted)).toEqual([
        { id: 't7', seed: '7', kind: 'thread', start: 2, end: 6, opens: true },
        { id: 't8', seed: '8', kind: 'resolved', start: 4, end: 5, opens: true },
        { id: 't9', seed: '9', kind: 'point', start: 0, end: 0 },
        { id: 't10', seed: '10', kind: 'point', start: 0, end: 0 },
        { id: 't11', seed: '11', kind: 'resolved', start: 8, end: 9, opens: true },
      ]);

      act(() => card('#').click());
      expect(card('#')).toHaveClass('active');
      // Once its replies are recorded as seen.
      act(() => card('lost words').click());
      await waitFor(() => expect(articles(column())).toEqual(['Thread on “lost words”', 'Thread on “Spec”']));
      act(() => card('Spec').click());
      await waitFor(() => expect(articles(column())).toEqual(['Thread on “Spec”']));
      expect(review.state.device.seen).toEqual({ '9': 91n, '11': 111n });
    });

    it('a thread the agent resolves without replying stays beside the doc until a thread opens or closes, a comment is added or the passages move', async () => {
      const other = threadMessage(9n, [commentMessage(3n, Author.OWNER, 'And this?', false, 9n)], PlacementState.UNCHANGED, 'Other');
      const { review } = liveScreen([open, other]);
      fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: rect(100) }, { id: 't9', rects: rect(400) }] });
      await settled();
      resolvedNow(review, open);
      expect(card('Spec')).toHaveClass('resolved', 'preview');
      expect(articles(column())).toEqual(['Thread on “Spec”', 'Thread on “Other”']);

      act(() => card('Other').click());
      expect(articles(column())).toEqual(['Thread on “Other”']);
    });

    it('a thread the owner resolves leaves the column once the instance has resolved it, after the column settled', async () => {
      const other = threadMessage(9n, [commentMessage(3n, Author.OWNER, 'And this?', false, 9n)], PlacementState.UNCHANGED, 'Other');
      const { review } = liveScreen([open, other]);
      fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: rect(100) }, { id: 't9', rects: rect(400) }] });
      act(() => card('Spec').click());
      act(() => within(card('Spec')).getByRole('button', { name: 'Resolve' }).click());
      const resolving = await nextCall(review, 'resolve');
      expect(resolving.args).toEqual([7n]);
      await settled();
      expect(articles(column())).toEqual(['Thread on “Spec”', 'Thread on “Other”']);

      await settle(() => resolving.answer());
      expect(articles(column())).toEqual(['Thread on “Other”']);
    });

    it('a detached one with an unseen reply and a point sits in the stack at the point’s line, given to the frame as a point that opens nothing', () => {
      const lost = answered(threadMessage(9n, [commentMessage(90n, Author.OWNER, 'About lost words', true, 9n)], PlacementState.DETACHED, 'lost words'));
      const { posted } = liveScreen([open, { ...lost, placement: { ...lost.placement, lostAt: 6n } }]);
      expect(highlights(posted)).toContainEqual({ id: 't9', seed: '9', kind: 'point', start: 6, end: 6 });
      fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: rect(100) }, { id: 't9', rects: rect(500) }] });
      expect(articles(column())).toEqual(['Thread on “Spec”', 'Thread on “lost words”']);
      expect(card('lost words')).toHaveTextContent('Text removed since your comment');
      expect(card('lost words').closest<HTMLElement>('.column-box')!.style.top).toBe('500px');
    });

    it('open beside their passage from the list, and stay among the open ones when reopened', async () => {
      const done = resolvedOn(8n, 'Done', PlacementState.UNCHANGED, 4n);
      const { review, posted } = liveScreen([open, done, resolvedOn(9n, 'lost words', PlacementState.DETACHED)]);
      fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: rect(100) }, { id: 't8', rects: rect(400) }] });
      const fromList = (quote: string) => {
        act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
        const list = screen.getByRole('complementary', { name: 'All threads' });
        act(() => within(list).getByRole('tab', { name: /^Resolved/ }).click());
        act(() => within(list).getByRole('button', { name: new RegExp(quote) }).click());
      };
      fromList('Done');

      expect(card('Done')).toHaveClass('active');
      expect(card('Done').closest('.column-box')).toHaveClass('held');
      expect(highlights(posted)).toContainEqual({ id: 't8', seed: '8', kind: 'open', start: 4, end: 5, opens: true });
      expect(posted.at(-1)).toEqual({ kind: 'reveal', seq: 1, id: 't8' });

      act(() => within(card('Done')).getByRole('button', { name: 'Reopen' }).click());
      const reopening = await nextCall(review, 'reopen');
      expect(reopening.args).toEqual([8n]);
      await settle(() => reopening.answer());
      expect(card('Done')).not.toHaveClass('resolved');

      // One without a passage comes first in the column while it's open.
      fromList('lost words');
      expect(card('lost words')).toHaveClass('active');
      expect(card('lost words').closest('.column-box')).toHaveClass('held');
      expect(articles(column())).toEqual(['Thread on “lost words”', 'Thread on “Spec”', 'Thread on “Done”']);
    });

    it('make the count on Threads glow when resolved live, not as the page opens or when replayed after a reconnect', () => {
      const other = threadMessage(9n, [commentMessage(3n, Author.OWNER, 'And this?', false, 9n)], PlacementState.UNCHANGED, 'Other');
      const last = threadMessage(10n, [commentMessage(4n, Author.OWNER, 'And that?', false, 10n)], PlacementState.UNCHANGED, 'Last');
      const { review, posted } = liveScreen([open, resolvedOn(8n, 'Done'), other, last]);
      const resolvedHere = (id: string) => expect(highlights(posted)).toContainEqual(expect.objectContaining({ id, kind: 'resolved' }));
      expect(count()).not.toHaveClass('glow');

      // Replayed in the answer to a subscription after a reconnect.
      act(() => review.event({ kind: 'threadUpdated', thread: other.id, resolved: { by: 'agent', at: new Date() } }, false));
      resolvedHere('t9');
      expect(count()).not.toHaveClass('glow');

      resolvedNow(review, open);
      expect(count()).toHaveClass('glow');
      // Another resolve restarts the glow: the count is a new element, whose animation starts over.
      const glowing = count();
      resolvedNow(review, last);
      resolvedHere('t10');
      expect(count()).toHaveClass('glow');
      expect(count()).not.toBe(glowing);
      // The open ones, which three resolves leave none of.
      expect(count()).toHaveTextContent('(0)');
    });
  });
});
