import { act, screen, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import { agentReply, answered, card, cardsInWindow, glowing, other, resolvedNow, spec } from './agentActivityTesting';
import { commentMessage, fromFrame, liveScreen, phone } from './screenTesting';

const flashes = (posted: unknown[]) => posted.filter((m) => (m as { kind: string }).kind === 'flash').map((m) => (m as { ranges: unknown }).ranges);
const revealedAt = (id: string, top: number) => fromFrame({ kind: 'positions', seq: 1, positions: [{ id, rects: [{ top, left: 0, width: 100, height: 16 }] }], revealed: id });
const scrollEnds = () => act(() => void window.dispatchEvent(new Event('scrollend')));

describe('what the agent did', () => {
  describe('glow the thread opened from a toast', () => {
    it('on a desktop, its new replies and passage once the page has scrolled to it, and not when opened from its card', async () => {
      const inWindow = cardsInWindow();
      const { review, posted } = liveScreen([spec, other]);
      inWindow('t7');

      // Opened from the toast, then another card before the frame revealed it, then from its own card.
      act(() => review.event(agentReply(1n, 8n)));
      act(() => answered().click());
      act(() => card('Spec').click());
      act(() => card('Other').click());
      revealedAt('t8', 2000);
      scrollEnds();
      expect(glowing(card('Other'))).toEqual([]);
      expect(flashes(posted)).toEqual([]);

      // Answer 1 was seen when its thread was opened; the two that come next weren't.
      await act(async () => card('Spec').click());
      expect(within(card('Other')).queryByText('New')).not.toBeInTheDocument();
      act(() => review.event(agentReply(81n, 8n)));
      act(() => review.event(agentReply(82n, 8n)));
      // The last comment, which the collapsed card shows.
      expect(within(card('Other')).getByText('Answer 82')).toBeInTheDocument();
      act(() => answered().click());
      expect(posted.at(-1)).toEqual({ kind: 'reveal', seq: 1, id: 't8' });
      // Seen once the browser's cache recorded it.
      await act(async () => {});
      revealedAt('t8', 2000);
      expect(glowing(card('Other'))).toEqual([]);
      expect(flashes(posted)).toEqual([]);
      scrollEnds();
      expect(glowing(card('Other'))).toEqual(['Answer 81', 'Answer 82']);
      expect(card('Other')).not.toHaveClass('glow');
      expect(flashes(posted)).toEqual([[{ start: 2, end: 6 }]]);
    });

    // On a phone, whose sheet covers the window from 400 down (phone), lays out its card from 450 and the
    // reply Answer 1 from replyTop, 60 tall, and records the sheet's own scroll.
    function sheetLaidOut(replyTop: number) {
      phone();
      const rect = vi.mocked(Element.prototype.getBoundingClientRect);
      const sheetRect = rect.getMockImplementation()!;
      rect.mockImplementation(function (this: Element) {
        if (this.matches('.sheet article')) return new DOMRect(0, 450, 400, replyTop + 160 - 450);
        if (this.matches('.sheet li.comment') && this.textContent!.includes('Answer 1')) return new DOMRect(0, replyTop, 400, 60);
        return sheetRect.call(this);
      });
      const scrollTo = vi.fn();
      Object.defineProperty(HTMLElement.prototype, 'scrollTo', { value: scrollTo, configurable: true });
      onTestFinished(() => void delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo);
      return scrollTo;
    }

    it('on a phone, the sheet’s new reply and the passage', () => {
      const scrollTo = sheetLaidOut(500);
      const { review, posted } = liveScreen([spec, other]);
      act(() => review.event(agentReply(1n, 8n)));
      act(() => answered().click());
      const sheet = screen.getByRole('dialog', { name: 'Thread' });
      expect(glowing(within(sheet).getByRole('article'))).toEqual([]);
      // Clear of the sheet already, and the reply in it: no scroll to wait for.
      revealedAt('t8', 100);
      expect(glowing(within(sheet).getByRole('article'))).toEqual(['Answer 1']);
      expect(within(sheet).getByRole('article')).not.toHaveClass('glow');
      expect(flashes(posted)).toEqual([[{ start: 2, end: 6 }]]);
      expect(scrollTo).not.toHaveBeenCalled();
    });

    it('on a phone, the sheet scrolled once, as it opens, to its new reply landing below it, which glows once the page is at the passage', () => {
      const scrollTo = sheetLaidOut(900);
      const { review } = liveScreen([spec, other]);
      act(() => review.event(agentReply(1n, 8n)));
      act(() => answered().click());
      const sheet = screen.getByRole('dialog', { name: 'Thread' });
      // The reply and the reply box under it, 160 tall, fit in the sheet's 368: their bottom at its bottom.
      expect(scrollTo.mock.calls).toEqual([[{ top: 900 + 160 - 768, behavior: 'smooth' }]]);
      expect(scrollTo.mock.contexts[0]).toBe(sheet);
      expect(glowing(within(sheet).getByRole('article'))).toEqual([]);
      revealedAt('t8', 100);
      expect(glowing(within(sheet).getByRole('article'))).toEqual(['Answer 1']);
      expect(scrollTo).toHaveBeenCalledTimes(1);
    });

    // On a desktop, lays out the card of t8 from 300, 1000 tall, more than the window's 768, and its comment
    // holding text from 780, and plays the page's scroll.
    function laidOutTall(text: string) {
      const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
      const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        if (this.matches('article[data-thread="t8"]')) return new DOMRect(0, 300, 300, 1000);
        if (this.matches('.threads-track')) return new DOMRect(0, 0, 300, 2000);
        if (this.matches('li.comment') && this.textContent!.includes(text)) return new DOMRect(0, 780, 300, 60);
        return new DOMRect();
      });
      onTestFinished(() => {
        scrollTo.mockRestore();
        rect.mockRestore();
      });
      return scrollTo;
    }

    it('on a desktop, the card scrolled to its new replies as it opens, which glow once the page is at its passage', () => {
      const inWindow = cardsInWindow();
      const { review } = liveScreen([spec, other]);
      inWindow('t7');
      act(() => review.event(agentReply(81n, 8n)));
      const scrollTo = laidOutTall('Answer 81');
      act(() => answered().click());
      revealedAt('t8', 2000);
      // From its start 12 below the window's top to its end 12 above the bottom, short of the reply at the top.
      expect(card('Other').closest('.column-box')!.scrollTop).toBe(12 + 1000 - (768 - 12));
      expect(scrollTo).toHaveBeenCalledTimes(1);
      expect(glowing(card('Other'))).toEqual([]);
      scrollEnds();
      expect(glowing(card('Other'))).toEqual(['Answer 81']);
    });

    it('its card and passage when the agent only resolved it, not an older reply not read yet, which stays where it is', () => {
      const inWindow = cardsInWindow();
      const unread = { ...other, comments: [...other.comments, commentMessage(81n, Author.AGENT, 'Unread', false, 8n)] };
      const { review, posted } = liveScreen([spec, unread]);
      inWindow('t7');
      act(() => review.event(resolvedNow(unread)));
      act(() => screen.getByRole('button', { name: 'The agent resolved a thread' }).click());
      const scrollTo = laidOutTall('Unread');
      revealedAt('t8', 300);
      expect(card('Other')).toHaveClass('glow');
      expect(glowing(card('Other'))).toEqual([]);
      expect(flashes(posted)).toEqual([[{ start: 2, end: 6 }]]);
      expect(scrollTo).not.toHaveBeenCalled();
    });

    it('only its new reply when it’s detached', () => {
      const inWindow = cardsInWindow();
      const { review, posted } = liveScreen([spec, { ...other, placement: { ...other.placement, state: PlacementState.DETACHED, start: 0n, end: 0n } }]);
      inWindow('t7');
      act(() => review.event(agentReply(1n, 8n)));
      act(() => answered().click());
      expect(glowing(card('Other'))).toEqual(['Answer 1']);
      expect(card('Other')).not.toHaveClass('glow');
      expect(posted.filter((m) => (m as { kind: string }).kind === 'reveal')).toEqual([]);
      expect(flashes(posted)).toEqual([]);
    });

    it('the point where its passage was, once the page has scrolled to it, when it’s detached at one', () => {
      const inWindow = cardsInWindow();
      const { review, posted } = liveScreen([spec, { ...other, placement: { ...other.placement, state: PlacementState.DETACHED, start: 0n, end: 0n, lostAt: 3n } }]);
      inWindow('t7');
      act(() => review.event(agentReply(1n, 8n)));
      act(() => answered().click());
      expect(posted.at(-1)).toEqual({ kind: 'reveal', seq: 1, id: 't8' });
      revealedAt('t8', 2000);
      expect(flashes(posted)).toEqual([]);
      scrollEnds();
      expect(posted.filter((m) => (m as { kind: string }).kind === 'flash')).toEqual([{ kind: 'flash', seq: 1, ranges: [], points: [3], words: [], removed: [], struck: [] }]);
      expect(glowing(card('Other'))).toEqual(['Answer 1']);
    });
  });
});
