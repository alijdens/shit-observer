import { useEffect, useState } from 'react';

import { KEYBOARD_MIN, shown } from './scroll';

// The event the doc's frame gets as what took the focus from it, such as ⋯, gives it back.
export const FOCUS_BACK = 'shit:focus-back';

export function typing(el: Element | null): boolean {
  if (el instanceof HTMLTextAreaElement) return true;
  // The doc's frame, which keeps from the page what has the focus in it, while it shows a field to type in.
  if (el instanceof HTMLIFrameElement) return el.hasAttribute('data-editing');
  if (el instanceof HTMLInputElement) return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color', 'image'].includes(el.type);
  return el instanceof HTMLElement && el.isContentEditable;
}

// Whether an on-screen keyboard is open over the window's bottom, and if so whether what it types in is in
// the doc's frame or on the page. Safari leaves the window its size and shows less of it, as Sheet lifts
// itself over. Chrome on Android shrinks the window instead (index.html's
// interactive-widget=resizes-content), as a split screen does too, so there it's the keyboard only while a
// text field has the focus and the window is shorter than it was the last time none had it.
export function useKeyboardOpen(): false | 'doc' | 'page' {
  const [open, setOpen] = useState<false | 'doc' | 'page'>(false);
  useEffect(() => {
    let before = window.innerHeight;
    let later = 0;
    const check = (e?: Event) => {
      const field = typing(document.activeElement);
      // A tap on a button takes the focus from the reply box on its mousedown, the keyboard still open: what
      // showed again then would take the mouseup and click the tap dispatches in the same task.
      if (!field && e?.type.startsWith('focus')) {
        clearTimeout(later);
        later = window.setTimeout(check);
        return;
      }
      if (!field && e?.type === 'resize') before = window.innerHeight;
      const view = shown();
      const covered = window.innerHeight - (view.bottom - view.top) > KEYBOARD_MIN;
      const up = covered || (field && before - window.innerHeight > KEYBOARD_MIN);
      setOpen(up && (document.activeElement instanceof HTMLIFrameElement ? 'doc' : 'page'));
    };
    const vv = window.visualViewport;
    window.addEventListener('resize', check);
    vv?.addEventListener('resize', check);
    document.addEventListener('focusin', check);
    document.addEventListener('focusout', check);
    return () => {
      clearTimeout(later);
      window.removeEventListener('resize', check);
      vv?.removeEventListener('resize', check);
      document.removeEventListener('focusin', check);
      document.removeEventListener('focusout', check);
    };
  }, []);
  return open;
}
