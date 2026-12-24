import { describe, expect, it } from 'vitest';

import { nearestWordBoundary } from './words';

describe('nearestWordBoundary', () => {
  const text = 'We enable checkout, today.';

  it('keeps an offset already between words', () => {
    for (const at of [0, 2, 3, 9, 10, 18, 19, 20, 25, 26]) expect(nearestWordBoundary(text, at)).toBe(at);
  });

  it('moves an offset inside a word to its nearer edge, its start when halfway', () => {
    // "enable" is 3 to 9, "checkout" 10 to 18.
    expect(nearestWordBoundary(text, 4)).toBe(3);
    expect(nearestWordBoundary(text, 6)).toBe(3);
    expect(nearestWordBoundary(text, 7)).toBe(9);
    expect(nearestWordBoundary(text, 17)).toBe(18);
  });

  it('treats a run of spaces as one stretch between words', () => {
    expect(nearestWordBoundary('a    b', 2)).toBe(1);
    expect(nearestWordBoundary('a    b', 4)).toBe(5);
  });

  it('keeps the ends of the text', () => {
    expect(nearestWordBoundary('', 0)).toBe(0);
    expect(nearestWordBoundary('word', 4)).toBe(4);
  });
});
