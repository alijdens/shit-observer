// Scrolling the page to a passage of the doc, or a page or sheet just enough to show what was added to
// it, the same way from wherever it's asked: only when it isn't already where the owner can see it, and
// smoothly unless the browser asks for reduced motion.
import type { Rect } from '../frame/messages';

// Marks a bar that covers the window's top or bottom edge while it's fixed (or sticky, at the top), so
// a passage scrolled to clears it: data-covers="top" or "bottom".
const COVERS = 'data-covers';

// How much of the window's bottom the browser must stop showing for it to be an on-screen keyboard: more
// than its toolbars, which open such a gap for a moment as they hide or show while the doc scrolls.
export const KEYBOARD_MIN = 150;

// The part of the window, from its top, that the browser shows: all of it, unless an on-screen keyboard
// covers its bottom. Safari shrinks only the visual viewport for the keyboard, so what's fixed at the
// window's bottom ends up under it; Chrome on Android shrinks the window itself, as index.html's
// interactive-widget=resizes-content asks, so all of it shows there. A pinch zoom shrinks the visual
// viewport too, without covering anything, so the whole window counts as shown then.
export function shown(): { top: number; bottom: number } {
  const vv = window.visualViewport;
  if (!vv || Math.abs(vv.scale - 1) > 0.01) return { top: 0, bottom: window.innerHeight };
  return { top: Math.max(0, vv.offsetTop), bottom: Math.min(window.innerHeight, vv.offsetTop + vv.height) };
}

// How far below where it will rest a cover is while it slides there, up being negative: a thread's sheet changing
// its height (Threads.tsx, settle).
function slides(el: Element, style: CSSStyleDeclaration): number {
  if (!el.classList.contains('settling') || !style.transform.startsWith('matrix')) return 0;
  return new DOMMatrixReadOnly(style.transform).m42;
}

// The part of the window, from its top, that the bars marked with COVERS leave visible of what the
// browser shows. Measured, since they change with the screen's width and with what's open.
export function uncovered(): { top: number; bottom: number } {
  let { top, bottom } = shown();
  for (const el of document.querySelectorAll<HTMLElement>(`[${COVERS}]`)) {
    const r = el.getBoundingClientRect();
    if (r.height === 0) continue;
    const style = getComputedStyle(el);
    const atTop = el.getAttribute(COVERS) === 'top';
    if (style.position === 'fixed') {
      if (atTop) top = Math.max(top, r.bottom);
      else bottom = Math.min(bottom, r.top - slides(el, style));
    } else if (style.position === 'sticky' && atTop) {
      // Where it sticks once the page scrolls under it, wherever it is now.
      top = Math.max(top, (parseFloat(style.top) || 0) + r.height);
    }
  }
  return { top, bottom };
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// The longest a smooth scroll is waited for: browsers without scrollend never report its end, and a
// scroll that can't move the page fires none.
const SCROLL_MAX_MS = 1000;

// How far the page has to scroll for the passage, whose rects are relative to area's top, to be in the
// window's uncovered part: a third of the way down it, or at its top when the passage is taller than it. 0
// when all of the passage already is, or a taller one is already at the top.
export function passageScroll(area: HTMLElement, rects: Rect[]): number {
  if (rects.length === 0) return 0;
  const origin = area.getBoundingClientRect().top;
  const top = origin + Math.min(...rects.map((r) => r.top));
  const bottom = origin + Math.max(...rects.map((r) => r.top + r.height));
  const view = uncovered();
  if (top >= view.top && bottom <= view.bottom) return 0;
  const room = view.bottom - view.top;
  const by = top - (view.top + Math.max(0, Math.min(room / 3, room - (bottom - top))));
  // The browser rounds where it scrolls to, and a scroll that moves nothing never ends.
  return Math.abs(by) < 1 ? 0 : by;
}

// Where a scroll of the page by by takes it, no further than its ends.
export function pageScrollTo(by: number): number {
  const page = document.documentElement;
  return Math.max(0, Math.min(page.scrollHeight - page.clientHeight, window.scrollY + by));
}

// Scrolls the page to top, unless it's there. then runs as for scrollToPassage.
export function scrollPageTo(top: number, then?: () => void): void {
  const by = top - window.scrollY;
  if (Math.abs(by) < 1) return then?.();
  scrollBy(undefined, by, then);
}

// Scrolls the page to the passage, as far as passageScroll says. then runs once the passage is where it's
// scrolled to: at once, or when the smooth scroll ends.
export function scrollToPassage(area: HTMLElement, rects: Rect[], then?: () => void): void {
  const by = passageScroll(area, rects);
  if (by === 0) return then?.();
  scrollBy(undefined, by, then);
}

// Scrolls the page so what a link's fragment names, whose rect is relative to area's top, starts at the
// top of the window's uncovered part, as a browser scrolls to an anchor, though it already shows. The
// page's address and history stay as they are.
export function scrollToAnchor(area: HTMLElement, rect: Rect): void {
  scrollBy(undefined, area.getBoundingClientRect().top + rect.top - uncovered().top);
}

// The part of the window that box, or the page without one, shows its content in: below what sticks at
// the box's top, such as a sheet's header.
export function viewOf(box?: HTMLElement): { top: number; bottom: number } {
  if (!box) return uncovered();
  const r = box.getBoundingClientRect();
  let top = r.top;
  for (const el of box.children) {
    const style = getComputedStyle(el);
    if (style.position === 'sticky') top = Math.max(top, r.top + (parseFloat(style.top) || 0) + el.getBoundingClientRect().height);
  }
  return { top, bottom: r.bottom };
}

// Whether some of el is in what box, or the page without one, shows.
export function partlyInView(el: Element, box?: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  const view = viewOf(box);
  return r.height > 0 && r.bottom > view.top && r.top < view.bottom;
}

// Scrolls box, or the page without one, the least that shows from top to bottom (from the window's top)
// in what it shows, unless all of it already shows: to its top when it's taller than that. then runs as
// for scrollToPassage. atOnce: never smoothly.
export function bringIntoView(top: number, bottom: number, box?: HTMLElement, then?: () => void, atOnce = false): void {
  const view = viewOf(box);
  if (top >= view.top && bottom <= view.bottom) return then?.();
  const by = top < view.top || bottom - top > view.bottom - view.top ? top - view.top : bottom - view.bottom;
  // As for passageScroll.
  if (Math.abs(by) < 1) return then?.();
  scrollBy(box, by, then, atOnce);
}

// The smooth scrolls of the page to something the owner asked for that haven't ended, while which the
// doc keeps no place.
let pageScrolls = 0;

export function scrollingPage(): boolean {
  return pageScrolls > 0;
}

// Stops a smooth scroll of the page where it got to, before the page shows something else. Chrome doesn't end
// one when the page gets too short for it: it runs on unseen, and its end takes with it a smooth scroll
// started meanwhile, which leaves the page where that one began.
export function stopScrollingPage(): void {
  window.scrollTo({ top: window.scrollY, behavior: 'instant' });
}

// What the page is scrolling by itself, the window or a box, each with what ends that and where it scrolls to,
// when that is known.
const byPage = new Map<EventTarget, { done: () => void; to?: number }>();

const scrolledTo = (scroller: HTMLElement | Window) => (scroller instanceof Window ? scroller.scrollY : scroller.scrollTop);

// Tells that the page scrolls scroller by itself, until that scroll ends: a scroll the owner didn't make. to:
// where to.
export function scrolledByPage(scroller: HTMLElement | Window = window, to?: number): void {
  byPage.get(scroller)?.done();
  const done = () => {
    clearTimeout(timer);
    window.removeEventListener('scrollend', ended, { capture: true });
    byPage.delete(scroller);
  };
  const ended = (e: Event) => {
    if (e.target === scroller || (scroller === window && e.target === document)) done();
  };
  // As for a smooth scroll below: one that moves nothing never ends.
  const timer = setTimeout(done, SCROLL_MAX_MS);
  // First of all that hear of it, so what they measure then counts on no scroll that was cut short.
  window.addEventListener('scrollend', ended, { capture: true });
  byPage.set(scroller, { done, to });
}

// Whether a scroll of scroller now is the owner's, rather than one the page makes.
export function ownerScrolls(scroller: HTMLElement | Window): boolean {
  return !byPage.has(scroller);
}

// How far the scroll the page is making of box, or of itself without one, has left to go; 0 with none.
export function scrollLeft(box?: HTMLElement): number {
  const scroller = box ?? window;
  const to = byPage.get(scroller)?.to;
  return to === undefined ? 0 : to - scrolledTo(scroller);
}

function scrollBy(box: HTMLElement | undefined, by: number, then?: () => void, atOnce = false): void {
  const smooth = !atOnce && !reducedMotion();
  const behavior = smooth ? 'smooth' : 'instant';
  const top = box ? Math.max(0, box.scrollTop + by) : pageScrollTo(by);
  scrolledByPage(box, top);
  (box ?? window).scrollTo({ top, behavior });
  if (!smooth) return then?.();
  if (!then && box) return;
  if (!box) pageScrolls++;
  const scroller = box ?? window;
  const done = () => {
    clearTimeout(timer);
    scroller.removeEventListener('scrollend', done);
    if (!box) pageScrolls--;
    then?.();
  };
  const timer = setTimeout(done, SCROLL_MAX_MS);
  scroller.addEventListener('scrollend', done);
}
