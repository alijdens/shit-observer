import { useEffect, useEffectEvent, type RefObject } from 'react';

// While open, a press outside box, the focus going elsewhere and Escape call close for the panel in it; focus: whether
// what opened it takes the focus, as with Escape.
export function useDismiss(box: RefObject<HTMLElement | null>, open: boolean, close: (focus: boolean) => void) {
  const closing = useEffectEvent(close);
  useEffect(() => {
    const el = box.current;
    if (!open || !el) return;
    const shut = () => closing(false);
    const pressed = (e: PointerEvent) => {
      if (!el.contains(e.target as Node)) shut();
    };
    // Taken on the window first, as ⋯'s: the page's other Escape handlers leave a handled one alone.
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      closing(true);
    };
    const left = (e: FocusEvent) => {
      if (e.relatedTarget && !el.contains(e.relatedTarget as Node)) shut();
    };
    document.addEventListener('pointerdown', pressed);
    // A press in the doc's frame, which the page doesn't see, takes the window's focus.
    window.addEventListener('blur', shut);
    window.addEventListener('keydown', key, true);
    el.addEventListener('focusout', left);
    return () => {
      document.removeEventListener('pointerdown', pressed);
      window.removeEventListener('blur', shut);
      window.removeEventListener('keydown', key, true);
      el.removeEventListener('focusout', left);
    };
  }, [open, box]);
}
