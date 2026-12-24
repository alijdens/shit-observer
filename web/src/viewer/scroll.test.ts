import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { bringIntoView, partlyInView, scrollToPassage } from './scroll';

// jsdom lays nothing out: each element is where the test says.
function box(top: number, height: number, attrs: Record<string, string> = {}, style: Partial<CSSStyleDeclaration> = {}): HTMLElement {
  const el = document.createElement('div');
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  Object.assign(el.style, style);
  el.getBoundingClientRect = () => new DOMRect(0, top, 100, height);
  document.body.append(el);
  return el;
}

const passage = (top: number, height = 16) => [{ top, left: 0, width: 100, height }];

// Ends the smooth scrolls of the page a test started, which would otherwise end on their timer after it.
const scrollEnds = () => window.dispatchEvent(new Event('scrollend'));

describe('scrollToPassage', () => {
  let scrollTo: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    scrollTo = vi.fn();
    window.scrollTo = scrollTo as typeof window.scrollTo;
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
    Object.defineProperty(window, 'scrollY', { value: 1000, configurable: true });
  });
  afterEach(() => {
    document.body.replaceChildren();
    vi.useRealTimers();
    delete (window as { matchMedia?: unknown }).matchMedia;
  });

  // The page, scrolled by 1000, with the doc's area starting 100 above the window's top.
  const area = () => box(-100, 5000);
  const scrolled = () => scrollTo.mock.calls.map(([o]) => o as ScrollToOptions);

  it('leaves the page alone when all of the passage is in the window', () => {
    scrollToPassage(area(), passage(100));
    scrollToPassage(area(), [...passage(100), ...passage(984 - 16)]);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('scrolls a passage out of the window, above or below, a third of the way down it, smoothly', () => {
    scrollToPassage(area(), passage(2000));
    scrollToPassage(area(), passage(50));
    expect(scrolled()).toEqual([
      { top: 1000 + 1900 - 300, behavior: 'smooth' },
      { top: 1000 - 50 - 300, behavior: 'smooth' },
    ]);
    scrollEnds();
  });

  it('counts only what the browser shows above an on-screen keyboard, but all of the window under a pinch zoom', () => {
    const vv = { offsetTop: 100, height: 500, scale: 1 };
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    onTestFinished(() => void delete (window as { visualViewport?: unknown }).visualViewport);
    // From 750 to 766 in the window, under the keyboard below 600.
    scrollToPassage(area(), passage(850));
    Object.assign(vv, { offsetTop: 0, height: 450, scale: 2 });
    scrollToPassage(area(), passage(850));
    expect(scrolled()).toEqual([{ top: 1000 + (750 - (100 + 500 / 3)), behavior: 'smooth' }]);
    scrollEnds();
  });

  it('scrolls a passage partly out of the window, from its first rect to its last', () => {
    scrollToPassage(area(), [...passage(500), ...passage(1100)]);
    // 616 tall, so 284 down shows its end.
    expect(scrolled()).toEqual([{ top: 1000 + 400 - 284, behavior: 'smooth' }]);
    scrollEnds();
  });

  it('scrolls a passage taller than the window to its top, and one nearly as tall so its end shows', () => {
    scrollToPassage(area(), passage(2000, 1200));
    scrollToPassage(area(), passage(2000, 800));
    expect(scrolled()).toEqual([
      { top: 1000 + 1900, behavior: 'smooth' },
      { top: 1000 + 1900 - 100, behavior: 'smooth' },
    ]);
    scrollEnds();
  });

  it('scrolls nothing for a passage taller than the window already at its top, within the pixel the browser rounds to, and calls then at once', () => {
    const then = vi.fn();
    scrollToPassage(area(), passage(100.4, 1200), then);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(then).toHaveBeenCalledTimes(1);
  });

  it('never scrolls above the page’s top', () => {
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
    scrollToPassage(box(-20, 5000), passage(0));
    expect(scrolled()).toEqual([{ top: 0, behavior: 'smooth' }]);
    scrollEnds();
  });

  it('keeps the passage clear of a sticky bar at the top, as tall as it is where it sticks', () => {
    box(300, 50, { 'data-covers': 'top' }, { position: 'sticky', top: '10px' });
    scrollToPassage(area(), passage(150));
    // The 840 below the bar, from 60.
    expect(scrolled()).toEqual([{ top: 1000 + 50 - 60 - 280, behavior: 'smooth' }]);
    scrollEnds();
  });

  it('keeps the passage clear of a bar fixed at the top', () => {
    box(0, 90, { 'data-covers': 'top' }, { position: 'fixed' });
    scrollToPassage(area(), passage(150));
    expect(scrolled()).toEqual([{ top: 1000 + 50 - 90 - 270, behavior: 'smooth' }]);
    scrollEnds();
  });

  it('keeps the passage clear of what is fixed over the bottom, such as a sheet and the bottom bar', () => {
    box(450, 450, { 'data-covers': 'bottom' }, { position: 'fixed' });
    box(840, 60, { 'data-covers': 'bottom' }, { position: 'fixed' });
    scrollToPassage(area(), passage(600));
    // The 450 above the sheet.
    expect(scrolled()).toEqual([{ top: 1000 + 500 - 150, behavior: 'smooth' }]);
    scrollEnds();
  });

  it('ignores the bars that are hidden or, on this screen, not fixed or sticky', () => {
    box(0, 0, { 'data-covers': 'bottom' }, { position: 'fixed' });
    box(0, 50, { 'data-covers': 'top' });
    box(850, 50, { 'data-covers': 'bottom' });
    box(850, 50, { 'data-covers': 'bottom' }, { position: 'sticky' });
    scrollToPassage(area(), [...passage(100), ...passage(960)]);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('scrolls instantly when the browser asks for reduced motion', () => {
    const asked: string[] = [];
    window.matchMedia = (q: string) => (asked.push(q), { matches: q === '(prefers-reduced-motion: reduce)' }) as MediaQueryList;
    const then = vi.fn();
    scrollToPassage(area(), passage(2000), then);
    expect(scrolled()).toEqual([{ top: 1000 + 1900 - 300, behavior: 'instant' }]);
    expect(asked).toEqual(['(prefers-reduced-motion: reduce)']);
    expect(then).toHaveBeenCalledTimes(1);
  });

  it('calls then once, when the smooth scroll ends or a second after it started without ending', () => {
    vi.useFakeTimers();
    const ended = vi.fn();
    scrollToPassage(area(), passage(2000), ended);
    expect(ended).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('scrollend'));
    expect(ended).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(ended).toHaveBeenCalledTimes(1);

    const unended = vi.fn();
    scrollToPassage(area(), passage(2000), unended);
    vi.advanceTimersByTime(999);
    expect(unended).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(unended).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('scrollend'));
    expect(unended).toHaveBeenCalledTimes(1);
  });
});

describe('bringIntoView', () => {
  let scrollTo: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    scrollTo = vi.fn();
    window.scrollTo = scrollTo as typeof window.scrollTo;
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
    Object.defineProperty(window, 'scrollY', { value: 1000, configurable: true });
  });
  afterEach(() => {
    document.body.replaceChildren();
    vi.useRealTimers();
    delete (window as { matchMedia?: unknown }).matchMedia;
  });
  const scrolled = () => scrollTo.mock.calls.map(([o]) => o as ScrollToOptions);

  it('leaves the page alone when all of it is in the window’s uncovered part, calling then at once', () => {
    const then = vi.fn();
    bringIntoView(0, 900, undefined, then);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(then).toHaveBeenCalledTimes(1);
  });

  it('scrolls the least that shows its end above what covers the window’s bottom, smoothly', () => {
    box(840, 60, { 'data-covers': 'bottom' }, { position: 'fixed' });
    bringIntoView(700, 1000);
    expect(scrolled()).toEqual([{ top: 1000 + 1000 - 840, behavior: 'smooth' }]);
    scrollEnds();
  });

  it('scrolls to its top when it’s taller than the window’s uncovered part, or starts above it', () => {
    box(0, 50, { 'data-covers': 'top' }, { position: 'fixed' });
    bringIntoView(700, 1600);
    bringIntoView(20, 300);
    expect(scrolled()).toEqual([
      { top: 1000 + 700 - 50, behavior: 'smooth' },
      { top: 1000 + 20 - 50, behavior: 'smooth' },
    ]);
    scrollEnds();
  });

  it('scrolls a box instead of the page, below its sticky header, calling then once the box’s scroll ends', () => {
    const sheet = box(400, 500);
    Object.defineProperty(sheet, 'scrollTop', { value: 200 });
    const header = document.createElement('header');
    header.style.position = 'sticky';
    header.style.top = '0px';
    header.getBoundingClientRect = () => new DOMRect(0, 400, 100, 40);
    sheet.append(header);
    sheet.scrollTo = vi.fn() as typeof sheet.scrollTo;
    const then = vi.fn();

    bringIntoView(800, 1000, sheet, then);
    bringIntoView(420, 500, sheet);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(vi.mocked(sheet.scrollTo).mock.calls).toEqual([[{ top: 200 + 1000 - 900, behavior: 'smooth' }], [{ top: 200 + 420 - 440, behavior: 'smooth' }]]);
    window.dispatchEvent(new Event('scrollend'));
    expect(then).not.toHaveBeenCalled();
    sheet.dispatchEvent(new Event('scrollend'));
    expect(then).toHaveBeenCalledTimes(1);
  });

  it('scrolls instantly when the browser asks for reduced motion', () => {
    window.matchMedia = (q: string) => ({ matches: q === '(prefers-reduced-motion: reduce)' }) as MediaQueryList;
    const then = vi.fn();
    bringIntoView(700, 1000, undefined, then);
    expect(scrolled()).toEqual([{ top: 1000 + 100, behavior: 'instant' }]);
    expect(then).toHaveBeenCalledTimes(1);
  });
});

describe('partlyInView', () => {
  afterEach(() => document.body.replaceChildren());

  it('tells whether some of an element is in the window’s uncovered part', () => {
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
    box(0, 50, { 'data-covers': 'top' }, { position: 'fixed' });
    expect(partlyInView(box(800, 300))).toBe(true);
    expect(partlyInView(box(-200, 251))).toBe(true);
    expect(partlyInView(box(-200, 250))).toBe(false);
    expect(partlyInView(box(900, 100))).toBe(false);
    // Hidden, so not laid out.
    expect(partlyInView(box(0, 0))).toBe(false);
  });

  it('tells whether some of an element is in what a box shows', () => {
    const sheet = box(400, 500);
    expect(partlyInView(box(850, 100), sheet)).toBe(true);
    expect(partlyInView(box(200, 100), sheet)).toBe(false);
  });
});
