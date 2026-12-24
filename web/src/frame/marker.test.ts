import { describe, expect, it } from 'vitest';

import { BOX, MARGIN, MAX_DEPTH, overlapStrokes, selectionLine, selectionSeeds, strokeBox, strokes } from './marker';

// A path's points, as [x, y] pairs: its commands are M and C, whose numbers all come in pairs.
function points(d: string): [number, number][] {
  const n = d.match(/-?\d+(\.\d+)?/g)!.map(Number);
  return Array.from({ length: n.length / 2 }, (_, i) => [n[2 * i], n[2 * i + 1]]);
}

describe('strokes', () => {
  it('draws the same paths for the same seed and line', () => {
    expect(strokes('42', 0, false)).toEqual(strokes('42', 0, false));
    expect(strokes('42', 3, true)).toEqual(strokes('42', 3, true));
  });

  it('draws different paths for other seeds and other lines', () => {
    expect(strokes('42', 0, false)).not.toEqual(strokes('43', 0, false));
    expect(strokes('42', 0, false)).not.toEqual(strokes('42', 1, false));
  });

  it('gives the active thread a third pass and keeps the other two', () => {
    const thread = strokes('42', 0, false);
    const active = strokes('42', 0, true);
    expect(thread).toHaveLength(2);
    expect(active).toHaveLength(3);
    expect(active.slice(0, 2)).toEqual(thread);
  });

  it('keeps every pass within the box, which spans the line and its margins', () => {
    const all = Array.from({ length: 300 }, (_, seed) => strokes(String(seed), seed % 5, true).flatMap(points)).flat();
    const [xs, ys] = [all.map(([x]) => x), all.map(([, y]) => y)];
    expect(Math.min(...xs, ...ys)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...xs)).toBeLessThanOrEqual(BOX.width);
    expect(Math.max(...ys)).toBeLessThanOrEqual(BOX.height);
  });

  it('spreads the main pass across the box and keeps the second inside it', () => {
    const [main, second] = strokes('7', 0, false).map(points);
    const xs = (ps: [number, number][]) => ps.map(([x]) => x);
    expect(Math.min(...xs(main))).toBeLessThan(5);
    expect(Math.max(...xs(main))).toBeGreaterThan(194);
    expect(Math.min(...xs(second))).toBeGreaterThan(2);
  });
});

describe('overlapStrokes', () => {
  it('draws a tint pass for each highlight past the first and a bracket last, up to the deepest told apart', () => {
    expect(overlapStrokes(2, 0, 100)).toHaveLength(2);
    expect(overlapStrokes(3, 0, 100)).toHaveLength(3);
    expect(overlapStrokes(MAX_DEPTH + 3, 0, 100)).toHaveLength(MAX_DEPTH);
    expect(overlapStrokes(3, 1, 100)).toEqual(overlapStrokes(3, 1, 100));
    expect(overlapStrokes(3, 1, 100)).not.toEqual(overlapStrokes(3, 0, 100));
  });

  it('puts the bracket’s ticks on the text’s ends, a margin in from the box’s, however wide the box is', () => {
    for (const width of [20, 158, 800]) {
      const [, left, right] = overlapStrokes(2, 0, width).at(-1)!.match(/^M([\d.]+) [\d.]+V[\d.]+H([\d.]+)V[\d.]+$/)!;
      const px = (x: string) => (Number(x) * width) / BOX.width;
      expect(px(left)).toBeCloseTo(MARGIN.x, 1);
      expect(px(right)).toBeCloseTo(width - MARGIN.x, 1);
    }
  });
});

describe('selectionSeeds', () => {
  it('keeps one seed while the selection isn’t collapsed, and makes a new one after it collapses', () => {
    const seed = selectionSeeds();
    const first = seed(false);
    expect(first).toBeDefined();
    expect(seed(false)).toBe(first);
    expect(seed(true)).toBeUndefined();
    const next = seed(false);
    expect(next).toBeDefined();
    expect(next).not.toBe(first);
    expect(seed(false)).toBe(next);
  });
});

describe('selectionLine', () => {
  it('keeps each covered line’s number as a forward selection grows or shrinks at its focus', () => {
    const numbers = (count: number) => Array.from({ length: count }, (_, i) => selectionLine(i, count, false));
    expect(numbers(2)).toEqual([0, 1]);
    expect(numbers(4)).toEqual([0, 1, 2, 3]);
  });

  it('keeps each covered line’s number as a backward selection grows or shrinks at its focus, numbering from the anchor’s line', () => {
    // Lines in document order; the anchor's is the last.
    const numbers = (count: number) => Array.from({ length: count }, (_, i) => selectionLine(i, count, true));
    expect(numbers(2)).toEqual([-1, 0]);
    expect(numbers(4)).toEqual([-3, -2, -1, 0]);
  });

  it('keeps the anchor’s line number when the focus crosses it', () => {
    expect(selectionLine(0, 3, false)).toBe(selectionLine(2, 3, true));
  });
});

describe('strokeBox', () => {
  it('is the line’s text, 4px wider on each side and 2px taller above and below', () => {
    expect(strokeBox({ left: 10, top: 20, width: 100, height: 25 })).toEqual({ left: 6, top: 18, width: 108, height: 29 });
  });
});
