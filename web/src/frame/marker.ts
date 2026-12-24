// The hand-drawn marker strokes a thread's passage is marked with, one per line of its text, generated
// from a seed so a thread draws the same strokes everywhere.

// Each stroke is drawn in this box, stretched over its line's text plus the margins.
export const BOX = { width: 200, height: 40 };
export const MARGIN = { x: 4, y: 2 };

const POINTS = 8;
const TILT = 2;
const BULGE = [1, 5] as const;

type Span = number | readonly [number, number];

interface PassShape {
  x0: Span;
  x1: Span;
  top: Span;
  bottom: Span;
  wobble: number;
}

// Main pass, second pass, and the third the active thread has.
const PASSES: PassShape[] = [
  { x0: 4, x1: 194, top: [6, 9], bottom: [33, 36], wobble: 2.5 },
  { x0: [8, 68], x1: [150, 196], top: [14, 20], bottom: [26, 32], wobble: 2 },
  { x0: [10, 30], x1: [180, 194], top: [9, 13], bottom: [30, 34], wobble: 3 },
];

// FNV-1a.
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Point = [number, number];

const clamp = ([x, y]: Point): Point => [Math.min(BOX.width, Math.max(0, x)), Math.min(BOX.height, Math.max(0, y))];
const num = (n: number) => String(Math.round(n * 100) / 100);

// A closed Catmull-Rom curve through the points, as cubic Béziers. Every point is clamped to the box,
// which keeps the curve in it too: a Bézier stays within its points' hull.
function smooth(points: Point[]): string {
  const n = points.length;
  const p = (i: number) => points[(i + n) % n];
  const out = [`M${num(p(0)[0])} ${num(p(0)[1])}`];
  for (let i = 0; i < n; i++) {
    const [a, b, c, d] = [p(i - 1), p(i), p(i + 1), p(i + 2)];
    const c1 = clamp([b[0] + (c[0] - a[0]) / 6, b[1] + (c[1] - a[1]) / 6]);
    const c2 = clamp([c[0] - (d[0] - b[0]) / 6, c[1] - (d[1] - b[1]) / 6]);
    out.push(`C${[...c1, ...c2, ...c].map(num).join(' ')}`);
  }
  return `${out.join(' ')}Z`;
}

function pass(shape: PassShape, random: () => number): string {
  const draw = (s: Span) => (typeof s === 'number' ? s : s[0] + random() * (s[1] - s[0]));
  const x0 = draw(shape.x0);
  const x1 = draw(shape.x1);
  const top = draw(shape.top);
  const bottom = draw(shape.bottom);
  const tilt = (random() * 2 - 1) * TILT;
  // The whole pass leans: its right end lower or higher than its left by up to TILT.
  const lean = (x: number) => tilt * ((x - x0) / (x1 - x0) - 0.5);
  const jitter = () => (random() - 0.5) * shape.wobble;
  const bulge = () => draw(BULGE);
  const edge = (y: number, from: number, to: number): Point[] =>
    Array.from({ length: POINTS }, (_, i) => {
      const x = from + ((to - from) * i) / (POINTS - 1);
      return clamp([x, y + lean(x) + jitter()]);
    });
  const third = (bottom - top) / 3;
  const points = [
    ...edge(top, x0, x1),
    clamp([x1 + bulge(), top + third + lean(x1)]),
    clamp([x1 + bulge(), bottom - third + lean(x1)]),
    ...edge(bottom, x1, x0),
    clamp([x0 - bulge(), bottom - third + lean(x0)]),
    clamp([x0 - bulge(), top + third + lean(x0)]),
  ];
  return smooth(points);
}

// The passes of the stroke on a passage's line-th line (from 0), as SVG paths in the BOX: the main pass,
// the second, and for the active thread the third. Each line draws from its own stream, so a thread's
// lines differ, and the third pass is drawn last, so opening a thread keeps the other two.
export function strokes(seed: string, line: number, active: boolean): string[] {
  const random = mulberry32(hash(seed) ^ Math.imul(line + 1, 0x9e3779b1));
  return PASSES.slice(0, active ? 3 : 2).map((s) => pass(s, random));
}

// The seed of a selection's strokes, given whether it's collapsed: one from when it's made until it
// collapses, so the strokes of lines it still covers don't change while it grows or shrinks.
export function selectionSeeds(): (collapsed: boolean) => string | undefined {
  let made = 0;
  let seed: string | undefined;
  return (collapsed) => (collapsed ? (seed = undefined) : (seed ??= `selection ${made++}`));
}

// The line the stroke on a selection's index-th line of count is drawn as: counted from the anchor's
// line, the last one when the selection runs backwards, so moving its focus either way renumbers none of
// the lines it still covers.
export function selectionLine(index: number, count: number, backward: boolean): number {
  return backward ? index - (count - 1) : index;
}

// Where a line's stroke is drawn: its text's box and the margins.
export function strokeBox(text: { left: number; top: number; width: number; height: number }) {
  return {
    left: text.left - MARGIN.x,
    top: text.top - MARGIN.y,
    width: text.width + 2 * MARGIN.x,
    height: text.height + 2 * MARGIN.y,
  };
}

// The deepest overlap that is told apart: five or more highlights over a stretch look as four do.
export const MAX_DEPTH = 4;

// The paths of the stroke on the line-th line of a stretch where depth highlights overlap, drawn in a box
// width px wide: depth - 1 extra passes of tint, so more highlights read darker, and last a bracket of ink
// under the text with a tick at each end, which shows where the stretch begins and ends mid-line.
export function overlapStrokes(depth: number, line: number, width: number): string[] {
  const random = mulberry32(hash(`overlap ${depth}`) ^ Math.imul(line + 1, 0x9e3779b1));
  const tint = Array.from({ length: Math.min(depth, MAX_DEPTH) - 1 }, () => pass(PASSES[0], random));
  // The box is stretched to the text plus the margins, so the ticks sit MARGIN.x px in from its ends,
  // whatever that is in the box's units.
  const inset = (MARGIN.x * BOX.width) / width;
  return [...tint, `M${num(inset)} ${BRACKET.tick}V${BRACKET.base}H${num(BOX.width - inset)}V${BRACKET.tick}`];
}

const BRACKET = { tick: 22, base: 35 };
