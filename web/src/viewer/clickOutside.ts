import { useEffect, useEffectEvent } from 'react';

// What a click on leaves the open card to: the controls, which do their own thing (open another thread or
// the list, or nothing to the card), and the column's cards and circles, which open or explode through their
// own handlers, so closing first would mark seen and lay the column out again in between.
const KEEPS = [
  'button',
  'a[href]',
  'input',
  'select',
  'textarea',
  'label',
  'summary',
  '[contenteditable]',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="option"]',
  '.comment-button',
  '.toast',
  'article.thread',
  '.circle-preview',
].join(', ');

// The menus whose open panel a press outside closes, and only that.
const MENUS = ['.overflow-button', '.text-size-button', '.version-chip'].map((m) => `${m}[aria-expanded="true"]`).join(', ');

// A pointer that moved farther than this between press and release dragged rather than clicked, as in the
// frame (frame/main.ts).
const DRAG = 4;

// Taken at the press, which the window hears before anything acts on it: by the click, a circle panel's
// entry or a menu item may be unmounted. A click's path is only ever part of its press's.
const keeps = (path: EventTarget[]) => path.some((el) => el instanceof Element && el.matches(KEEPS));

const selected = (): unknown[] => {
  const s = document.getSelection();
  return !s || s.isCollapsed ? [] : [s.anchorNode, s.anchorOffset, s.focusNode, s.focusOffset];
};

// While on, a plain click on the page that isn't on a control, a card or a circle calls close, as a click
// in the doc does. The doc's clicks stay in its
// frame. As there, a click that lets go of a selection or makes one, a drag, and the second click of a
// double click don't; nor does one that closes an open menu, which closes only the menu.
export function useClickOutside(on: boolean, close: () => void) {
  const closing = useEffectEvent(close);
  useEffect(() => {
    if (!on) return;
    let down: { x: number; y: number; selected: boolean; menu: boolean; keeps: boolean } | undefined;
    const pressed = (e: PointerEvent) => {
      down = { x: e.clientX, y: e.clientY, selected: selected().length > 0, menu: !!document.querySelector(MENUS), keeps: keeps(e.composedPath()) };
    };
    const clicked = (e: MouseEvent) => {
      const d = down;
      down = undefined;
      if (!d || e.button !== 0 || e.detail !== 1 || d.selected || d.menu || d.keeps || selected().length > 0) return;
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) <= DRAG) closing();
    };
    window.addEventListener('pointerdown', pressed, true);
    window.addEventListener('click', clicked);
    return () => {
      window.removeEventListener('pointerdown', pressed, true);
      window.removeEventListener('click', clicked);
    };
  }, [on]);
}
