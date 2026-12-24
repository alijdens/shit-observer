import { describe, expect, it } from 'vitest';

import { lineSpans, momentAt, sweepTime } from './followed';

const COLUMN = 600;

describe('sweepTime', () => {
  it('is in proportion to the text’s length, a second for a line of the column, with a floor and a ceiling', () => {
    expect(sweepTime([600], COLUMN)).toBe(1000);
    expect(sweepTime([300, 150], COLUMN)).toBe(750);
    expect(sweepTime([30], COLUMN)).toBe(400);
    expect(sweepTime([600, 600, 300], COLUMN)).toBe(1000);
  });

  it('is none without text', () => {
    expect(sweepTime([], COLUMN)).toBe(0);
  });
});

describe('momentAt', () => {
  it('draws, swells the border and takes it back, stops, erases, and is over', () => {
    const at = (ms: number) => momentAt(ms, 500, false);
    expect(at(0)).toEqual({ from: 0, to: 0, border: 0 });
    expect(at(250)).toEqual({ from: 0, to: 0.5, border: 0 });
    expect(at(500)).toEqual({ from: 0, to: 1, border: 0 });
    // Easing out as it swells and in as it goes: past half its width halfway either way.
    expect(at(850)).toEqual({ from: 0, to: 1, border: 3 });
    expect(at(1200)).toEqual({ from: 0, to: 1, border: 4 });
    expect(at(1550)).toEqual({ from: 0, to: 1, border: 3 });
    expect(at(1900)).toEqual({ from: 0, to: 1, border: 0 });
    expect(at(2099)).toEqual({ from: 0, to: 1, border: 0 });
    expect(at(2350)).toEqual({ from: 0.5, to: 1, border: 0 });
    expect(at(2600)).toBeUndefined();
  });

  it('takes no more than 3.6 s', () => {
    expect(momentAt(3599, 1000, false)).toBeDefined();
    expect(momentAt(3600, 1000, false)).toBeUndefined();
  });

  it('is only the border without text', () => {
    expect(momentAt(700, 0, false)).toEqual({ from: 0, to: 1, border: 4 });
    expect(momentAt(1600, 0, false)).toBeUndefined();
  });

  it('is whole and still for 2 s with reduced motion', () => {
    for (const ms of [0, 1000, 1999]) expect(momentAt(ms, 500, true)).toEqual({ from: 0, to: 1, border: 1.5 });
    expect(momentAt(2000, 500, true)).toBeUndefined();
  });
});

describe('lineSpans', () => {
  it('sweeps the lines one after the other, at one speed', () => {
    const spans = (from: number, to: number) => lineSpans([200, 100, 100], { from, to, border: 0 }).map((s) => [s.from, s.to]);
    expect(spans(0, 0.25)).toEqual([[0, 0.5], [0, 0], [0, 0]]);
    expect(spans(0, 0.625)).toEqual([[0, 1], [0, 0.5], [0, 0]]);
    expect(spans(0.875, 1)).toEqual([[1, 1], [1, 1], [0.5, 1]]);
  });
});
