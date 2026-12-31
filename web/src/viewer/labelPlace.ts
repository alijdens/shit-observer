import type { Rect } from '../frame/messages';

// Clear of the passage's strokes and their outline.
const GAP = 6;

// Where the label of a passage goes, from the doc's top left corner as all of these are: level with the passage's
// left edge, or as far left of it as keeps it inside the doc, room wide; and under the passage, above it where it
// doesn't fit in view under it, and by line, the passage's line under the mouse, where it fits in neither, as with
// a passage taller than the window.
export function labelPlace(passage: Rect[], line: Rect, size: { width: number; height: number }, room: number, view: { top: number; bottom: number }): { top: number; left: number } {
  const left = Math.max(0, Math.min(...passage.map((r) => r.left), room - size.width));
  const under = (bottom: number) => bottom + GAP;
  const over = (top: number) => top - GAP - size.height;
  const fits = (top: number) => top >= view.top && top + size.height <= view.bottom;
  const places = [
    under(Math.max(...passage.map((r) => r.top + r.height))),
    over(Math.min(...passage.map((r) => r.top))),
    under(line.top + line.height),
    over(line.top),
  ];
  return { top: places.find(fits) ?? places[2], left };
}
