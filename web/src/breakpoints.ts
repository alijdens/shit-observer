// The layout's breakpoints, in rem of the root's font size, so a text size chosen in the app moves them as
// raising the browser's default does. A media query's rem is the
// browser's default whatever the root's size, so each is asked at the chosen multiple of it, and the root
// names the ones the window is narrower than, for the stylesheets: `data-under="40rem 60rem"`. The frame
// imports this too, and keeps its own root's, the width it measures being the doc column's.

export const BREAKPOINTS = [30, 40, 60] as const;
export type Breakpoint = (typeof BREAKPOINTS)[number];

let stop = () => {};
const listeners = new Set<() => void>();

/** Marks on doc's root the breakpoints the window is under, for a root at scale times the browser's
 * default, and keeps them marked as the window resizes, until called again. */
export function followBreakpoints(doc: Document, scale: number): void {
  stop();
  if (typeof window.matchMedia !== 'function') return;
  const queries = BREAKPOINTS.map((bp) => [bp, window.matchMedia(`(min-width: ${bp * scale}rem)`)] as const);
  const mark = () => {
    doc.documentElement.dataset.under = queries
      .filter(([, q]) => !q.matches)
      .map(([bp]) => `${bp}rem`)
      .join(' ');
    listeners.forEach((l) => l());
  };
  queries.forEach(([, q]) => q.addEventListener('change', mark));
  stop = () => queries.forEach(([, q]) => q.removeEventListener('change', mark));
  mark();
}

/** Whether the window is narrower than bp rem of the root's font size; a page that follows none is wide. */
export function under(bp: Breakpoint): boolean {
  return document.documentElement.dataset.under?.split(' ').includes(`${bp}rem`) ?? false;
}

export function onBreakpoints(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
