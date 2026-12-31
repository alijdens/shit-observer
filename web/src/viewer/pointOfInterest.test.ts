import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { headingAt, usePointOfInterest, type Heading, type RestedOn } from './pointOfInterest';
import { scrolledByPage } from './scroll';

describe('which way the owner scrolls', () => {
  const down: Heading = { up: false, y: 1000, furthest: 1000 };
  const through = (from: Heading, ...ys: number[]) => ys.reduce((h, y) => headingAt(h, y, true, 200), from);

  it('turns once they scroll back as far as asked from the furthest they got, however many scrolls it takes', () => {
    expect(through(down, 1500, 1400, 1301).up).toBe(false);
    expect(through(down, 1500, 1400, 1301, 1300).up).toBe(true);
    expect(through(down, 1300, 800, 700, 899).up).toBe(true);
    expect(through(down, 1300, 800, 700, 900).up).toBe(false);
  });

  it('stays as the page scrolls by itself, which counts for nothing of the way back', () => {
    const moved = headingAt(through(down, 900), 100, false, 200);
    expect(moved.up).toBe(false);
    expect(headingAt(moved, 1, true, 200).up).toBe(false);
    expect(headingAt(moved, 0, true, 200).up).toBe(true);
  });
});

describe('the point of interest', () => {
  // A window 900 tall, with the doc's area starting at the page's top.
  let y = 0;
  const area = { current: document.createElement('div') };
  area.current.getBoundingClientRect = () => new DOMRect(0, -y, 100, 9000);
  const innerHeight = window.innerHeight;
  beforeEach(() => {
    y = 0;
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
    Object.defineProperty(window, 'scrollY', { get: () => y, configurable: true });
  });
  afterEach(() => {
    window.dispatchEvent(new Event('scrollend'));
    document.body.replaceChildren();
    Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true });
    delete (window as { scrollY?: unknown }).scrollY;
  });
  const scrollTo = (to: number) =>
    act(() => {
      y = to;
      window.dispatchEvent(new Event('scroll'));
    });
  interface Props {
    on?: boolean;
    lead?: { top?: number };
    reason?: string;
    rested?: RestedOn;
  }
  const hook = (initialProps: Props = {}) => renderHook(({ on = true, lead, reason = '', rested }: Props) => usePointOfInterest(area, on, lead, reason, rested), { initialProps });

  it('is two thirds down the window as the page opens and going down, and moves by a quarter of it at a time', () => {
    const { result } = hook();
    expect(result.current.point).toBe(600);
    scrollTo(224);
    expect(result.current.point).toBe(600);
    scrollTo(225);
    expect(result.current.point).toBe(825);
  });

  it('is a third down it going up, from a quarter of the window back', () => {
    const { result } = hook();
    scrollTo(3000);
    expect(result.current.point).toBe(3600);
    const chosen = result.current;
    scrollTo(2776);
    expect(result.current).toBe(chosen);
    scrollTo(2775);
    expect(result.current.point).toBe(3075);
  });

  it('moves with a scroll the page makes, still ahead the way the owner was going', () => {
    const { result } = hook();
    scrollTo(3000);
    scrolledByPage();
    scrollTo(1000);
    expect(result.current.point).toBe(1600);
  });

  it('is the passage of the open thread, whatever the scrolling, and ahead of the owner again once it closes', () => {
    const { result, rerender } = hook();
    rerender({ lead: { top: 50 }, reason: 'opened' });
    expect(result.current.point).toBe(50);
    scrollTo(3000);
    expect(result.current.point).toBe(50);
    rerender({ reason: 'closed' });
    expect(result.current.point).toBe(3600);
  });

  it('stays where it was as a thread opened with no passage in the version shown', () => {
    const { result, rerender } = hook();
    scrollTo(100);
    rerender({ lead: {}, reason: 'opened' });
    expect(result.current.point).toBe(700);
    scrollTo(3000);
    rerender({ lead: {}, reason: 'a comment' });
    expect(result.current.point).toBe(700);
  });

  it('stays at the open thread’s passage when that goes', () => {
    const { result, rerender } = hook();
    rerender({ lead: { top: 50 }, reason: 'opened' });
    scrollTo(3000);
    rerender({ lead: {}, reason: 'placing' });
    expect(result.current.point).toBe(50);
  });

  it('is taken anew where the window is on what else lays the column out, which keeps no focused card', () => {
    const { result, rerender } = hook();
    scrollTo(300);
    expect(result.current).toEqual({ point: 900, focus: {} });
    rerender({ reason: 'a comment' });
    expect(result.current).toEqual({ point: 900 });
    scrollTo(400);
    rerender({ reason: 'another' });
    expect(result.current).toEqual({ point: 1000 });
  });

  it('keeps the way up while the threads are out of sight, as on an older version', () => {
    const { result, rerender } = hook();
    scrollTo(3000);
    scrollTo(2000);
    rerender({ on: false });
    scrollTo(500);
    expect(result.current.point).toBe(2300);
    rerender({ on: true });
    expect(result.current.point).toBe(800);
  });

  it('tells the card or the circle that held the focus as scrolling moved it', () => {
    document.body.innerHTML = '<aside class="threads-column"><article data-thread="t7"><button></button></article><div class="circle-preview" data-threads="t8 t9"><button></button></div></aside>';
    const [card, circle] = document.querySelectorAll('button');
    const { result } = hook();
    card.focus();
    scrollTo(300);
    expect(result.current.focus).toEqual({ card: 't7' });
    circle.focus();
    scrollTo(600);
    expect(result.current.focus).toEqual({ circle: ['t8', 't9'] });
  });

  describe('with the mouse on a passage', () => {
    const rested = { key: 't7', top: 120.4, hidden: true };

    it('is that passage when its card is hidden, and stays so as the card shows and the mouse leaves, until a quarter of the window is scrolled', () => {
      const { result, rerender } = hook();
      scrollTo(100);
      rerender({ rested });
      expect(result.current).toEqual({ point: 120, level: 't7', focus: {} });
      const chosen = result.current;
      rerender({ rested: { ...rested, hidden: false } });
      rerender({});
      scrollTo(324);
      expect(result.current).toBe(chosen);
      scrollTo(325);
      expect(result.current).toEqual({ point: 925, focus: {} });
    });

    it('is the next hidden one’s, and stays with a card in view', () => {
      const { result, rerender } = hook({ rested });
      rerender({ rested: { key: 't8', top: 300, hidden: false } });
      expect(result.current.level).toBe('t7');
      rerender({ rested: { key: 't9', top: 400, hidden: true } });
      expect(result.current).toMatchObject({ point: 400, level: 't9' });
    });

    it('is ahead of the owner again on what else lays the column out, but follows the passage while the mouse is on it', () => {
      const { result, rerender } = hook({ rested });
      rerender({ rested: { ...rested, top: 200, hidden: false }, reason: 'moved' });
      expect(result.current).toEqual({ point: 200, level: 't7' });
      rerender({ reason: 'moved' });
      expect(result.current.level).toBe('t7');
      rerender({ reason: 'a comment' });
      expect(result.current).toEqual({ point: 600 });
    });

    it('is the top of the window’s uncovered part for a passage that starts above it, also as something else lays the column out', () => {
      const bar = document.createElement('div');
      bar.dataset.covers = 'top';
      bar.style.position = 'fixed';
      bar.getBoundingClientRect = () => new DOMRect(0, 0, 100, 50);
      document.body.append(bar);
      const { result, rerender } = hook();
      scrollTo(200);
      rerender({ rested });
      expect(result.current).toMatchObject({ point: 250, level: 't7' });
      rerender({ rested: { ...rested, hidden: false }, reason: 'a comment' });
      expect(result.current).toEqual({ point: 250, level: 't7' });
    });

    it('is the open thread’s whatever the mouse is on, and lets go of the one it was on', () => {
      const { result, rerender } = hook({ rested });
      rerender({ rested, lead: { top: 50 }, reason: 'opened' });
      expect(result.current).toEqual({ point: 50 });
      rerender({ rested: { key: 't8', top: 300, hidden: true }, lead: {}, reason: 'opened' });
      expect(result.current).toEqual({ point: 50 });
    });

    it('tells what held the focus as it moved', () => {
      document.body.innerHTML = '<aside class="threads-column"><article data-thread="t8"><button></button></article></aside>';
      document.querySelector('button')!.focus();
      const { result } = hook({ rested });
      expect(result.current.focus).toEqual({ card: 't8' });
    });
  });
});
