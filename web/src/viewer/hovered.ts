// What the mouse rests on beside the doc, a thread's card, and for how long it has rested on that or on a passage,
// which the frame says.
import { useCallback, useEffect, useState } from 'react';

// How long before the thread's card steps toward the doc and its passage is outlined. What covers the doc waits
// CirclePreview.tsx's HOVER_DELAY.
export const STEP_DELAY = 100;

// Whether the mouse has been on the same thing, on, for ms.
export function useRested(on: string | undefined, ms: number): boolean {
  const [rested, setRested] = useState<string>();
  // So that coming back to it waits again.
  if (rested !== undefined && rested !== on) setRested(undefined);
  useEffect(() => {
    if (on === undefined) return;
    const timer = setTimeout(() => setRested(on), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return on !== undefined && rested === on;
}

// The key of the thread whose card the mouse is on, while shown, by its box in the column: the card itself steps
// away from a mouse at its edge. By the mouse's moves, as a scroll brings another card under a still one. off: the
// mouse is over the doc's frame, which Chrome doesn't tell the page.
export function useCardUnderMouse(shown: boolean): { card: string | undefined; off: () => void } {
  const [card, setCard] = useState<string>();
  const off = useCallback(() => setCard(undefined), []);
  useEffect(() => {
    if (!shown) return;
    const moved = (e: PointerEvent) => {
      const on = e.pointerType === 'mouse' && e.buttons === 0 && e.target instanceof Element;
      const box = on ? (e.target as Element).closest('.threads-column .column-box') : null;
      setCard(box?.querySelector<HTMLElement>('article[data-thread]')?.dataset.thread);
    };
    const root = document.documentElement;
    document.addEventListener('pointermove', moved, { passive: true });
    document.addEventListener('pointerdown', off, true);
    root.addEventListener('pointerleave', off);
    window.addEventListener('scroll', off, { passive: true });
    return () => {
      document.removeEventListener('pointermove', moved);
      document.removeEventListener('pointerdown', off, true);
      root.removeEventListener('pointerleave', off);
      window.removeEventListener('scroll', off);
      off();
    };
  }, [shown, off]);
  return { card, off };
}
