// The open card, a thread's or a new comment's, held where it is on screen while the doc moves under it.
// Its column box is fixed in the window, and the card
// scrolls in it: held at an offset in the column instead, a card whose passage is near the doc's start would have
// its top above the page, out of reach.
import { createRef, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';

import type { Rect } from '../frame/messages';
import { commentItem } from './commentItem';
import { ENDS_ROOM, heldScrolled, keptMessage, layHeld, opensAt, type HeldPlace, type Side } from './heldPlace';
import { keepReachable } from './keptLength';
import { bringIntoView, ownerScrolls, pageScrollTo, passageScroll, scrolledByPage, scrollingPage, uncovered } from './scroll';

// The room in the box beside the card, in px, for what the card draws outside itself, which a box that scrolls
// clips: its step towards the doc, its count of new replies and its shadow.
const ROOM = { right: 20, left: 18 };

// How long after the box last scrolled that counts as over, in ms, where the browser doesn't tell of the end.
const SETTLES_MS = 200;

// One opening of a card, which is placed once. A new object per opening.
export interface Opening {
  // Where the card is, none until it is first laid out.
  place: RefObject<Placed | undefined>;
  // The doc scrolls to the card's passage as it opens.
  goes?: boolean;
  // The comment the card is scrolled to as it opens, when it doesn't show whole.
  comment?: string;
  // The link that opened the card from its preview, and the height it stays at.
  link?: { el: Element; top: number };
}

export const newOpening = (how: Omit<Opening, 'place'> = {}): Opening => ({ place: createRef<Placed | undefined>() as RefObject<Placed | undefined>, ...how });

interface Placed extends HeldPlace {
  // Until the frame revealed the passage: where it was taken to be, and the scroll of the page the card is placed
  // for, from where to where.
  going?: { passage: Rect[]; from: number; to: number };
  // Where the strip over the column's cards goes for the card, none without one: over it, which keeps the card below,
  // or under it, as one that came with the card open does until the owner scrolls back up.
  strip?: 'over' | 'under';
}

const stripOf = (track: HTMLElement) => track.querySelector('.column-strip');

// The part of the window the card is held in: the uncovered one, below what goes over the column's cards
// (ThreadsView.tsx, ColumnStrip) where that is in it, unless it would take most of it. by: how far the page is still
// to scroll.
function heldRoom(track: HTMLElement, by = 0): { top: number; bottom: number; strip?: boolean } {
  const view = uncovered();
  const strip = stripOf(track)?.getBoundingClientRect();
  const top = strip ? strip.bottom - by : view.top;
  return top > view.top && top < (view.top + view.bottom) / 2 ? { top, bottom: view.bottom, strip: true } : view;
}

// Where a card that opens goes. passage: relative to the track's top.
function placed(card: Element, track: HTMLElement, passage: Rect[], { goes, comment, link }: Opening): Placed {
  const { top, height } = card.getBoundingClientRect();
  const from = window.scrollY;
  const to = goes ? pageScrollTo(passageScroll(track, passage)) : from;
  const view = heldRoom(track, to - from);
  const level = track.getBoundingClientRect().top + (passage[0]?.top ?? 0) - (to - from);
  const linked = link && link.top - (link.el.getBoundingClientRect().top - top);
  const pinned = linked !== undefined && linked + height <= view.bottom ? linked : opensAt(linked ?? level, height, view);
  const item = height > view.bottom - view.top ? commentItem(card, comment) : undefined;
  // One at its first comment shows from its start.
  const at = item?.matches(':first-child') ? undefined : item;
  // Its top under the card's bar, but no further than the card's end.
  const toComment = at && Math.max(view.top + cardBarRoom(card) - (at.getBoundingClientRect().top - top), view.bottom - ENDS_ROOM - height);
  return { card: Math.min(pinned, toComment ?? pinned), pinned, ...(goes && { going: { passage, from, to } }), ...(stripOf(track) && { strip: 'over' }) };
}

const samePlace = (a: Rect[], b: Rect[]) =>
  a.length === b.length && a.every((r, i) => Math.abs(r.top - b[i].top) < 1 && Math.abs(r.height - b[i].height) < 1);

// The frame revealed the passage the page goes to as card opens, at passage: places the card again when it wasn't
// where the card was placed for. Returns where the page scrolls to, none when it isn't for the opening or the owner
// scrolled meanwhile, which leaves the card where it is.
export function passageRevealed({ place }: Opening, card: Element, passage: Rect[]): number | undefined {
  if (place.current?.going && !samePlace(place.current.going.passage, passage)) {
    place.current = undefined;
    fitHeldBox(card);
  }
  // Placed above, which the compiler can't tell.
  const now = place.current as Placed | undefined;
  const going = now?.going;
  delete now?.going;
  return going && window.scrollY === going.from ? going.to : undefined;
}

// The box the open card, or something in it, is held in; none in a phone's sheet, nor until the card's passage has a
// position, as while the page opens.
export function heldBox(el: Element): HTMLElement | undefined {
  return el.closest<HTMLElement>('.column-box.held') ?? undefined;
}

// The room card's bar (CardBar.tsx) takes at the top of what shows of the card, which what is
// scrolled to in the card has to clear; none without a bar.
export function cardBarRoom(card: Element): number {
  return card.querySelector('.card-bar')?.getBoundingClientRect().height ?? 0;
}

// Scrolls box, which holds a card, to the card's start: to the window's top, not down to where the card opened,
// which could show little of one that grew since.
export function heldToStart(box: HTMLElement): void {
  const start = box.firstElementChild!.getBoundingClientRect().top;
  bringIntoView(start - ENDS_ROOM, start + 1, box);
}

// The card's parts, each comment one, but for what is drawn over them.
const partsOf = (card: Element): Element[] =>
  [...card.children].flatMap((el) => (el.matches('.comments') ? [...el.children] : el.matches('.new-count, .card-bar, .new-below') ? [] : [el]));

// Takes node, a column box, to where it was just moved at once, without sliding there.
export function jump(node: HTMLElement): void {
  node.style.transition = 'none';
  void node.offsetHeight;
  node.style.removeProperty('transition');
}

// Lays node, the column box of the open card, out over the column track, as high as the uncovered part of the
// window. passage: as placed takes it. Returns how to lay it out again, how to keep a part of the card where it is
// the next time that happens, and how to let go of it.
function holdBox(node: HTMLElement, card: Element, track: HTMLElement, opening: Opening, passage: RefObject<Rect[]>): Held & { release: () => void } {
  const { place } = opening;
  // The parts of the card that show, under the card's bar when it has one, and how far down the card each is. What
  // the agent does may add to the card above them, such as the note of an edited passage, or take from it. The
  // browser's own scroll anchoring, which not all have, is off (styles.css).
  let shown: { part: Element; at: number }[] = [];
  const down = (part: Element) => part.getBoundingClientRect().top - card.getBoundingClientRect().top;
  const keepShown = () => {
    const top = card.querySelector('.card-bar')?.getBoundingClientRect().bottom ?? node.getBoundingClientRect().top;
    shown = partsOf(card).flatMap((part) => {
      const r = part.getBoundingClientRect();
      return r.height > 0 && r.bottom > top ? [{ part, at: down(part) }] : [];
    });
  };
  // The part to keep, whatever else shows, by its bottom: a comment's top moves from its text as the divider before
  // it goes (styles.css, .other-replies).
  let kept: { part: Element; at: number } | undefined;
  const foot = (part: Element) => part.getBoundingClientRect().bottom - card.getBoundingClientRect().top;
  const keep = (part: Element) => {
    kept = { part, at: foot(part) };
  };
  const addedAbove = () => {
    if (kept?.part.isConnected) return foot(kept.part) - kept.at;
    const left = shown.find((s) => s.part.isConnected);
    if (!left) return 0;
    const by = down(left.part) - left.at;
    // What takes the place of a part that went shows there, as the comments a divider folds do.
    return left === shown[0] ? by : Math.min(0, by);
  };
  // Keeps the box able to scroll as far as it is scrolled (styles.css). A card that gets shorter, if only until the
  // reply's field is drawn again, would have the browser scroll it back before it is laid out.
  const keepScrolled = () => node.style.setProperty('--held-scrolled', `${node.scrollTop}px`);
  let scrolling = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Only for its records, which fit takes: it runs after every render, before they would be delivered.
  const reordered = new MutationObserver(() => {});
  reordered.observe(track, { childList: true });
  const fit = () => {
    // A box moved among the column's, as when a version reorders the threads, loses its scroll.
    if (reordered.takeRecords().some((r) => [...r.addedNodes].includes(node))) delete place.current?.laid;
    const column = track.getBoundingClientRect();
    if (column.width === 0) {
      // Hidden, as under the versions, a box may lose its scroll.
      delete place.current?.laid;
      return;
    }
    if (place.current) place.current.strip = stripOf(track) ? (place.current.strip ?? 'under') : undefined;
    // As the page scrolls to the card's passage, what is over the column passes behind the card, placed for the end.
    const { strip, ...view } = place.current?.going || place.current?.strip === 'under' || scrollingPage() ? { strip: false, ...uncovered() } : heldRoom(track);
    node.style.left = `${column.left - ROOM.left}px`;
    node.style.width = `${ROOM.left + column.width + ROOM.right}px`;
    node.style.setProperty('--held-card-width', `${column.width}px`);
    if (!place.current) {
      shown = [];
      place.current = placed(card, track, passage.current, opening);
      if (place.current.going) keepReachable(place.current.going.to);
    }
    const held = place.current;
    const before = node.scrollTop;
    // The strip takes a card it would come under down with it, but not one scrolled past its start.
    const at = held.laid && held.laid.top + held.laid.above - before;
    if (strip && at !== undefined && at >= held.laid!.top && at < view.top + ENDS_ROOM) {
      held.card = view.top + ENDS_ROOM;
      held.pinned = Math.max(held.pinned, held.card);
      delete held.laid;
    }
    const seen = { view, height: card.getBoundingClientRect().height, bar: cardBarRoom(card), added: addedAbove(), scroll: before };
    const { above, below, scroll, whole, moved } = layHeld(held, seen, !scrolling);
    node.style.top = `${view.top}px`;
    node.style.height = `${view.bottom - view.top}px`;
    node.style.padding = `${above}px 0 0 ${ROOM.left}px`;
    node.style.setProperty('--held-room-above', `${above}px`);
    node.style.setProperty('--held-room-below', `${below}px`);
    // Past its ends, a card with more to show moves nothing in the doc; one that shows whole leaves the wheel to it.
    node.style.overscrollBehavior = whole ? 'auto' : 'contain';
    if (scroll !== undefined && node.scrollTop !== scroll) node.scrollTop = scroll;
    // This scroll isn't the owner's.
    if (moved && node.scrollTop !== before) scrolledByPage(node);
    heldScrolled(held, node.scrollTop);
    keepScrolled();
    kept = undefined;
    keepShown();
  };
  const settle = () => {
    clearTimeout(timer);
    scrolling = false;
    fit();
  };
  const scrolled = () => {
    // Not what laying it out scrolled.
    if (!place.current?.laid || node.scrollTop === place.current.laid.scroll || track.getBoundingClientRect().width === 0) return;
    scrolling = true;
    clearTimeout(timer);
    // Only there: a pause in a touch scroll, the finger still down, isn't its end.
    if (!('onscrollend' in window)) timer = setTimeout(settle, SETTLES_MS);
    heldScrolled(place.current, node.scrollTop);
    keepScrolled();
    keepShown();
  };
  // The page's scroll moves the strip in the window, or takes it out.
  let pageAt = window.scrollY;
  const pageScrolled = () => {
    const up = window.scrollY < pageAt;
    pageAt = window.scrollY;
    if (up && ownerScrolls(window) && place.current?.strip) place.current.strip = 'over';
    if (!node.isConnected || place.current?.strip !== 'over' || scrolling || scrollingPage()) return;
    if (place.current?.laid && heldRoom(track).top !== place.current.laid.top) fit();
  };
  // Once what else hears of the end does.
  let settled = 0;
  const pageSettled = () => {
    settled = requestAnimationFrame(pageScrolled);
  };
  if (place.current) delete place.current.laid;
  fit();
  window.addEventListener('scroll', pageScrolled, { passive: true });
  window.addEventListener('scrollend', pageSettled);
  node.addEventListener('scroll', scrolled, { passive: true });
  node.addEventListener('scrollend', settle);
  window.addEventListener('resize', fit);
  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(fit);
  for (const seen of [card, track, ...document.querySelectorAll('[data-covers]')]) observer?.observe(seen);
  const release = () => {
    clearTimeout(timer);
    node.removeEventListener('scroll', scrolled);
    node.removeEventListener('scrollend', settle);
    window.removeEventListener('resize', fit);
    window.removeEventListener('scroll', pageScrolled);
    window.removeEventListener('scrollend', pageSettled);
    cancelAnimationFrame(settled);
    observer?.disconnect();
    reordered.disconnect();
    // Not its top, which the column has set by now.
    for (const p of ['left', 'width', 'height', 'padding', 'overscroll-behavior', '--held-card-width', '--held-room-above', '--held-room-below', '--held-scrolled']) node.style.removeProperty(p);
    // Rather than sliding from where it was in the window.
    jump(node);
  };
  return { fit, keep, release };
}

interface Held {
  fit: () => void;
  keep: (part: Element) => void;
}

const boxes = new WeakMap<Element, Held>();

// Lays out the box el is held in, if it is, for what a render changed. An effect inside the card that scrolls the
// box calls it first: the box's own effect runs after the card's, and setting its scroll would stop that one.
export function fitHeldBox(el: Element): void {
  const box = heldBox(el);
  if (box) boxes.get(box)?.fit();
}

// Shows the messages card hides behind its divider, by show, with those on side staying where they are on screen, or
// the others when none of side is in view.
export function showHidden(card: Element, side: Side, show: () => void): void {
  const box = heldBox(card);
  const { top, bottom } = uncovered();
  const view = { top: Math.max(top, card.querySelector('.card-bar')?.getBoundingClientRect().bottom ?? top), bottom };
  const messages = [...card.querySelectorAll(':scope > .comments > li.comment')];
  const kept = keptMessage(side, messages.map((li) => li.getBoundingClientRect()), view);
  if (box && kept !== undefined) boxes.get(box)?.keep(messages[kept]);
  // Before anything else lays the box out.
  flushSync(show);
}

// Holds el, the column box of a card, while it is open. passage: where the card belongs in the column, as placed
// takes it.
export function useHeldBox(el: RefObject<HTMLElement | null>, opening: Opening | undefined, passage: Rect[]): void {
  const at = useRef(passage);
  // After every render, as a ResizeObserver tells of what it changed only once the page may have started
  // scrolling the box, which setting its scroll would stop.
  useLayoutEffect(() => {
    at.current = passage;
    if (el.current) fitHeldBox(el.current);
  });
  useLayoutEffect(() => {
    const node = el.current;
    if (!opening || !node?.firstElementChild || !node.parentElement) return;
    const { release, ...held } = holdBox(node, node.firstElementChild, node.parentElement, opening, at);
    boxes.set(node, held);
    return () => {
      boxes.delete(node);
      release();
    };
  }, [el, opening]);
}

// The keys of the cards under root that show nothing of themselves in the window but behind the open card, joined by
// spaces, which an IntersectionObserver counts as in the window.
export function useCardsUnderHeld(root: RefObject<HTMLElement | null>, opening: Opening | undefined): string {
  const [under, setUnder] = useState('');
  // After every render, which may have moved a card. It sets nothing that hasn't changed, and in a layout effect, for the
  // page to settle before another thread can arrive (ThreadsView.tsx, Column).
  useLayoutEffect(() => {
    if (!opening) return;
    const card = root.current?.querySelector('.column-box.held > *');
    const tell = (now: string) => {
      if (now !== under) setUnder(now);
    };
    const measure = () => {
      if (!card) return tell('');
      const view = uncovered();
      const over = card.getBoundingClientRect();
      // By height alone: the open card sits closer to the doc than the others.
      const covered = [...root.current!.querySelectorAll<HTMLElement>('.column-box:not(.held) article[data-thread]')].filter((a) => {
        const r = a.getBoundingClientRect();
        return Math.max(r.top, view.top) >= over.top && Math.min(r.bottom, view.bottom) <= over.bottom;
      });
      tell(covered.map((a) => a.dataset.thread!).join(' '));
    };
    measure();
    // Captured, for the box's scroll as well as the page's.
    window.addEventListener('scroll', measure, { capture: true, passive: true });
    window.addEventListener('resize', measure);
    // Made after the box's own, so it runs once the box is laid out for the card's new size.
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    if (card) observer?.observe(card);
    return () => {
      window.removeEventListener('scroll', measure, { capture: true });
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  });
  return opening ? under : '';
}
