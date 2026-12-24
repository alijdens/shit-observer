// How the passage a comment's link leads to lights up: the marker is
// drawn over its text, its border swells and goes, and after a stop it's erased.

// For a text as long as a line of the doc column, and any longer.
const SWEEP_MAX_MS = 1000;
const SWEEP_MIN_MS = 400;
const SWELL_MS = 700;
const STOP_MS = 200;
const STILL_MS = 2000;
const SWELL_PX = 4;
const STILL_PX = 1.5;

// What shows of it at a moment: its strokes between two fractions of their length, from the text's start, and
// its border, in px.
export interface Moment {
  from: number;
  to: number;
  border: number;
}

// How long the marker takes over lines of these widths, in a doc column this wide, to draw and again to erase.
export function sweepTime(widths: number[], column: number): number {
  const length = widths.reduce((a, b) => a + b, 0);
  return length === 0 ? 0 : Math.min(SWEEP_MAX_MS, Math.max(SWEEP_MIN_MS, (length / column) * SWEEP_MAX_MS));
}

// What shows ms after it began, or nothing once it's over. still: with reduced motion.
export function momentAt(ms: number, sweep: number, still: boolean): Moment | undefined {
  const whole = { from: 0, to: 1, border: 0 };
  if (still) return ms < STILL_MS ? { ...whole, border: STILL_PX } : undefined;
  if (ms < sweep) return { ...whole, to: ms / sweep };
  const swell = (ms - sweep) / SWELL_MS;
  // A parabola: up easing out, then down easing in.
  if (swell < 2) return { ...whole, border: SWELL_PX * (1 - (swell - 1) ** 2) };
  const erasing = ms - sweep - 2 * SWELL_MS - STOP_MS;
  if (erasing < 0) return whole;
  return erasing < sweep ? { ...whole, from: erasing / sweep } : undefined;
}

// The fractions of each line that show, the lines being swept one after the other at one speed.
export function lineSpans(widths: number[], { from, to }: Moment): { from: number; to: number }[] {
  const length = widths.reduce((a, b) => a + b, 0);
  let before = 0;
  return widths.map((width) => {
    const at = (f: number) => Math.min(1, Math.max(0, (f * length - before) / width));
    const span = { from: at(from), to: at(to) };
    before += width;
    return span;
  });
}
