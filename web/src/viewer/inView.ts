// What the owner has in view of the open thread, which says whether a reply that comes shows or waits further down.
import { useEffect, useEffectEvent, useLayoutEffect, useRef, type RefObject } from 'react';

import { commentItem } from './commentItem';
import { heldBox } from './heldCard';
import { isNews, useReader, type Reader } from './reader';
import { partlyInView, scrollLeft, viewOf } from './scroll';
import type { ShownComment } from './threadsModel';

export interface InView {
  // Whether the end of the thread is: the bottom of its last comment, which may be scrolled past. A scroll the
  // page is making to it counts as done, so replies in quick succession all show.
  end: boolean;
  // Whether the page is making a scroll of it.
  scrolling: boolean;
  // The key of the last comment that is news to the reader whose first line is, or was scrolled past.
  shown?: string;
}

// Where a comment's first line ends, from the window's top.
function firstLineEnd(item: Element): number {
  const text = item.querySelector('.comment-text') ?? item;
  const { top, bottom } = text.getBoundingClientRect();
  return Math.min(bottom, top + (parseFloat(getComputedStyle(text).lineHeight) || 0));
}

// None when nothing of the card is.
function inView(card: HTMLElement, comments: ShownComment[], reader: Reader, box?: HTMLElement): InView | undefined {
  if (!partlyInView(card, box)) return undefined;
  // Layout works in fractions of a pixel, and scrolls stop at whole ones.
  const bottom = viewOf(box).bottom + 1;
  const left = scrollLeft(box);
  const end = card.querySelector('.comments')!.getBoundingClientRect().bottom - left <= bottom;
  const shown = comments.findLast((c) => {
    const item = isNews(c, reader) && commentItem(card, c.key);
    return item && firstLineEnd(item) <= bottom;
  });
  return { end, scrolling: left !== 0, shown: shown?.key };
}

interface InViewProps {
  comments: ShownComment[];
  active: boolean;
  // The box the card scrolls in, as ThreadCard's.
  scroller?: RefObject<HTMLElement | null>;
  onInView?: (now: InView | undefined) => void;
}

// Tells what is in view of the open thread's card whenever that may have changed, and that nothing is once the
// card goes.
export function useInView(card: RefObject<HTMLElement | null>, { comments, active, scroller, onInView }: InViewProps): void {
  const reader = useReader();
  const tell = useEffectEvent(() => {
    if (active && card.current) onInView?.(inView(card.current, comments, reader, scroller?.current ?? heldBox(card.current)));
  });
  const gone = useEffectEvent(() => onInView?.(undefined));
  // Before a comment added is painted. Only then: the open card's box is laid out after the card's effects,
  // but for a comment added (useNewCommentsInView).
  const drawn = useRef(comments);
  useLayoutEffect(() => {
    const added = comments.length > drawn.current.length;
    drawn.current = comments;
    if (added) tell();
  }, [comments]);
  // After every render, which may have moved the card.
  useEffect(() => tell());
  useEffect(() => {
    const node = card.current;
    if (!active || !node) return;
    const measure = () => tell();
    const onPage = (e: Event) => {
      // Not a comment scrolling inside itself.
      if (!(e.target instanceof Element && node.contains(e.target))) tell();
    };
    // scrollend too, as a scroll of the page's may stop short, and transitionend, as a card slides in the column.
    const events = ['scroll', 'scrollend', 'transitionend'];
    for (const e of events) document.addEventListener(e, onPage, { capture: true, passive: true });
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(node);
    if (scroller?.current) observer?.observe(scroller.current);
    return () => {
      for (const e of events) document.removeEventListener(e, onPage, { capture: true });
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
      observer?.disconnect();
      gone();
    };
  }, [card, active, scroller]);
}
