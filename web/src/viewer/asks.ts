import { useEffect, useRef } from 'react';

import { scrolledByPage, scrollingPage } from './scroll';

// How long the answers stay off once whom they are for changes, so that a second press, or one aimed at whoever was
// there before, answers nobody else.
export const ANSWERS_WAIT_MS = 1000;

export const askToJoin = (n: number) => (n === 1 ? '1 person asks to join' : `${n} people ask to join`);

function scrollAtOnce(top: number) {
  scrolledByPage(window, top);
  window.scrollTo({ top, behavior: 'instant' });
}

// Keeps the page where it is on screen as something in the header comes and goes, whose height held is told before
// each paint: the page scrolls by it, and where it is too near its top for that, the element of room, at the page's
// start, takes the rest until it is scrolled out of sight. Browsers do it themselves only away from the page's top, and
// not all of them.
export function useDocStays() {
  const room = useRef<HTMLDivElement>(null);
  // Unset until held is first told: what is there from the start moves nothing.
  const last = useRef<number>(undefined);
  const held = (height: number) => {
    if (!room.current) return;
    const was = last.current ?? height;
    last.current = height;
    // The page is on its way to where the owner asked to go.
    if ((was === 0) === (height === 0) || scrollingPage()) return;
    const top = window.scrollY - room.current.offsetHeight + height - was;
    room.current.style.height = `${Math.max(0, -top)}px`;
    scrollAtOnce(Math.max(0, top));
  };
  useEffect(() => {
    const ended = () => {
      const kept = room.current?.offsetHeight ?? 0;
      if (kept === 0 || window.scrollY < kept || scrollingPage()) return;
      const top = window.scrollY - kept;
      room.current!.style.height = '0px';
      scrollAtOnce(top);
    };
    window.addEventListener('scrollend', ended);
    return () => window.removeEventListener('scrollend', ended);
  }, []);
  return { room, held };
}
