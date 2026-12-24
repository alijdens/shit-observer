// The text size the owner picks on a device: a step around the browser's default, set as the root's font
// size, which every size in the app and in the doc's frame is relative to.
// The frame imports this too, so it stays free of the page's libraries.

import { followBreakpoints } from './breakpoints';

export const TEXT_SIZES = ['smaller', 'default', 'larger', 'largest'] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

// The root's font size at each step, as a multiple of the browser's default.
export const TEXT_SCALES: Record<TextSize, number> = { smaller: 0.875, default: 1, larger: 1.125, largest: 1.25 };

/** Sets the font size of doc's root to size's multiple of the browser's default, and the layout's
 * breakpoints with it. */
export function applyTextSize(doc: Document, size: TextSize): void {
  // A percentage on the root is of the browser's default, so a reader who raised that keeps it as the base.
  doc.documentElement.style.fontSize = size === 'default' ? '' : `${TEXT_SCALES[size] * 100}%`;
  followBreakpoints(doc, TEXT_SCALES[size]);
}

const KEY = 'shit.text-size';
let shown: TextSize = 'default';
const listeners = new Set<() => void>();

/** The size the page shows at, which its doc frames follow: the default until restored or set. */
export function textSize(): TextSize {
  return shown;
}

/** Shows the page at the size chosen on this device before, if any. A page calls it once, as it loads;
 * one that doesn't, like the landing page's demo, stays at the default whatever the device chose. */
export function restoreTextSize(): void {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(KEY);
  } catch {
    // The default then, as with nothing kept.
  }
  show(TEXT_SIZES.find((s) => s === stored) ?? 'default');
}

/** Shows the page at size and keeps the choice on this device. */
export function setTextSize(size: TextSize): void {
  try {
    localStorage.setItem(KEY, size);
  } catch {
    // The choice then lasts as long as the page.
  }
  show(size);
}

function show(size: TextSize): void {
  shown = size;
  applyTextSize(document, size);
  listeners.forEach((l) => l());
}

export function onTextSize(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
