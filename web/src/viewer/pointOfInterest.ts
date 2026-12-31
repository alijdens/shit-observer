// Where in the doc the owner is looking or heading to, which the cards beside a crowded doc are chosen around
// (threadsModel.ts, collapsing).
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import { ownerScrolls, partlyInView, uncovered } from './scroll';

// How far down the uncovered part of the window the point is as the owner scrolls down it, and up it as they scroll
// up.
const AHEAD = 2 / 3;

// How much of the uncovered part the point moves before the cards are chosen again, and the owner scrolls back
// before they count as going the other way.
const STEP = 1 / 4;

// Which way the owner scrolls the page.
export interface Heading {
  up: boolean;
  // Where the page is scrolled to, and the furthest it got that way.
  y: number;
  furthest: number;
}

// The heading once the page is scrolled to y, by the owner or not: only they turn it, by going back.
export function headingAt({ up, y: from, furthest }: Heading, y: number, byOwner: boolean, back: number): Heading {
  if (!byOwner) return { up, y, furthest: furthest + y - from };
  const reached = up ? Math.min(furthest, y) : Math.max(furthest, y);
  return Math.abs(y - reached) < back ? { up, y, furthest: reached } : { up: !up, y, furthest: y };
}

// What held the focus in the column, by the keys of the threads.
export interface ColumnFocus {
  card?: string;
  circle?: string[];
}

function columnFocus(): ColumnFocus {
  const el = document.activeElement?.closest<HTMLElement>('.threads-column article[data-thread], .threads-column .circle-preview');
  if (!el) return {};
  return el.matches('article') ? { card: el.dataset.thread } : { circle: el.dataset.threads!.split(' ') };
}

export interface PointOfInterest {
  // Relative to the doc area's top, as the passages' positions are.
  point: number;
  // The thread whose passage the mouse rested on, which put the point there: its card is level with the point, as the
  // open one is with its passage.
  level?: string;
  // Set while the cards are those the owner's scrolling, or the mouse, chose: what held the focus then.
  focus?: ColumnFocus;
}

// The thread whose passage the mouse has rested on, with nothing pinned.
export interface RestedOn {
  key: string;
  // Its passage's.
  top: number;
  // Its card is collapsed or out of the window, which brings it out, as being wholly under the bars does.
  hidden: boolean;
}

// The point, while on: ahead of the owner as they scroll, or with a thread open or a new comment being written, the
// lead, its passage, at top when it has one in the version shown. The passage rested on takes it from the scrolling
// when its card is out of sight, until the cards are next chosen: the passage's top, or the top of the uncovered part
// of the window when that is further down, so that the card shows. area: the doc's. reason: what the column is laid out
// again on whatever the scrolling, which takes the point as it is then.
export function usePointOfInterest(area: RefObject<HTMLElement | null>, on: boolean, lead: { top?: number } | undefined, reason: string, rested?: RestedOn): PointOfInterest {
  const [chosen, setChosen] = useState<PointOfInterest>({ point: 0 });
  const heading = useRef<Heading>({ up: false, y: 0, furthest: 0 });
  // Where the window put the point as the cards were last chosen.
  const from = useRef(0);
  const led = useRef(false);

  const ahead = () => {
    const view = uncovered();
    const room = view.bottom - view.top;
    const at = view.top + room * (heading.current.up ? 1 - AHEAD : AHEAD);
    return { point: Math.round(at - (area.current?.getBoundingClientRect().top ?? 0)), step: room * STEP };
  };
  const inSight = (top: number) => Math.round(Math.max(top, uncovered().top - (area.current?.getBoundingClientRect().top ?? 0)));
  const moved = useEffectEvent((e: Event) => {
    const { step } = ahead();
    heading.current = headingAt(heading.current, window.scrollY, e.type === 'scroll' && ownerScrolls(window), step);
    const { point } = ahead();
    if (lead || Math.abs(point - from.current) < step) return;
    from.current = point;
    setChosen({ point, focus: columnFocus() });
  });
  useLayoutEffect(() => {
    if (!on) return;
    heading.current = { ...heading.current, y: window.scrollY, furthest: window.scrollY };
  }, [on]);
  useEffect(() => {
    if (!on) return;
    const listener = (e: Event) => moved(e);
    window.addEventListener('scroll', listener, { passive: true });
    window.addEventListener('resize', listener);
    return () => {
      window.removeEventListener('scroll', listener);
      window.removeEventListener('resize', listener);
    };
  }, [on]);

  const laidOut = useEffectEvent(() => {
    const opens = !!lead && !led.current;
    led.current = !!lead;
    // The mouse still on the passage the cards were chosen around keeps them so.
    const level = !lead && rested?.key === chosen.level ? rested : undefined;
    // One that loses its place leaves the point where it was.
    const point = lead?.top !== undefined ? Math.round(lead.top) : level ? inSight(level.top) : !lead || opens ? ahead().point : chosen.point;
    from.current = ahead().point;
    if (point !== chosen.point || chosen.focus || level?.key !== chosen.level) setChosen({ point, level: level?.key });
  });
  useLayoutEffect(() => {
    if (on) laidOut();
  }, [on, reason]);

  const over = on && !lead ? rested : undefined;
  const bringOut = useEffectEvent(({ key, top, hidden }: RestedOn) => {
    const point = inSight(top);
    if (!hidden) {
      // Already brought out, it may still be sliding from under the bars.
      if (chosen.level === key && chosen.point === point) return;
      const card = document.querySelector(`.threads-column article[data-thread="${key}"]`);
      if (!card || partlyInView(card)) return;
    }
    from.current = ahead().point;
    setChosen({ point, level: key, focus: columnFocus() });
  });
  useLayoutEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- it reads what holds the focus from the page
    if (over) bringOut(over);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new object on every render
  }, [over?.key, over?.hidden]);

  // At once, as the lead's passage gets a position.
  return lead?.top === undefined ? chosen : { point: Math.round(lead.top) };
}
