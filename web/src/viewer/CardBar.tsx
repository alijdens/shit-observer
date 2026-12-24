// The bar the open card of the desktop column starts with, which stays at the top of what shows of the card
// while its comments scroll under it, and First message, which comes up under it while the owner scrolls the
// card up.
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';

import { goToLabel, type LostPassage } from './lost';
import { ownerScrolls, uncovered } from './scroll';
import { FirstIcon, GoToIcon, ReplyIcon } from './StatusIcon';

// What the bar's buttons do. None moves the doc.
export interface CardBarActions {
  // Takes the doc to the thread's passage, or to where a lost one was; none while the thread is nowhere in the
  // version shown.
  onGoToPassage?: () => void;
  lost?: LostPassage;
  // Puts the caret in the reply box, scrolling the card to it.
  onReply: () => void;
  // Scrolls the card to its first comment.
  onFirstMessage: () => void;
}

// How far above what stays at the top of the card (or of a phone's sheet) the first comment starts, in px, for
// the thread to be near it still.
export const NEAR_FIRST = 160;

// How long First message stays once the owner stops scrolling up, in ms.
const STAYS_MS = 1000;

// Whether the card bar is in is taller than the part of the window nothing covers. The card comes from bar:
// a bar that mounts with its card runs this before the card's own ref is set.
function useTallerThanWindow(bar: RefObject<HTMLElement | null>): boolean {
  const [taller, setTaller] = useState(false);
  useLayoutEffect(() => {
    const node = bar.current?.parentElement;
    if (!node) return;
    const measure = () => {
      const view = uncovered();
      setTaller(node.offsetHeight > view.bottom - view.top);
    };
    measure();
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    for (const seen of [node, ...document.querySelectorAll('[data-covers]')]) observer?.observe(seen);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [bar]);
  return taller;
}

// Whether First message shows: from the owner scrolling the card up, away from its first comment, until a
// moment after they stop, or until they scroll down or get near the first comment. over: whether the mouse or
// the focus is on button, which keeps it past that moment.
function useFirstMessage(card: RefObject<HTMLElement | null>, bar: RefObject<HTMLElement | null>, button: RefObject<HTMLElement | null>) {
  const [shows, setShows] = useState(false);
  const on = useRef({ mouse: false, focus: false });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [watch] = useState(() => {
    const hide = () => {
      clearTimeout(timer.current);
      on.current = { mouse: false, focus: false };
      // Hidden, it would lose the focus to the page.
      if (button.current?.contains(document.activeElement)) card.current?.focus({ preventScroll: true });
      setShows(false);
    };
    const stay = () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        if (!on.current.mouse && !on.current.focus) hide();
      }, STAYS_MS);
    };
    const over = (what: 'mouse' | 'focus', is: boolean) => {
      on.current[what] = is;
      if (!is) stay();
    };
    return { hide, stay, over };
  });
  useEffect(() => {
    // How far the card is scrolled under its bar.
    const under = () => (bar.current && card.current ? bar.current.getBoundingClientRect().top - card.current.getBoundingClientRect().top : 0);
    let last = under();
    // What changes the card's size moves it under the bar too, which is no scroll.
    const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => (last = under()));
    if (card.current) resized?.observe(card.current);
    const scrolled = (e: Event) => {
      if (!card.current || !bar.current) return;
      const box = e.target;
      // Not a comment scrolling inside itself, nor the page.
      if (!(box instanceof HTMLElement) || !box.contains(card.current)) return;
      const by = under() - last;
      last += by;
      const first = card.current.querySelector('.comments > .comment');
      const near = !first || bar.current.getBoundingClientRect().bottom - first.getBoundingClientRect().top < NEAR_FIRST;
      if (near || by > 0.5) watch.hide();
      else if (by < -0.5 && ownerScrolls(box)) {
        setShows(true);
        watch.stay();
      }
    };
    document.addEventListener('scroll', scrolled, { capture: true, passive: true });
    return () => {
      document.removeEventListener('scroll', scrolled, { capture: true });
      resized?.disconnect();
      clearTimeout(timer.current);
    };
  }, [card, bar, watch]);
  return { shows, over: watch.over };
}

// A click on a button of the bar leaves the focus where it is, as in the reply being written.
const keepFocus = (e: MouseEvent) => e.preventDefault();

interface CardBarProps {
  // The card the bar is in.
  card: RefObject<HTMLElement | null>;
  // The thread's number, which the bar starts with.
  number: ReactNode;
  onGoToPassage?: () => void;
  lost?: LostPassage;
  // None on a thread that takes no reply.
  onReply?: () => void;
  onFirstMessage: () => void;
}

export function CardBar({ card, number, onGoToPassage, lost, onReply, onFirstMessage }: CardBarProps) {
  const bar = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  // Shorter, the reply box is in view with the card.
  const tall = useTallerThanWindow(bar);
  const { shows, over } = useFirstMessage(card, bar, first);
  return (
    <div className="card-bar" ref={bar}>
      <div className="card-bar-row">
        {number}
        <span className="card-bar-buttons">
          {onGoToPassage && (
            <button type="button" className="small" title={`${goToLabel(lost)} (g)`} aria-keyshortcuts="g" onMouseDown={keepFocus} onClick={onGoToPassage}>
              <GoToIcon lost={lost} />
              {goToLabel(lost)}
            </button>
          )}
          {onReply && tall && (
            <button type="button" className="small" title="Reply (r)" aria-keyshortcuts="r" onMouseDown={keepFocus} onClick={onReply}>
              <ReplyIcon />
              Reply
            </button>
          )}
        </span>
      </div>
      <button
        ref={first}
        type="button"
        className={`first-message${shows ? ' shows' : ''}`}
        onMouseDown={keepFocus}
        onClick={onFirstMessage}
        onMouseEnter={() => over('mouse', true)}
        onMouseLeave={() => over('mouse', false)}
        onFocus={() => over('focus', true)}
        onBlur={() => over('focus', false)}
      >
        <FirstIcon />
        First message
      </button>
    </div>
  );
}
