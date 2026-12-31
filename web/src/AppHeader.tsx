import { createContext, useCallback, useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type Ref, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Link, useMatch } from 'react-router';

import { Logo } from './brand/Logo';
import { onBreakpoints, under } from './breakpoints';
import { OlderLine } from './OlderLine';
import { TextSizeMenu, TextSizeSteps } from './TextSizeMenu';
import { FOCUS_BACK } from './viewer/keyboard';
import { Sheet } from './viewer/Threads';

interface ShellContext {
  // The elements a page's header content renders into; null until the header is mounted, and the
  // review bar's ⋯ panel's while it's closed.
  slots: HTMLElement | null;
  actions: HTMLElement | null;
  more: HTMLElement | null;
  // The review bar's threads' controls, after the page's actions and before ⋯.
  threads: HTMLElement | null;
  // Share, between those and ⋯.
  share: HTMLElement | null;
  // Under the bar's line, over the notices: who asks to join.
  asks: HTMLElement | null;
  // The notice slot's parts: before the update line, and after it.
  urgent: HTMLElement | null;
  notices: HTMLElement | null;
  // Where the history's navigator takes the bar's line's place.
  navigator: HTMLElement | null;
  // Makes the header the review bar until the returned function is called.
  bar: () => () => void;
  // Hides the bar's line, for the navigator, until the returned function is called.
  navigating: () => () => void;
  // Closes the review bar's ⋯, giving its button the focus.
  closeMore: () => void;
}

const none = () => () => {};
const SlotsContext = createContext<ShellContext>({ slots: null, actions: null, more: null, threads: null, share: null, asks: null, urgent: null, notices: null, navigator: null, bar: none, navigating: none, closeMore: () => {} });

// Whether any mounted part of the page asks for something, and the function a part calls to ask, until
// the function it returns is called. A count, so one that takes another's place in the same render keeps it.
function useAsked(): [boolean, () => () => void] {
  const [n, setN] = useState(0);
  const ask = useCallback(() => {
    setN((n) => n + 1);
    return () => setN((n) => n - 1);
  }, []);
  return [n > 0, ask];
}

/** The app's header with the logo and the text size control, above the page; pages add to it with
 * HeaderSlots and HeaderActions, and a review makes it its bar with ReviewBar, which ends with its threads'
 * controls (HeaderThreads), Share (HeaderShare) and ⋯ in the text size control's place, and adds to ⋯ with HeaderMore;
 * HeaderNavigator takes its line's place a while. Under its line come who asks to join (HeaderAsks) and the notice slot, which holds the
 * page's notices (HeaderNotices). With update, it says whether this shit needs updating: among the
 * notices on a review bar, above the header on any other page; the landing page's demo, which asks
 * nothing of the network, goes without. */
export function Shell({ update, children }: { update?: boolean; children: ReactNode }) {
  const [slots, setSlots] = useState<HTMLElement | null>(null);
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const [more, setMore] = useState<HTMLElement | null>(null);
  const [threads, setThreads] = useState<HTMLElement | null>(null);
  const [share, setShare] = useState<HTMLElement | null>(null);
  const [asks, setAsks] = useState<HTMLElement | null>(null);
  const [urgent, setUrgent] = useState<HTMLElement | null>(null);
  const [notices, setNotices] = useState<HTMLElement | null>(null);
  const [navigator, setNavigator] = useState<HTMLElement | null>(null);
  const [sticky, bar] = useAsked();
  const [navigated, askNavigating] = useAsked();
  // Focus in the line as it hides (the chip, whose menu opened the navigator) goes to the navigator, and
  // back once the line shows again, if nothing else took it meanwhile.
  const line = useRef<HTMLDivElement>(null);
  const focusBack = useRef<HTMLElement>(null);
  const navigating = useCallback(() => {
    if (line.current?.contains(document.activeElement)) focusBack.current = document.activeElement as HTMLElement;
    return askNavigating();
  }, [askNavigating]);
  useLayoutEffect(() => {
    const back = focusBack.current;
    if (!back) return;
    if (navigated) (navigator?.firstElementChild as HTMLElement | null)?.focus();
    else if (document.activeElement === document.body || document.activeElement === null) back.focus();
    if (!navigated) focusBack.current = null;
  }, [navigated, navigator]);
  const closeOpenMore = useRef<() => void>(null);
  const closeMore = useCallback(() => closeOpenMore.current?.(), []);
  const header = useRef<HTMLElement>(null);
  useBarHeight(header, sticky);
  // On the home page the logo is the page's heading; elsewhere it links home, since each page has its own.
  const home = useMatch('/') !== null;
  const logo = <Logo size={1.75} />;
  return (
    <SlotsContext.Provider value={{ slots, actions, more, threads, share, asks, urgent, notices, navigator, bar, navigating, closeMore }}>
      {update && !sticky && <OlderLine />}
      <header ref={header} className={sticky ? 'app-header review-bar' : 'app-header'} data-covers={sticky ? 'top' : undefined}>
        {/* Hidden rather than unmounted, so what the page put in it comes back as it was. */}
        <div ref={line} className="app-header-bar" hidden={navigated && sticky}>
          {home ? (
            <h1 className="app-logo">{logo}</h1>
          ) : (
            <Link to="/" className="app-logo">
              {logo}
            </Link>
          )}
          <div className="header-slots" ref={setSlots} />
          <span className="header-actions">
            <span className="header-slots" ref={setActions} />
            <span className="header-slots" ref={setThreads} />
            <span className="header-slots" ref={setShare} />
            {sticky ? <More items={setMore} closer={closeOpenMore} /> : <TextSizeMenu />}
          </span>
        </div>
        <div className="header-navigator" ref={setNavigator} />
        <div ref={setAsks} />
        {/* The most urgent first. */}
        <div className="notice-slot">
          <div className="notice-group" ref={setUrgent} />
          {update && sticky && <OlderLine inSlot />}
          <div className="notice-group" ref={setNotices} />
        </div>
      </header>
      <main className="page">{children}</main>
    </SlotsContext.Provider>
  );
}

// The review bar's ⋯, a disclosure: its panel, a sheet on a phone, has what the page puts in it, then
// the text size's steps and a way home. What the page puts
// there is rendered only while it's open, so a control folded into it isn't found twice. A press in the
// panel on what's marked data-returns-focus gives the focus back, as ⋯ closes, to the doc's field it was
// taken from.
function More({ items, closer }: { items: (el: HTMLElement | null) => void; closer: Ref<() => void> }) {
  const [open, setOpen] = useState(false);
  const phone = useSyncExternalStore(onBreakpoints, () => under(40));
  const box = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const textSize = useId();
  // What had the focus as ⋯ was pressed, which the press takes from it, and whether to give it back.
  const pressedFrom = useRef<Element | null>(null);
  const taken = useRef<{ from: Element | null; back: boolean }>({ from: null, back: false });
  // Returns whether it gave the focus back to the doc's frame, which shows a field (DocFrame).
  const giveBack = useCallback(() => {
    const { from, back } = taken.current;
    if (!back || !from?.isConnected || !(from instanceof HTMLIFrameElement) || !from.hasAttribute('data-editing')) return false;
    from.focus({ preventScroll: true });
    from.dispatchEvent(new Event(FOCUS_BACK));
    return true;
  }, []);
  const close = () => {
    setOpen(false);
    if (!giveBack()) button.current?.focus();
  };
  useImperativeHandle(closer, () => close);

  useEffect(() => {
    const el = box.current;
    if (!open || !el) return;
    const close = () => setOpen(false);
    const clicked = (e: Event) => {
      if ((e.target as Element).closest('[data-returns-focus] button')) taken.current.back = true;
    };
    const pressed = (e: PointerEvent) => {
      if (!el.contains(e.target as Node)) close();
    };
    // On the DOM rather than as React's handlers, which the page's items, portalled in from its tree,
    // don't bubble to. Escape is taken on the window, first: while the panel is open, focus is in it or
    // nowhere, as after a press of ⋯ in Safari, which doesn't focus it.
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // The page's other Escape handlers leave a handled one alone.
      e.preventDefault();
      close();
      if (!giveBack()) button.current?.focus();
    };
    const left = (e: FocusEvent) => {
      // Focus that goes nowhere stays the panel's: Safari focuses nothing on a press of a text size step.
      if (e.relatedTarget && !el.contains(e.relatedTarget as Node)) close();
    };
    document.addEventListener('pointerdown', pressed);
    // A press in the doc's frame, which the page doesn't see, takes the window's focus.
    window.addEventListener('blur', close);
    window.addEventListener('keydown', key, true);
    el.addEventListener('focusout', left);
    el.addEventListener('click', clicked);
    return () => {
      document.removeEventListener('pointerdown', pressed);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', key, true);
      el.removeEventListener('focusout', left);
      el.removeEventListener('click', clicked);
    };
  }, [open, giveBack]);

  const panel = (
    <div id={id} className="overflow-panel">
      <div className="overflow-items" ref={items} />
      <div className="overflow-item">
        <span id={textSize} className="overflow-label">
          Text size
        </span>
        <TextSizeSteps labelledBy={textSize} />
      </div>
      <Link to="/" className="overflow-item overflow-home">
        Home
      </Link>
    </div>
  );
  return (
    <span ref={box} className="overflow">
      <button
        ref={button}
        type="button"
        className="overflow-button"
        aria-label="More"
        title="More"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onPointerDown={() => (pressedFrom.current = document.activeElement)}
        onClick={() => {
          if (!open) taken.current = { from: pressedFrom.current, back: false };
          pressedFrom.current = null;
          setOpen(!open);
        }}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open &&
        (phone ? (
          <>
            <div
              className="sheet-backdrop"
              onClick={() => {
                setOpen(false);
                giveBack();
              }}
            />
            <Sheet label="More" onClose={close}>
              {panel}
            </Sheet>
          </>
        ) : (
          panel
        ))}
    </span>
  );
}

// What sticks to the top of the review sticks under the bar (styles.css).
function useBarHeight(header: RefObject<HTMLElement | null>, sticky: boolean) {
  useEffect(() => {
    const el = header.current;
    if (!sticky || !el || typeof ResizeObserver === 'undefined') return;
    const root = document.documentElement.style;
    const observer = new ResizeObserver(() => root.setProperty('--bar-height', `${el.offsetHeight}px`));
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.removeProperty('--bar-height');
    };
  }, [header, sticky]);
}

/** Makes the header the review bar, which stays at the top of the window as the page scrolls, while
 * mounted. Rendered by what shows a review rather than decided from the route, which the review's other
 * screens share. */
export function ReviewBar() {
  const { bar } = useContext(SlotsContext);
  // Before paint, so the header doesn't show unstuck for a frame.
  useLayoutEffect(() => bar(), [bar]);
  return null;
}

// A portal rather than state lifted into the header, so the content keeps its page's state and handlers.
/** Renders children in the header, after the logo, while mounted. */
export function HeaderSlots({ children }: { children: ReactNode }) {
  const { slots } = useContext(SlotsContext);
  return slots && createPortal(children, slots);
}

/** Renders children among the header's actions, at its end, before the text size control or ⋯, while mounted. */
export function HeaderActions({ children }: { children: ReactNode }) {
  const { actions } = useContext(SlotsContext);
  return actions && createPortal(children, actions);
}

/** Renders children among the header's actions after HeaderActions', before HeaderShare's, while mounted: Tell Claude
 * and the review bar's threads' controls, whichever of the two mounts first. */
export function HeaderThreads({ children }: { children: ReactNode }) {
  const { threads } = useContext(SlotsContext);
  return threads && createPortal(children, threads);
}

/** Renders children among the header's actions, right before ⋯, while mounted: Share, which so keeps its place as
 * the threads' controls come and go. */
export function HeaderShare({ children }: { children: ReactNode }) {
  const { share } = useContext(SlotsContext);
  return share && createPortal(children, share);
}

/** Renders children right under the header's line, over its notices, while mounted. */
export function HeaderAsks({ children }: { children: ReactNode }) {
  const { asks } = useContext(SlotsContext);
  return asks && createPortal(children, asks);
}

/** Renders children in the header's notice slot, under its line, while mounted: urgent ones (the
 * connection's) before the update line, the others after it. */
export function HeaderNotices({ urgent, children }: { urgent?: boolean; children: ReactNode }) {
  const shell = useContext(SlotsContext);
  const slot = urgent ? shell.urgent : shell.notices;
  return slot && createPortal(children, slot);
}

/** Renders children in the review bar's line's place, which is hidden while mounted, with the notice slot
 * under them as under the line. */
export function HeaderNavigator({ children }: { children: ReactNode }) {
  const { navigator, navigating } = useContext(SlotsContext);
  useLayoutEffect(() => navigating(), [navigating]);
  return navigator && createPortal(children, navigator);
}

/** Renders children at the start of the review bar's ⋯ panel, while both are open. As a function they are given
 * what closes it and gives its button the focus: for an item that opens something, which gives the focus back
 * there as it closes. */
export function HeaderMore({ children }: { children: ReactNode | ((close: () => void) => ReactNode) }) {
  const { more, closeMore } = useContext(SlotsContext);
  return more && createPortal(typeof children === 'function' ? children(closeMore) : children, more);
}
