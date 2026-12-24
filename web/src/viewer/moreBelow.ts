import { useLayoutEffect, useState, type RefObject } from 'react';

// Whether the text in box goes on below what it shows, cut by a height or scrolled, while enabled. A fade
// alone can't say so: the cut may fall on a gap, where it fades blank space.
export function useMoreBelow(box: RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [more, setMore] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!enabled || !el) return;
    // A pixel of slack: the sizes are rounded, and a scrolled-to end can sit a fraction short of the height.
    const read = () => setMore(el.scrollTop + el.clientHeight < el.scrollHeight - 1);
    // Content growing past a cut keeps the box's size, so what's inside is watched too, and a text node,
    // as a report's text is, only by its changes.
    const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(read);
    const watch = () => {
      resized?.disconnect();
      resized?.observe(el);
      for (const child of el.children) resized?.observe(child);
    };
    const changed = new MutationObserver(() => {
      watch();
      read();
    });
    watch();
    changed.observe(el, { childList: true, subtree: true, characterData: true });
    el.addEventListener('scroll', read, { passive: true });
    read();
    return () => {
      resized?.disconnect();
      changed.disconnect();
      el.removeEventListener('scroll', read);
    };
  }, [box, enabled]);
  return enabled && more;
}
