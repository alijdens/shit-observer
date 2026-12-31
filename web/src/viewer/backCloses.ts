import { useEffect, useRef } from 'react';

// Marks the history entry pushed here, so one the router pushed since is never taken back.
const MARK = 'sheet';

interface Layer {
  back: () => void;
  sync: () => void;
  // Its entry is being taken back to make way for one of the page's.
  drop: () => void;
}

const layers = new Set<Layer>();
// Those with an entry of theirs, the last pushed on top.
let pushed: Layer[] = [];
const unpush = (l: Layer | undefined) => (pushed = pushed.filter((p) => p !== l));
// Pops still to come from history.back() called here, which close nothing. No entry is pushed until
// they came: a push before the traversal lands would be the entry it leaves.
let backing = 0;
let listening = false;
// What waits for those pops to add its entries.
const queued: (() => void)[] = [];
// The page entry's own scroll restoration, set aside while an entry pushed here is on top of it: Back to
// it, or closing what's open, leaves the doc where it is rather than where it was when that opened.
let restoration: ScrollRestoration | undefined;

function popped() {
  if (!ours() && restoration) {
    window.history.scrollRestoration = restoration;
    restoration = undefined;
  }
  if (backing > 0) {
    backing--;
    if (backing > 0) return;
    for (const push of queued.splice(0)) push();
    for (const l of layers) l.sync();
    return;
  }
  // Back to an entry of what is open under the top one closes the top one alone; past them all, everything.
  const under = ours() ? pushed.slice(0, -1) : [];
  for (const l of pushed.slice(under.length).reverse()) l.back();
  // Back came to an entry pushed here that nothing open owns any more, as when a link followed from a
  // sheet left it behind. The next Back would stay on the page, so it goes too, and what is still open
  // gets a new one.
  if (ours() && under.length === 0) {
    backing++;
    window.history.back();
  }
}

// Whether the current entry is one pushed here, which copies the index of the entry under it.
export const ours = () => (window.history.state as Record<string, unknown> | null)?.[MARK] === true;

function listen() {
  if (!listening) window.addEventListener('popstate', popped);
  listening = true;
}

// Runs push, which adds or replaces an entry of the page's own (threadHistory.ts), under whatever is open:
// an entry pushed here is taken back first, and pushed again over the new one by what stays open.
export function pushUnder(push: () => void) {
  if (backing === 0 && !ours()) return push();
  queued.push(push);
  if (backing > 0) return;
  listen();
  for (const l of layers) l.drop();
  backing++;
  window.history.back();
}

// Back closes what's open instead of leaving the page, as Back does on a phone. While open, the page has
// one history entry of its own, with the same URL and the router's state, which Back takes and closing
// it any other way takes back, so the history is as it was. close closes what's on top: while something
// stays open, Back gets another entry. What opens over it with a hook of its own has an entry of its own, and
// Back closes that first.
export function useBackCloses(open: boolean, close: () => void) {
  const self = useRef<{ open: boolean; close: () => void; pushed: boolean; layer?: Layer }>({ open, close, pushed: false });

  useEffect(() => {
    // Framed, as the landing page's demo is, the history is the framing page's: an entry pushed here would
    // be its visitor's Back to take, and one taken back here could move that page.
    if (window.top !== window.self) return;
    const s = self.current;
    const sync = () => {
      if (backing > 0) return;
      if (s.open && !s.pushed) {
        if (!ours()) {
          restoration ??= window.history.scrollRestoration;
          window.history.scrollRestoration = 'manual';
        }
        window.history.pushState({ ...(window.history.state as object | null), [MARK]: true }, '', window.location.href);
        s.pushed = true;
        pushed.push(layer);
      } else if (!s.open && s.pushed) {
        s.pushed = false;
        unpush(layer);
        if (!ours()) return;
        backing++;
        window.history.back();
      }
    };
    const back = () => {
      s.pushed = false;
      unpush(layer);
      s.close();
    };
    const drop = () => {
      s.pushed = false;
      unpush(layer);
    };
    const layer: Layer = { back, sync, drop };
    s.layer = layer;
    listen();
    layers.add(layer);
    return () => {
      s.open = false;
      sync();
      layers.delete(layer);
      s.layer = undefined;
    };
  }, []);

  useEffect(() => {
    const s = self.current;
    s.open = open;
    s.close = close;
    s.layer?.sync();
  });
}
