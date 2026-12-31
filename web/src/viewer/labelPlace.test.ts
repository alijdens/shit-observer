import { describe, expect, it } from 'vitest';

import { labelPlace } from './labelPlace';

const line = (top: number, left = 100, width = 200) => ({ top, left, width, height: 20 });
const size = { width: 400, height: 70 };
const view = { top: 0, bottom: 800 };

describe('labelPlace', () => {
  it('is under the passage, level with its left edge, whichever of its lines the mouse is on', () => {
    expect(labelPlace([line(100, 300), line(120, 50)], line(100, 300), size, 1000, view)).toEqual({ top: 146, left: 50 });
  });

  it('is as far left as keeps it inside the doc, and no further than the doc’s edge', () => {
    expect(labelPlace([line(100, 700)], line(100, 700), size, 1000, view).left).toBe(600);
    expect(labelPlace([line(100, 100)], line(100, 100), size, 380, view).left).toBe(0);
  });

  it('is above the passage where it doesn’t fit in the window under it', () => {
    expect(labelPlace([line(704)], line(704), size, 1000, view).top).toBe(730);
    expect(labelPlace([line(705), line(725)], line(725), size, 1000, view).top).toBe(629);
  });

  it('is by the line under the mouse where it fits neither under the passage nor above it', () => {
    const tall = [line(-300), line(200), line(780), line(1200)];
    expect(labelPlace(tall, tall[1], size, 1000, view).top).toBe(226);
    expect(labelPlace(tall, tall[2], size, 1000, view).top).toBe(704);
    // In a window too short for it anywhere, under the line.
    expect(labelPlace(tall, tall[1], size, 1000, { top: 180, bottom: 240 }).top).toBe(226);
  });
});
