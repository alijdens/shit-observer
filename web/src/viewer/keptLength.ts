// Keeps the page from getting too short for where it is scrolled: the column beside the doc can reach further down
// than the doc, and would take the doc along as a card closes, opens or gets shorter near the page's end.
// What is kept goes as the page is scrolled up.
import { useEffect, type RefObject } from 'react';

import { scrollLeft } from './scroll';

let keep: ((to: number) => void) | undefined;

// Keeps the page long enough to be scrolled to to, before it is.
export const keepReachable = (to: number) => keep?.(to);

// Keeps it with body's height, while on.
export function useKeptLength(body: RefObject<HTMLElement | null>, on: boolean): void {
  useEffect(() => {
    const node = body.current;
    if (!on || !node) return;
    const keepFor = (to: number) => {
      const page = document.documentElement;
      const besides = page.scrollHeight - node.getBoundingClientRect().height;
      node.style.minHeight = `${Math.max(0, Math.ceil(Math.max(to, window.scrollY) + page.clientHeight - besides))}px`;
    };
    // With what is left of a scroll the page makes.
    const now = () => keepFor(window.scrollY + scrollLeft());
    // A doc that gets shorter still shortens the page: a version, or its other view.
    const frame = node.querySelector('iframe');
    let height = frame?.offsetHeight ?? 0;
    const observer = typeof ResizeObserver === 'undefined' || !frame ? undefined : new ResizeObserver(() => {
      const less = height - frame.offsetHeight;
      height = frame.offsetHeight;
      if (less > 0) node.style.minHeight = `${Math.max(0, parseFloat(node.style.minHeight) - less)}px`;
      now();
    });
    if (frame) observer?.observe(frame);
    now();
    keep = keepFor;
    window.addEventListener('scroll', now, { passive: true });
    window.addEventListener('resize', now);
    return () => {
      if (keep === keepFor) keep = undefined;
      observer?.disconnect();
      window.removeEventListener('scroll', now);
      window.removeEventListener('resize', now);
      node.style.removeProperty('min-height');
    };
  }, [body, on]);
}
