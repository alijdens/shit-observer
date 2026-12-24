import { webcrypto } from 'node:crypto';

import './setupBeforeReact';

import '@testing-library/jest-dom/vitest';
import { act, cleanup } from '@testing-library/react';
import { afterEach, expect } from 'vitest';

import { scrollingPage } from './viewer/scroll';

afterEach(cleanup);

// A smooth scroll of the page left pending ends on its timer in a later test, or once the file's window
// is gone, where it throws: each test ends its own. Registered after cleanup so it runs before it (after
// hooks run in reverse), and the scroll's then acts on the test's own screen.
afterEach(() => {
  if (!scrollingPage()) return;
  act(() => void window.dispatchEvent(new Event('scrollend')));
  // Soft, so the hooks after it, cleanup among them, still run.
  expect.soft(true, 'a smooth scroll of the page the test didn’t end').toBe(false);
});

// The breakpoints a test's window was under (breakpoints.ts): the next one's starts wide.
afterEach(() => {
  // Some tests stub a document with no root.
  const root = typeof document === 'undefined' ? undefined : document.documentElement;
  if (root) delete root.dataset.under;
});

// The vm pool (vite.config.ts) leaves jsdom's crypto in place, which has no subtle.
if (typeof window !== 'undefined' && !window.crypto.subtle) {
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
}

// jsdom has no isContentEditable, by which the page tells a comment box's editor is being typed in.
if (typeof window !== 'undefined' && !('isContentEditable' in HTMLElement.prototype)) {
  Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
    get(this: HTMLElement) {
      const host = this.closest('[contenteditable]');
      return host !== null && host.getAttribute('contenteditable') !== 'false';
    },
    configurable: true,
  });
}

// A pointer event a test makes is the first finger's unless it says otherwise: by the standard's defaults,
// which jsdom follows, it is no primary pointer's, and the page ignores those. Tests that run in node have
// no window.
if (typeof window !== 'undefined') {
  window.PointerEvent = class extends window.PointerEvent {
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, { pointerId: 1, isPrimary: true, pointerType: 'touch', ...init });
    }
  };
}

// Tests take every focus as the keyboard's. jsdom tells by the last key or mouse event, an earlier test's
// among them, and drops :focus-visible on the click a key makes, which browsers don't.
if (typeof window !== 'undefined') {
  const focusVisible = (selectors: string) => selectors.replaceAll(':focus-visible', ':focus');
  const { matches } = Element.prototype;
  Element.prototype.matches = function (this: Element, selectors: string) {
    return matches.call(this, focusVisible(selectors));
  } as typeof matches;
  const { querySelector } = Element.prototype;
  Element.prototype.querySelector = function (this: Element, selectors: string) {
    return querySelector.call(this, focusVisible(selectors));
  } as typeof querySelector;
}

// jsdom lays nothing out, and says a page is 0 px long, which none could be scrolled: one is as long as any scroll.
if (typeof document !== 'undefined') Object.defineProperty(document.documentElement, 'scrollHeight', { value: 1_000_000, configurable: true });

// jsdom's dialog doesn't open.
if (typeof window !== 'undefined' && !('showModal' in HTMLDialogElement.prototype)) {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
}
