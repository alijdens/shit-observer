import { describe, expect, it } from 'vitest';

import { heldScrolled, keptMessage, layHeld, opensAt, type HeldPlace } from './heldPlace';

describe('the message that stays as those hidden after the first show', () => {
  const view = { top: 100, bottom: 600 };
  const at = (top: number, bottom: number) => ({ top, bottom });

  it.each([
    ['the first', 'first', [at(120, 200), at(230, 300), at(300, 400)], 0],
    ['the topmost in view of those below', 'below', [at(-300, -200), at(-170, 100.5), at(100.5, 400), at(400, 700)], 2],
    ['one partly in view', 'below', [at(-300, -200), at(-170, 150), at(150, 400)], 1],
    ['one below when the first is above the view', 'first', [at(20, 100.5), at(130, 400)], 1],
    ['the first when those below are under the view', 'below', [at(120, 580), at(610, 700)], 0],
    ['none with none in view', 'below', [at(-300, -200), at(-170, 90)], undefined],
  ] as const)('is %s', (_, side, messages, kept) => expect(keptMessage(side, [...messages], view)).toBe(kept));
});

// The box of the open card as a browser scrolls it, in a window whose uncovered part goes from 50 to 650.
class Box {
  view = { top: 50, bottom: 650 };
  // The box's own height, which laying it out sets.
  span = 600;
  place: HeldPlace;
  scroll = 0;
  above = 0;
  below = 0;
  whole = false;
  hidden = false;

  constructor(
    card: number,
    public height: number,
  ) {
    this.place = { card, pinned: card };
    this.lay();
  }

  get end() {
    return Math.max(0, this.above + this.height + this.below - this.span);
  }

  // The card's top and bottom in the window.
  get top() {
    return this.view.top + this.above - this.scroll;
  }

  get bottom() {
    return this.top + this.height;
  }

  lay(added = 0, settled = true) {
    if (this.hidden) return;
    const seen = { view: this.view, height: this.height, bar: 40, added, scroll: this.scroll };
    const { above, below, scroll, whole } = layHeld(this.place, seen, settled);
    Object.assign(this, { above, below, whole, span: this.view.bottom - this.view.top });
    this.scroll = Math.min(scroll ?? this.scroll, this.end);
    heldScrolled(this.place, this.scroll);
  }

  // Scrolls it, down or up, without the scroll having ended.
  scrolling(by: number) {
    this.scroll = Math.max(0, Math.min(this.end, this.scroll + by));
    heldScrolled(this.place, this.scroll);
  }

  scrolled(by: number) {
    this.scrolling(by);
    this.lay();
  }

  resized(height: number, added = 0) {
    this.height = height;
    this.lay(added);
  }

  covered(top: number) {
    this.view = { ...this.view, top };
    this.lay();
  }

  hide() {
    this.hidden = true;
    delete this.place.laid;
    // As a browser does to a box it doesn't draw.
    this.scroll = 0;
  }

  show(added = 0) {
    this.hidden = false;
    this.lay(added);
  }
}

describe('a card that opens', () => {
  const view = { top: 50, bottom: 650 };

  it.each([
    ['level with its passage', 200, 300, 200],
    ['at the window’s top when its passage starts above that', -400, 300, 62],
    ['higher by the least that shows it whole', 500, 300, 338],
    ['filling the window when it is taller', 250, 2000, 62],
    ['with its room above and below even when it hardly fits', 250, 590, 55],
  ])('is %s', (_, passage, height, top) => expect(opensAt(passage, height, view)).toBe(top));
});

describe('the open card', () => {
  it('stays where it opened, with its top in the window or above it', () => {
    expect(new Box(300, 200)).toMatchObject({ top: 300, whole: true, end: 0 });
    expect(new Box(300, 2000)).toMatchObject({ top: 300, whole: false });
    expect(new Box(-500, 2000)).toMatchObject({ top: -500, whole: false });
    expect(new Box(-60, 300)).toMatchObject({ top: -60, whole: false });
  });

  it('taller than the window rises, scrolled down, until its top is out of it, shows its end at the last, and comes back down to where it was', () => {
    const box = new Box(400, 2000);
    box.scrolled(200);
    expect(box.top).toBe(200);
    box.scrolled(150);
    expect(box.top).toBe(50);
    box.scrolled(5000);
    expect(box.bottom).toBe(650 - 12);
    box.scrolled(-5000);
    expect(box.top).toBe(400);
  });

  it('that fits the window stays where it rose to, whole or not', () => {
    const box = new Box(400, 500);
    box.scrolled(60);
    expect(box).toMatchObject({ top: 340, scroll: 0, whole: false });
    box.scrolled(500);
    expect(box).toMatchObject({ bottom: 638, whole: true, end: 0 });
  });

  it.each([590, 600])('%d px tall, about as tall as the window, scrolls to where it shows whole', (height) => {
    const box = new Box(400, height);
    box.scrolled(5000);
    expect(box).toMatchObject({ whole: true, end: 0 });
  });

  it('is left alone while it is being scrolled', () => {
    const box = new Box(400, 500);
    box.scrolling(60);
    box.lay(0, false);
    expect(box).toMatchObject({ top: 340, scroll: 60 });
    // Growing meanwhile, as a reply is typed.
    box.height = 560;
    box.lay(0, false);
    expect(box).toMatchObject({ top: 340, scroll: 60 });
  });

  it.each([
    ['shows whole in the middle of the window', 300, 200],
    ['shows whole at its top', 55, 200],
    ['is scrolled past its top', -300, 2000],
    ['is at the end of its text', -1350, 2000],
  ])('that %s keeps its lines at their height as a note is added above them and taken', (_, top, height) => {
    const box = new Box(top, height);
    box.resized(height + 30, 30);
    expect(box.top).toBe(top - 30);
    box.resized(height, -30);
    expect(box.top).toBe(top);
  });

  it.each([
    ['shows whole at the window’s top', 60, 200],
    ['is taller than the window', 60, 2000],
    ['is scrolled past its top', -300, 2000],
  ])('that %s keeps its lines at their height as a notice covers the window’s top and goes', (_, top, height) => {
    const box = new Box(top, height);
    box.covered(110);
    expect(box.top).toBe(top);
    // The lines it covers are a scroll away.
    expect(box.scroll).toBeGreaterThan(0);
    box.covered(50);
    expect(box.top).toBe(top);
  });

  it('scrolled back to its start under a notice stays there as the notice goes', () => {
    const box = new Box(60, 2000);
    box.covered(110);
    box.scrolled(-5000);
    const { top } = box;
    expect(top).toBeGreaterThanOrEqual(110);
    box.covered(50);
    expect(box.top).toBe(top);
  });

  it.each([
    ['fits', -300, 900, 500, 562],
    ['has little left to show', -700, 1400, 800, 638],
    ['is still taller than the window', -1300, 2000, 1800, 638],
  ])('that gets shorter below its lines, so that it %s, keeps them at their height, and what is below it is empty until it is scrolled back', (_, top, height, less, bottom) => {
    const box = new Box(top, height);
    box.scrolled(0);
    box.resized(less);
    expect(box.top).toBe(top);
    // No further down, and up as far as it goes.
    box.scrolled(5000);
    expect(box.top).toBe(top);
    box.scrolled(-100);
    expect(box.top).toBe(top + 100);
    box.scrolled(-5000);
    expect(box.top).toBeGreaterThanOrEqual(50);
    box.scrolled(5000);
    expect(box.bottom).toBe(bottom);
  });

  it('that gets shorter with room above it uses that room up first, with nothing to scroll once it shows whole', () => {
    const box = new Box(400, 2000);
    box.scrolled(300);
    box.resized(300);
    expect(box).toMatchObject({ top: 100, whole: true, end: 0 });
  });

  it.each([
    ['still taller than the window, shows its end', 1000, { bottom: 638 }],
    ['that then fits it, shows whole at its top', 300, { top: 62, whole: true }],
  ])('that gets so short that none of it would show, %s', (_, height, at) => {
    const box = new Box(-1300, 2000);
    box.resized(height);
    expect(box).toMatchObject(at);
  });

  it.each([
    ['whole, with room below it', 100, 200, 100],
    ['whole, to its end', 300, 200, 138],
    ['whole, as far as the window’s top', 100, 500, 62],
    ['from its start, filling the window', 62, 2000, 62],
    ['from its middle', -500, 2000, -500],
  ])('that showed %s, is lifted by a window that gets shorter by the least that keeps showing that', (_, top, height, now) => {
    const box = new Box(top, height);
    box.view = { top: 50, bottom: 350 };
    box.lay();
    expect(box.top).toBe(now);
  });

  it('lifted by a window that gets shorter stays there as it gets taller', () => {
    const box = new Box(500, 2000);
    box.view = { top: 50, bottom: 350 };
    box.lay();
    expect(box.top).toBe(200);
    const { top } = box;
    // Scrolled down and all the way back too.
    box.scrolled(80);
    box.scrolled(-5000);
    expect(box.top).toBe(top);
    box.view = { top: 50, bottom: 650 };
    box.lay();
    expect(box.top).toBe(top);
  });

  it.each([
    ['taller than the window, scrolled', 400, 2000, 700],
    ['that rose until it showed whole', 400, 500, 500],
    ['opened with its top out of the window', -500, 2000, 0],
  ])('%s is where it was once hidden and shown again, and goes on from there', (_, top, height, by) => {
    const box = new Box(top, height);
    box.scrolled(by);
    const was = { top: box.top, scroll: box.scroll, whole: box.whole };
    box.hide();
    box.show();
    expect(box).toMatchObject(was);
    // The agent's note came meanwhile.
    box.hide();
    box.height += 30;
    box.show(30);
    expect(box.top).toBe(was.top - 30);
    box.scrolled(-5000);
    expect(box.top).toBeLessThanOrEqual(Math.max(top, 62));
  });
});
