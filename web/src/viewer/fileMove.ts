// Moving between a review's files: a file opened from a link slides in
// over the one it was opened from, like a page pushed on a stack, Back slides it out and Forward in again; with
// reduced motion, a short fade (styles.css, "Moving between files"). A move is a view transition started before
// the page changes, so the file left is drawn under the one coming: a link's by the page, Back's and Forward's by
// holding the router's popstate back until the transition takes the page as it was. Each file keeps where it was
// scrolled for Back and Forward to return to, as its doc draws again after the move.
import { useLayoutEffect } from 'react';
import { flushSync } from 'react-dom';
import { useLocation } from 'react-router';

import { DOC_PARAM, FILE_PARAM, FROM_PARAM, LINK_PARAM } from '../appPages';
import { fileParams, movePathsToFragment } from '../reviewAddress';
import { scrolledByPage, stopScrollingPage } from './scroll';

export type MoveDirection = 'in' | 'out';

// The router's state of an entry a link pushed: the page of the file the link was in, which the header's way
// back names, and its entry's history index, which the way back goes back to over the entries pushed since.
// Every write of the entry's state keeps it (keptCameFrom). search is the page's query and fragment; the query
// can hold paths in an entry from before they were in the fragment.
export interface CameFrom {
  cameFrom: { path: string; search: string; index: number };
}

// The current entry's way back, for a write of its router state, a replace or an entry pushed on it, to keep.
export function keptCameFrom(): Partial<CameFrom> {
  const cameFrom = (window.history.state as { usr?: Partial<CameFrom> | null } | null)?.usr?.cameFrom;
  return cameFrom ? { cameFrom } : {};
}

// The current entry's history index, as the router numbers them.
export const historyIndex = () => entry()?.idx ?? 0;

// The move keeps each file's scroll for Back and Forward, which the browser mustn't restore itself.
export const keepScrolls = () => void (window.history.scrollRestoration = 'manual');

// Which file a fragment shows, as the review page picks it; the shared doc's is ''.
export function pageOf(hash: string): string {
  const params = fileParams(hash);
  const doc = params.get(DOC_PARAM);
  const link = params.get(LINK_PARAM);
  const file = params.get(FILE_PARAM);
  if (doc !== null) return `doc:${doc}`;
  if (link !== null) return `link:${params.get(FROM_PARAM) ?? ''}:${link}`;
  if (file !== null) return `file:${file}`;
  return '';
}

// The entry the review page last drew, and where each entry left was scrolled, by its key.
let shown: { pathname: string; page: string; key: string; index: number } | undefined;
const scrolls = new Map<string, number>();

const entry = () => window.history.state as { key?: string; idx?: number } | null;

// Runs update, which changes the file shown, as a move in direction, then scrolls the page to where the file
// shown was left, or its top.
export function move(direction: MoveDirection, update: () => void) {
  if (shown) scrolls.set(shown.key, window.scrollY);
  stopRestoring?.();
  const run = () => {
    stopScrollingPage();
    // The other file may be too short to stay scrolled as far.
    scrolledByPage();
    flushSync(update);
    // The router's key of the entry: the page's first entry has none.
    restoreScroll(scrolls.get(entry()?.key ?? 'default') ?? 0);
  };
  if (!document.startViewTransition) {
    run();
    return;
  }
  const root = document.documentElement;
  root.dataset.fileMove = direction;
  const transition = document.startViewTransition(run);
  void transition.finished.finally(() => {
    if (current === transition) delete root.dataset.fileMove;
  });
  current = transition;
}
let current: ViewTransition | undefined;

// Scrolls the page to y once the doc drawn again is tall enough, unless the owner scrolls first.
let stopRestoring: (() => void) | undefined;
const OWNER_SCROLLS = ['wheel', 'touchstart', 'keydown', 'mousedown'];
function restoreScroll(y: number) {
  const there = () => {
    if (Math.abs(window.scrollY - y) >= 1) {
      scrolledByPage();
      window.scrollTo({ top: y, behavior: 'instant' });
    }
    return Math.abs(window.scrollY - y) < 1;
  };
  if (there()) return;
  const observer = new ResizeObserver(() => {
    if (there()) stop();
  });
  // A doc that never grows that tall again, as it changed meanwhile, stays where it got to.
  const timer = setTimeout(() => stop(), 10_000);
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    for (const type of OWNER_SCROLLS) window.removeEventListener(type, stop, true);
    stopRestoring = undefined;
  };
  for (const type of OWNER_SCROLLS) window.addEventListener(type, stop, true);
  observer.observe(document.body);
  stopRestoring = stop;
}

// Holds back a popstate that changes the file shown, and dispatches it again inside the move. Added as the
// module loads, before the router mounts: the window's listeners run in the order they were added, capturing
// or not, and this one must run before the router's.
let redispatching = false;
window.addEventListener('popstate', (e) => {
  movePathsToFragment();
  const from = shown;
  // An address typed over the page's makes an entry with no state, which the router would key as its first one.
  if (from && !entry()) window.history.replaceState({ key: crypto.randomUUID(), idx: from.index + 1 }, '');
  if (redispatching || !from || window.location.pathname !== from.pathname || pageOf(window.location.hash) === from.page) return;
  e.stopImmediatePropagation();
  move(historyIndex() < from.index ? 'out' : 'in', () => {
    redispatching = true;
    try {
      window.dispatchEvent(new PopStateEvent('popstate', { state: e.state as unknown }));
    } finally {
      redispatching = false;
    }
  });
});

// Makes Back and Forward between the review's files moves, while the review page shows.
export function useFileMoves() {
  const location = useLocation();
  useLayoutEffect(() => {
    // The window's pathname, which the popstate reads, rather than the router's, without the app's base.
    shown = { pathname: window.location.pathname, page: pageOf(location.hash), key: location.key, index: historyIndex() };
  }, [location]);
  useLayoutEffect(
    () => () => {
      shown = undefined;
    },
    [],
  );
}
