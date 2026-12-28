// The threads' sheets and markers on a phone.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { boxMarkdown, typeInBox } from '../commentEditor/testing';
import type { SourceHighlight } from '../frame/messages';
import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import { commentMessage, fromFrame, highlights, liveScreen, media, nextCall, phone, scrollEnds, threadMessage, type ThreadInit } from './screenTesting';

// A ResizeObserver whose callbacks the test calls, as jsdom has none.
function resizes() {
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
  return () => act(() => resized.forEach((r) => r()));
}

const selectSpec = (top = 10) =>
  fromFrame({ kind: 'selection', seq: 1, selection: { start: 2, end: 6, rect: { top, left: 5, width: 30, height: 16 }, focus: { top, left: 35, width: 0, height: 16 }, handles: [] } });

const tapSelects = (posted: unknown[]) => (posted.filter((m) => (m as { kind: string }).kind === 'tap-selects').at(-1) as { selects: string } | undefined)?.selects;

describe('threads on a phone', () => {
  it('show their number in their sheet’s header', () => {
    phone();
    liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(within(screen.getByRole('dialog', { name: 'Thread' })).getByRole('heading', { level: 2 })).toHaveAccessibleName('Thread 7');
  });
  it('don’t put the cursor in the reply box when their highlight is clicked, nor when Previous or Next opens a thread', () => {
    phone();
    const other = threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'v2');
    liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]), { ...other, placement: { ...other.placement, start: 7n, end: 9n } }]);
    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });

    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(within(sheet()).getByRole('textbox', { name: 'Reply' })).not.toHaveFocus();
    act(() => within(sheet()).getByRole('button', { name: 'Next' }).click());
    expect(within(sheet()).getByRole('textbox', { name: 'Reply' })).not.toHaveFocus();
    act(() => within(sheet()).getByRole('button', { name: 'Previous' }).click());
    expect(within(sheet()).getByRole('textbox', { name: 'Reply' })).not.toHaveFocus();
  });

  it('open from a click on their highlight over a comment being written, which stays a draft with its own marker', async () => {
    phone();
    const { posted } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    const comment = () => within(screen.getByRole('dialog', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' });

    typeInBox(comment(), 'Half a thought');
    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(screen.queryByRole('dialog', { name: 'New comment' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Thread' })).toBeInTheDocument();

    const unsent = await waitFor(() => {
      const h = highlights(posted).find((h) => (h as SourceHighlight).id.startsWith('u')) as SourceHighlight;
      expect(h).toMatchObject({ start: 2, end: 6, opens: true });
      return h;
    });
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: unsent.id, rects: [{ top: 300, left: 0, width: 30, height: 16 }] }] });
    const marker = screen.getByRole('button', { name: 'New comment, not sent' });
    expect(marker.querySelector('.face .pencil')).not.toBeNull();
    act(() => marker.click());
    expect(boxMarkdown(comment())).toBe('Half a thought');
    expect(screen.queryByRole('dialog', { name: 'Thread' })).not.toBeInTheDocument();
  });

  it('close the thread’s sheet when the doc is clicked away from a highlight, or the markers’ room beside it, not over a comment being written', () => {
    phone();
    liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    const sheet = () => screen.queryByRole('dialog', { name: 'Thread' });

    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(sheet()).toBeInTheDocument();
    fromFrame({ kind: 'doc-click' });
    expect(sheet()).not.toBeInTheDocument();

    fromFrame({ kind: 'highlight-click', id: 't7' });
    act(() => within(sheet()!).getByRole('button', { name: 'Minimize' }).click());
    fromFrame({ kind: 'doc-click' });
    expect(sheet()).not.toBeInTheDocument();

    // Beside the doc, in the markers' room; a click on what's in it isn't one there.
    fromFrame({ kind: 'highlight-click', id: 't7' });
    const area = document.querySelector('.doc-area')!;
    fireEvent.click(area.querySelector('iframe')!, { detail: 1 });
    expect(sheet()).toBeInTheDocument();
    fireEvent.click(area, { detail: 1 });
    expect(sheet()).not.toBeInTheDocument();

    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    typeInBox(within(screen.getByRole('dialog', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }), 'Half a thought');
    fireEvent.click(area, { detail: 1 });
    fromFrame({ kind: 'doc-click' });
    expect(boxMarkdown(within(screen.getByRole('dialog', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }))).toBe('Half a thought');
  });

  it('ask the frame to select the sentence a tap falls in only with no thread open and no comment being written, and nothing otherwise', () => {
    phone();
    const { posted } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    expect(tapSelects(posted)).toBe('sentence');

    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(tapSelects(posted)).toBe('nothing');
    fromFrame({ kind: 'doc-click' });
    expect(tapSelects(posted)).toBe('sentence');

    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    expect(tapSelects(posted)).toBe('nothing');
  });

  it('open from a marker, their passage scrolled clear of the sheet', () => {
    phone();
    const scrollTo = vi.spyOn(window, 'scrollTo');
    const { posted } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    const passageAt = (top: number) => [{ id: 't7', rects: [{ top, left: 0, width: 100, height: 16 }] }];
    fromFrame({ kind: 'positions', seq: 1, positions: passageAt(500) });

    act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
    expect(screen.getByRole('dialog', { name: 'Thread' })).toBeInTheDocument();
    expect(posted.at(-1)).toEqual({ kind: 'reveal', seq: 1, id: 't7' });
    // In the window, under the sheet.
    fromFrame({ kind: 'positions', seq: 1, positions: passageAt(500), revealed: 't7' });
    expect(scrollTo.mock.calls).toEqual([[{ top: 500 - 400 / 3, behavior: 'smooth' }]]);
    scrollEnds();
  });

  it('mark the open thread’s passage and marker apart, and pulse the passage Previous and Next open once it’s scrolled to, not one opened by a tap', () => {
    phone();
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    onTestFinished(() => scrollTo.mockRestore());
    const other = threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'v2');
    const { posted } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]), { ...other, placement: { ...other.placement, start: 7n, end: 9n } }]);
    const sent = (kind: string) => posted.filter((m) => (m as { kind: string }).kind === kind);
    const pulses = () => sent('pulse').map((m) => (m as { id: string }).id);
    const kinds = () => (highlights(posted) as { id: string; kind: string }[]).map((h) => `${h.id} ${h.kind}`);
    // Whether each marker, in the doc's order, is the open thread's.
    const markers = () => screen.getAllByRole('button', { name: /^Thread,/ }).map((m) => m.classList.contains('open'));
    // t7 in view, t8 under the sheet.
    const at = (revealed?: string) =>
      fromFrame({
        kind: 'positions',
        seq: 1,
        positions: [
          { id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] },
          { id: 't8', rects: [{ top: 500, left: 0, width: 100, height: 16 }] },
        ],
        revealed,
      });
    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });

    at();
    expect(markers()).toEqual([false, false]);
    fromFrame({ kind: 'highlight-click', id: 't7' });
    at('t7');
    expect(kinds()).toEqual(['t7 open', 't8 thread']);
    expect(markers()).toEqual([true, false]);
    expect(pulses()).toEqual([]);

    // Under the sheet: it pulses once the scroll ends.
    act(() => within(sheet()).getByRole('button', { name: 'Next' }).click());
    at('t8');
    expect(kinds()).toEqual(['t7 thread', 't8 open']);
    expect(markers()).toEqual([false, true]);
    expect(pulses()).toEqual([]);
    scrollEnds();
    expect(pulses()).toEqual(['t8']);

    act(() => within(sheet()).getByRole('button', { name: 'Minimize' }).click());
    act(() => within(sheet()).getByRole('button', { name: 'Previous' }).click());
    expect(sheet()).toHaveClass('minimized');
    at('t7');
    expect(pulses()).toEqual(['t8', 't7']);
    expect(sent('flash')).toEqual([]);

    act(() => within(sheet()).getByRole('button', { name: 'Close' }).click());
    expect(markers()).toEqual([false, false]);
  });

  it('leave room below the doc as tall as the open sheet and the bottom bar it sits on, for its end to scroll clear of them', () => {
    phone();
    const resized = resizes();
    const scrollTo = vi.spyOn(window, 'scrollTo');
    liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 500, left: 0, width: 100, height: 16 }] }] });
    // The bottom bar's, from the stylesheet.
    const room = () => document.querySelector<HTMLElement>('.review-body')!.style.paddingBottom;
    expect(room()).toBe('');

    act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
    expect(room()).toBe(`${368 + 60}px`);
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      if (this.matches('.bottom-bar')) return new DOMRect(0, 708, 400, 60);
      return this.matches('.sheet') ? new DOMRect(0, 300, 400, 468) : new DOMRect();
    });
    resized();
    expect(room()).toBe(`${468 + 60}px`);

    act(() => within(screen.getByRole('dialog', { name: 'Thread' })).getByRole('button', { name: 'Close' }).click());
    expect(room()).toBe('');

    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    // A new comment's sheet sits on the bar as a thread's does.
    expect(screen.getByRole('dialog', { name: 'New comment' })).toHaveClass('on-bar');
    expect(room()).toBe(`${468 + 60}px`);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('minimize a thread sheet slid down to its header, the room below the doc following it, and keep it so through Next', () => {
    phone();
    const resized = resizes();
    const { posted } = liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Done'),
    ]);
    const passages = (revealed?: string) => ({
      kind: 'positions',
      seq: 1,
      positions: [
        { id: 't7', rects: [{ top: 500, left: 0, width: 100, height: 16 }] },
        { id: 't8', rects: [{ top: 900, left: 0, width: 100, height: 16 }] },
      ],
      revealed,
    });
    fromFrame(passages());
    const room = () => document.querySelector<HTMLElement>('.review-body')!.style.paddingBottom;
    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
    act(() => screen.getAllByRole('button', { name: /^Thread,/ })[0].click());
    expect(room()).toBe(`${368 + 60}px`);

    // Minimized, the sheet is its header, 60 tall on the bottom bar.
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      if (this.matches('.sheet')) return this.matches('.minimized') ? new DOMRect(0, 648, 400, 60) : new DOMRect(0, 340, 400, 368);
      return this.matches('.bottom-bar') ? new DOMRect(0, 708, 400, 60) : new DOMRect();
    });
    let top = 800;
    Object.defineProperty(sheet(), 'scrollTop', { get: () => top, set: (to: number) => void (top = to), configurable: true });
    fireEvent.scroll(sheet());
    const header = sheet().querySelector('header')!;
    fireEvent.pointerDown(header, { clientY: 400 });
    fireEvent.pointerMove(header, { clientY: 450 });
    fireEvent.pointerMove(header, { clientY: 550 });
    fireEvent.pointerUp(header);
    resized();
    expect(sheet()).toHaveClass('minimized');
    expect(within(sheet()).getByRole('textbox', { name: 'Reply', hidden: true })).not.toBeVisible();
    expect(room()).toBe(`${60 + 60}px`);
    fireEvent.scroll(window);
    expect(sheet()).toHaveClass('minimized');

    const scrollTo = vi.spyOn(window, 'scrollTo');
    fireEvent.pointerDown(within(sheet()).getByRole('button', { name: 'Next' }));
    act(() => within(sheet()).getByRole('button', { name: 'Next' }).click());
    expect(posted.at(-1)).toEqual({ kind: 'reveal', seq: 1, id: 't8' });
    expect(sheet()).toHaveClass('minimized');
    expect(within(sheet()).getByRole('article', { name: 'Thread on “Done”', hidden: true })).not.toBeVisible();
    fromFrame(passages('t8'));
    // A third down what the header leaves of the window.
    expect(scrollTo.mock.calls).toEqual([[{ top: 900 - 648 / 3, behavior: 'smooth' }]]);
    scrollEnds();
    // Not where t7 was scrolled.
    act(() => within(sheet()).getByRole('button', { name: 'Expand' }).click());
    expect(top).toBe(0);

    act(() => within(sheet()).getByRole('button', { name: 'Close' }).click());
    act(() => screen.getAllByRole('button', { name: /^Thread,/ })[0].click());
    expect(sheet()).not.toHaveClass('minimized');
  });

  it('minimize a thread sheet on a new selection in the doc, keeping its reply and the bottom bar over it, and place Comment by the selection clear of the sheet', async () => {
    phone();
    // Minimized, the sheet is its header on the bottom bar, from 640 down.
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      if (this.matches('.sheet')) return this.matches('.minimized') ? new DOMRect(0, 640, 400, 68) : new DOMRect(0, 400, 400, 308);
      return this.matches('.bottom-bar') ? new DOMRect(0, 708, 400, 60) : new DOMRect();
    });
    liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?'), commentMessage(2n, Author.AGENT, 'Speed. It scales too.')])]);
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 10, 10);
    onTestFinished(() => {
      delete (Range.prototype as Partial<Range>).getBoundingClientRect;
      document.getSelection()!.removeAllRanges();
    });
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
    act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
    const bar = () => screen.getByRole('navigation', { name: 'Threads' });
    typeInBox(within(sheet()).getByRole('textbox', { name: 'Reply' }), 'How much?');
    // The bar's height, from the phone's bottom bar, for the room the sheet leaves for it under it.
    expect(bar().parentElement!.style.getPropertyValue('--bottom-bar-height')).toBe('60px');
    expect(bar()).toHaveClass('over-sheet');

    // Quoting part of a comment selects in the sheet, not in the doc.
    const agentText = within(sheet()).getByText('Speed. It scales too.').firstChild!;
    const range = document.createRange();
    range.setStart(agentText, 0);
    range.setEnd(agentText, 6);
    // An earlier test's selection would make addRange do nothing.
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    expect(await within(sheet()).findByRole('button', { name: 'Quote' })).toBeInTheDocument();
    expect(sheet()).not.toHaveClass('minimized');

    const selectAt = (start: number, end: number, top: number) => {
      const at = { top, left: 5, width: 30, height: 16 };
      fromFrame({ kind: 'selection', seq: 1, selection: { start, end, rect: at, focus: at, handles: [] } });
    };
    const comment = () => document.querySelector<HTMLElement>('.comment-button');
    selectAt(2, 6, 360);
    expect(sheet()).toHaveClass('minimized');
    expect(bar()).toHaveClass('over-sheet');
    // Below the selection and its handles, above the minimized sheet; the open one would have it above.
    expect(comment()!.style.top).toBe('412px');
    expect(boxMarkdown(within(sheet()).getByRole('textbox', { name: 'Reply', hidden: true }))).toBe('How much?');

    // Dropping it leaves the sheet minimized, which opens again with the reply.
    fromFrame({ kind: 'selection', seq: 1, selection: null });
    expect(sheet()).toHaveClass('minimized');
    expect(comment()).toBeNull();
    act(() => within(sheet()).getByRole('button', { name: 'Expand' }).click());
    expect(sheet()).not.toHaveClass('minimized');
    expect(bar()).toHaveClass('over-sheet');
    expect(boxMarkdown(within(sheet()).getByRole('textbox', { name: 'Reply' }))).toBe('How much?');

    // Opened again over a selection, the sheet has its Comment placed above it.
    selectAt(2, 6, 360);
    expect(sheet()).toHaveClass('minimized');
    act(() => within(sheet()).getByRole('button', { name: 'Expand' }).click());
    expect(comment()!.style.top).toBe('356px');
    // The same selection moved by a scroll is not a new one.
    selectAt(2, 6, 330);
    expect(sheet()).not.toHaveClass('minimized');

    // Comment starts the new comment as with no sheet open.
    selectAt(3, 6, 40);
    expect(sheet()).toHaveClass('minimized');
    act(() => comment()!.click());
    expect(screen.queryByRole('dialog', { name: 'Thread' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('dialog', { name: 'New comment' })).getByText('pec')).toBeInTheDocument();
  });

  it('keep a thread sheet at full screen through Next and a minimize by a selection, the toast above the bottom bar over it, and open another thread at the open height, after a Resolve too', async () => {
    phone();
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      if (this.matches('.sheet')) return this.matches('.full') ? new DOMRect(0, 0, 400, 708) : this.matches('.minimized') ? new DOMRect(0, 640, 400, 68) : new DOMRect(0, 400, 400, 308);
      return this.matches('.bottom-bar') ? new DOMRect(0, 708, 400, 60) : new DOMRect();
    });
    const { review } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]), threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Done')]);
    fromFrame({
      kind: 'positions',
      seq: 1,
      positions: [
        { id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] },
        { id: 't8', rects: [{ top: 300, left: 0, width: 100, height: 16 }] },
      ],
    });
    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
    const press = (name: string) => act(() => within(sheet()).getByRole('button', { name: (n) => n === name }).click());
    const toastBottom = () => document.querySelector<HTMLElement>('.toast-region')!.style.bottom;
    act(() => screen.getAllByRole('button', { name: /^Thread,/ })[0].click());
    expect(toastBottom()).toBe(`${768 - 400}px`);

    press('Full screen');
    expect(sheet()).toHaveClass('full');
    expect(toastBottom()).toBe(`${768 - 708}px`);
    press('Next');
    expect(within(sheet()).getByText('And this?')).toBeInTheDocument();
    expect(sheet()).toHaveClass('full');

    fromFrame({ kind: 'selection', seq: 1, selection: { start: 2, end: 6, rect: { top: 360, left: 5, width: 30, height: 16 }, focus: { top: 360, left: 5, width: 30, height: 16 }, handles: [] } });
    expect(sheet()).toHaveClass('minimized');
    expect(sheet()).not.toHaveClass('full');
    press('Expand');
    expect(sheet()).toHaveClass('full');

    act(() => within(screen.getByRole('navigation', { name: 'Threads' })).getByRole('button', { name: 'Resolve' }).click());
    expect((await nextCall(review, 'resolve')).args).toEqual([8n]);
    act(() => void fireEvent.keyDown(document.body, { key: 'j' }));
    expect(within(sheet()).getByText('Why?')).toBeInTheDocument();
    expect(sheet()).not.toHaveClass('full');

    press('Full screen');
    press('Close');
    act(() => screen.getAllByRole('button', { name: /^Thread,/ })[0].click());
    expect(sheet()).not.toHaveClass('full');
    expect(within(sheet()).getByRole('button', { name: 'Full screen' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('open the list from the bottom bar under a minimized thread sheet, in the thread’s place', () => {
    phone();
    liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
    act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
    act(() => within(screen.getByRole('dialog', { name: 'Thread' })).getByRole('button', { name: 'Minimize' }).click());
    act(() => within(screen.getByRole('navigation', { name: 'Threads' })).getByRole('button', { name: 'Threads (1)' }).click());
    expect(screen.queryByRole('dialog', { name: 'Thread' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'All threads' })).toBeInTheDocument();
  });

  it('show the open sheet’s actions in the bottom bar in place of Tell the agent, after Threads and Unread, which a new comment’s has not', () => {
    phone();
    const { review } = liveScreen(
      [
        threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
        { ...threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Done'), resolvedBy: Author.OWNER },
        threadMessage(9n, [commentMessage(3n, Author.AGENT, 'Unseen.', false, 9n)], PlacementState.UNCHANGED, 'v2'),
      ],
      { takesEdits: true, unreadEdits: { count: 2, told: false } },
    );
    const bar = () => screen.getByRole('navigation', { name: 'Threads' });
    const buttons = () => within(bar()).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);
    const sheet = (name = 'Thread') => screen.getByRole('dialog', { name });
    const press = (name: string, on = 'Thread') => act(() => within(sheet(on)).getByRole('button', { name }).click());
    const resting = ['Threads (2)', 'Unread 1 ›', 'Tell the agent, 2 edits'];
    expect(buttons()).toEqual(resting);
    expect(within(bar()).getByRole('button', { name: 'Threads (2)' })).toHaveTextContent(/^2$/);

    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(buttons()).toEqual(['Threads (2)', 'Unread 1 ›', 'Resolve', 'Reply']);
    expect(within(sheet()).queryByRole('button', { name: /^(Resolve|Reply)$/ })).not.toBeInTheDocument();
    expect(within(bar()).getByRole('button', { name: 'Reply' })).toBeDisabled();
    press('Full screen');
    expect(buttons()).toEqual(['Threads (2)', 'Unread 1 ›', 'Resolve', 'Reply']);
    press('Exit full screen');

    press('Minimize');
    expect(buttons()).toEqual(resting);

    act(() => within(bar()).getByRole('button', { name: /^Threads/ }).click());
    const list = () => screen.getByRole('dialog', { name: 'All threads' });
    act(() => within(list()).getByRole('tab', { name: 'Resolved (1)' }).click());
    act(() => within(list()).getByRole('button', { name: /Done/ }).click());
    expect(buttons()).toEqual(['Threads (2)', 'Unread 1 ›', 'Reopen']);
    expect(within(sheet()).queryByRole('button', { name: 'Reopen' })).not.toBeInTheDocument();

    press('Close');
    expect(buttons()).toEqual(resting);
    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    expect(buttons()).toEqual(['Threads (2)', 'Discard', 'Comment']);
    press('Full screen', 'New comment');
    expect(buttons()).toEqual(['Threads (2)', 'Discard', 'Comment']);
    press('Exit full screen', 'New comment');
    press('Minimize', 'New comment');
    expect(buttons()).toEqual(resting);
    press('Expand', 'New comment');
    // Threads takes the new comment's place, which stays a draft.
    typeInBox(within(sheet('New comment')).getByRole('textbox', { name: 'Comment' }), 'Half a thought');
    act(() => within(bar()).getByRole('button', { name: /^Threads/ }).click());
    expect(screen.queryByRole('dialog', { name: 'New comment' })).not.toBeInTheDocument();
    expect(within(sheet('All threads')).getByRole('button', { name: /Your comment is a draft/ })).toBeInTheDocument();

    act(() => within(sheet('All threads')).getByRole('button', { name: 'Close' }).click());
    act(() => review.event({ kind: 'reviewEnded' }));
    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(sheet()).not.toHaveClass('minimized');
    expect(buttons()).toEqual(['Threads (2)', 'Unread 1 ›']);
  });

  it('keep the focus on Unread as it opens their threads, and give it to Threads once there are none left', async () => {
    phone();
    liveScreen([7n, 8n].map((id) => threadMessage(id, [commentMessage(id, Author.AGENT, `Note ${id}.`, false, id)], PlacementState.UNCHANGED, id === 7n ? 'First' : 'Second')));
    const unread = screen.getByRole('button', { name: 'Unread 2' });
    act(() => unread.focus());
    act(() => unread.click());
    expect(within(screen.getByRole('dialog', { name: 'Thread' })).getByText('Note 7.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unread 1' })).toHaveFocus();
    act(() => unread.click());
    expect(within(screen.getByRole('dialog', { name: 'Thread' })).getByText('Note 8.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Unread/ })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Threads (2)' })).toHaveFocus();
  });

  it('keep the bottom bar on the keyboard with the sheet’s actions alone, the sheet staying on it', () => {
    phone();
    liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      threadMessage(9n, [commentMessage(3n, Author.AGENT, 'Unseen.', false, 9n)], PlacementState.UNCHANGED, 'v2'),
    ]);
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
    act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
    const bar = () => screen.queryByRole('navigation', { name: 'Threads' });
    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
    const room = () => document.querySelector<HTMLElement>('.review-body')!.style.paddingBottom;
    const reply = within(screen.getByRole('dialog', { name: 'Thread' })).getByRole('textbox', { name: 'Reply' });
    const height = window.innerHeight;
    onTestFinished(() => void Object.defineProperty(window, 'innerHeight', { value: height, configurable: true }));
    const windowTo = (h: number) =>
      act(() => {
        Object.defineProperty(window, 'innerHeight', { value: h, configurable: true });
        window.dispatchEvent(new Event('resize'));
      });
    // Whether the bar holds Threads, as it does but on the keyboard, and the sheet's actions, which it always does.
    const threads = () => expect(within(bar()!).queryByRole('button', { name: /^Threads/ }));
    const onBar = () => {
      expect(bar()).toBeVisible();
      expect(within(bar()!).getByRole('button', { name: 'Reply' })).toBeInTheDocument();
      expect(sheet()).toHaveClass('on-bar');
      expect(room()).toBe(`${368 + 60}px`);
    };
    onBar();
    threads().toBeInTheDocument();

    // Chrome on Android shrinks the window above its keyboard.
    act(() => reply.focus());
    threads().toBeInTheDocument();
    windowTo(height - 330);
    onBar();
    threads().not.toBeInTheDocument();
    expect(within(bar()!).getAllByRole('button').map((b) => b.textContent)).toEqual(['Resolve', 'Reply']);
    // Closed with the focus kept in the reply box, as Android's Back does.
    windowTo(height);
    onBar();
    threads().toBeInTheDocument();
    windowTo(height - 330);
    threads().not.toBeInTheDocument();
    act(() => reply.blur());
    windowTo(height);
    threads().toBeInTheDocument();

    // A window that shrinks with nothing being typed, as for a split screen, keeps it.
    windowTo(height - 330);
    threads().toBeInTheDocument();
    act(() => reply.focus());
    threads().toBeInTheDocument();
    act(() => reply.blur());
    windowTo(height);

    // A window that shrank while typing for something else, as a turn to landscape with the keyboard then
    // closed by Back, gives the bar back once the focus leaves, after the tap that took it.
    act(() => reply.focus());
    windowTo(height - 500);
    windowTo(height - 330);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => reply.blur());
    threads().not.toBeInTheDocument();
    act(() => vi.runAllTimers());
    vi.useRealTimers();
    threads().toBeInTheDocument();
    windowTo(height);

    // Safari leaves the window its size and shows less of it.
    const vv = Object.assign(new EventTarget(), { offsetTop: 0, height, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    onTestFinished(() => void delete (window as { visualViewport?: unknown }).visualViewport);
    act(() => {
      vv.height = height - 330;
      window.dispatchEvent(new Event('resize'));
    });
    threads().not.toBeInTheDocument();
    // Lifted over it.
    expect(bar()!.style.bottom).toBe('330px');
    act(() => {
      vv.height = height;
      window.dispatchEvent(new Event('resize'));
    });
    threads().toBeInTheDocument();
    expect(bar()!.style.bottom).toBe('');

    // A minimized sheet takes no actions to the keyboard.
    act(() => within(sheet()).getByRole('button', { name: 'Minimize' }).click());
    act(() => {
      vv.height = height - 330;
      window.dispatchEvent(new Event('resize'));
    });
    expect(bar()).not.toBeInTheDocument();
  });

  it('go to the thread’s passage once the keyboard Safari shows over the window closed, and not once another thread opened meanwhile', () => {
    phone();
    const { posted } = liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Done'),
    ]);
    const height = window.innerHeight;
    const vv = Object.assign(new EventTarget(), { offsetTop: 0, height, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    onTestFinished(() => void delete (window as { visualViewport?: unknown }).visualViewport);
    const showing = (h: number) =>
      act(() => {
        vv.height = h;
        window.dispatchEvent(new Event('resize'));
      });
    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
    const press = (name: string) => act(() => within(sheet()).getByRole('button', { name }).click());
    const reveals = () => posted.filter((m) => (m as { kind: string }).kind === 'reveal').length;
    fromFrame({ kind: 'highlight-click', id: 't7' });
    const opened = reveals();

    act(() => within(sheet()).getByRole('textbox', { name: 'Reply' }).focus());
    showing(height - 330);
    press('Go to passage');
    expect(within(sheet()).getByRole('textbox', { name: 'Reply' })).not.toHaveFocus();
    expect(reveals()).toBe(opened);
    showing(height);
    expect(reveals()).toBe(opened + 1);

    showing(height - 330);
    press('Go to passage');
    press('Next');
    // The other's own.
    expect(reveals()).toBe(opened + 2);
    showing(height);
    expect(reveals()).toBe(opened + 2);
  });

  it('scroll the selection commented on clear of the new comment’s sheet, once the room below the doc is the sheet’s', () => {
    phone();
    // The room when the page scrolls: without the sheet's, a selection at the doc's end can't scroll above it.
    const rooms: string[] = [];
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => void rooms.push(document.querySelector<HTMLElement>('.review-body')!.style.paddingBottom));
    liveScreen();
    selectSpec(500);
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    expect(screen.getByRole('dialog', { name: 'New comment' })).toBeInTheDocument();
    expect(scrollTo.mock.calls).toEqual([[{ top: 500 - 400 / 3, behavior: 'smooth' }]]);
    // With the bottom bar it sits on.
    expect(rooms).toEqual(['428px']);
    scrollEnds();
  });

  it('scroll the open thread’s sheet, not the page, to the owner’s reply landing below it', () => {
    media({ wide: false });
    const style = document.createElement('style');
    style.textContent = '.sheet { position: fixed; } .sheet-header { position: sticky; top: 0; }';
    document.head.append(style);
    // A window 768 tall, the sheet over it from 400, the card in it from 450 to 850, and the reply from 750.
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('.sheet')) return new DOMRect(0, 400, 400, 368);
      if (this.matches('.sheet-header')) return new DOMRect(0, 400, 400, 50);
      if (this.matches('article')) return new DOMRect(0, 450, 400, 400);
      if (this.matches('li.comment') && this.textContent!.includes('Well?')) return new DOMRect(0, 750, 400, 80);
      return new DOMRect();
    });
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    onTestFinished(() => {
      style.remove();
      rect.mockRestore();
      scrollTo.mockRestore();
    });
    liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    act(() => screen.getByRole('button', { name: 'Threads (1)' }).click());
    act(() => within(screen.getByRole('dialog', { name: 'All threads' })).getByRole('button', { name: /Spec/ }).click());
    const sheet = screen.getByRole('dialog', { name: 'Thread' });
    sheet.scrollTo = vi.fn() as typeof sheet.scrollTo;

    typeInBox(within(sheet).getByRole('textbox', { name: 'Reply' }), 'Well?');
    act(() => screen.getByRole('button', { name: 'Reply' }).click());
    expect(within(sheet).getByText('Well?')).toBeInTheDocument();
    expect(vi.mocked(sheet.scrollTo).mock.calls).toEqual([[{ top: 850 - 768, behavior: 'smooth' }]]);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  describe('resolved', () => {
    const resolvedOn = (id: bigint, quote: string, state = PlacementState.UNCHANGED, start = 2n): ThreadInit => {
      const t = threadMessage(id, [commentMessage(id * 10n, Author.OWNER, `About ${quote}`, true, id)], state, quote);
      if (state !== PlacementState.DETACHED) t.placement = { ...t.placement, start, end: start + 1n };
      return { ...t, resolvedBy: Author.AGENT };
    };
    // With a reply the owner hasn't seen.
    const answered = (t: ThreadInit): ThreadInit => ({ ...t, comments: [...t.comments, commentMessage(t.id * 10n + 1n, Author.AGENT, 'Done it.', false, t.id)] });
    const rect = (top: number) => [{ top, left: 0, width: 100, height: 16 }];
    const open = threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]);

    it('a detached one with an unseen reply and a point has a marker at the point’s line', () => {
      phone();
      const lost = answered(threadMessage(9n, [commentMessage(90n, Author.OWNER, 'About lost words', true, 9n)], PlacementState.DETACHED, 'lost words'));
      liveScreen([{ ...lost, placement: { ...lost.placement, lostAt: 6n } }]);
      fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't9', rects: rect(500) }] });
      expect(screen.getByRole('button', { name: 'Detached thread, 2 messages, new reply' }).style.top).toBe('500px');
    });

    it('make the list’s Resolved tab glow when one is resolved live', () => {
      phone();
      const { review } = liveScreen([open, resolvedOn(8n, 'Done')]);
      act(() => screen.getByRole('button', { name: 'Threads (1)' }).click());
      const list = screen.getByRole('dialog', { name: 'All threads' });
      expect(within(list).getByRole('tab', { name: 'Resolved (1)' }).querySelector('.count')).not.toHaveClass('glow');
      act(() => review.event({ kind: 'threadUpdated', thread: open.id, resolved: { by: 'agent', at: new Date() } }));
      expect(within(list).getByRole('tab', { name: 'Resolved (2)' }).querySelector('.count')).toHaveClass('glow');
    });

    it('have a marker with a check badge while they hold a reply the owner hasn’t seen, gone once read and closed', async () => {
      phone();
      liveScreen([answered(resolvedOn(8n, 'Done', PlacementState.UNCHANGED, 4n)), resolvedOn(9n, 'Seen', PlacementState.UNCHANGED, 6n)]);
      fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't8', rects: rect(100) }, { id: 't9', rects: rect(300) }] });
      const marker = screen.getByRole('button', { name: 'Resolved thread, 2 messages, new reply' });
      expect(marker.querySelector('.badge svg')).toHaveClass('check');
      expect(document.querySelectorAll('.markers .marker')).toHaveLength(1);

      act(() => marker.click());
      expect(screen.getByRole('button', { name: 'Resolved thread, 2 messages' })).toHaveClass('open');
      act(() => within(screen.getByRole('dialog', { name: 'Thread' })).getByRole('button', { name: 'Close' }).click());
      await waitFor(() => expect(document.querySelector('.markers .marker')).toBeNull());
    });
  });
});
