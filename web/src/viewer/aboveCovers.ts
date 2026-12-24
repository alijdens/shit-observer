import { useLayoutEffect, useRef, type RefObject } from 'react';

import { uncovered } from './scroll';

/** A ref for a region fixed at the window's bottom, which it keeps above the bars and sheets covering
 * the bottom there, measured on each render and resize. With over, it spans only that element's width. */
export function useAboveCovers(over?: RefObject<HTMLElement | null>) {
  const region = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const place = () => {
      const el = region.current;
      if (!el) return;
      el.style.bottom = `${window.innerHeight - uncovered().bottom}px`;
      const box = over?.current?.getBoundingClientRect();
      el.style.left = box ? `${box.left}px` : '';
      el.style.right = box ? `${document.documentElement.clientWidth - box.right}px` : '';
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  });
  return region;
}
