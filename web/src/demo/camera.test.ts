import { describe, expect, it } from 'vitest';

import { frameTransform, fromDemo, parseFromDemo, parseToDemo, toDemo } from './camera';

const RECT = { left: 100, top: 50, width: 200, height: 40 };

describe('parseFromDemo', () => {
  it('takes a camera move, with a zoom or without', () => {
    expect(parseFromDemo({ kind: 'camera', rect: RECT, ms: 500 })).toEqual({ kind: 'camera', rect: RECT, ms: 500 });
    expect(parseFromDemo({ kind: 'camera', rect: { ...RECT, extra: 1 }, zoom: 2, ms: 0, extra: 'x' })).toEqual({ kind: 'camera', rect: RECT, zoom: 2, ms: 0 });
  });

  it('takes that the demo waits on its first frame, and that a round ended', () => {
    expect(parseFromDemo({ kind: 'ready' })).toEqual({ kind: 'ready' });
    expect(parseFromDemo({ kind: 'ended', extra: 'x' })).toEqual({ kind: 'ended' });
  });

  it.each([
    ['not an object', 'camera'],
    ['null', null],
    ['an array', [RECT]],
    ['the landing page’s play', { kind: 'play', rect: RECT, ms: 500 }],
    ['another kind', { kind: 'select', rect: RECT, ms: 500 }],
    ['no rect', { kind: 'camera', ms: 500 }],
    ['a rect field not a number', { kind: 'camera', rect: { ...RECT, left: '100' }, ms: 500 }],
    ['a rect field missing', { kind: 'camera', rect: { left: 0, top: 0, width: 10 }, ms: 500 }],
    ['a negative width', { kind: 'camera', rect: { ...RECT, width: -1 }, ms: 500 }],
    ['an infinite top', { kind: 'camera', rect: { ...RECT, top: Infinity }, ms: 500 }],
    ['a NaN height', { kind: 'camera', rect: { ...RECT, height: NaN }, ms: 500 }],
    ['a huge left', { kind: 'camera', rect: { ...RECT, left: 1e9 }, ms: 500 }],
    ['no duration', { kind: 'camera', rect: RECT }],
    ['a negative duration', { kind: 'camera', rect: RECT, ms: -1 }],
    ['a duration far too long', { kind: 'camera', rect: RECT, ms: 1e9 }],
    ['a zoom below 1', { kind: 'camera', rect: RECT, zoom: 0.5, ms: 500 }],
    ['a zoom above 2.5', { kind: 'camera', rect: RECT, zoom: 3, ms: 500 }],
    ['a zoom not a number', { kind: 'camera', rect: RECT, zoom: '2', ms: 500 }],
  ])('drops %s', (_, data) => {
    expect(parseFromDemo(data)).toBeUndefined();
  });
});

describe('fromDemo', () => {
  const frame = () => {
    const f = document.createElement('iframe');
    document.body.append(f);
    return f;
  };
  const move = { kind: 'camera', rect: RECT, ms: 500 };

  it('takes a move the demo’s frame posts from the page’s origin', () => {
    const f = frame();
    const e = new MessageEvent('message', { data: move, source: f.contentWindow, origin: window.location.origin });
    expect(fromDemo(e, f)).toEqual(move);
  });

  it('drops a move from another window', () => {
    const [f, other] = [frame(), frame()];
    expect(fromDemo(new MessageEvent('message', { data: move, source: other.contentWindow, origin: window.location.origin }), f)).toBeUndefined();
    expect(fromDemo(new MessageEvent('message', { data: move, source: window, origin: window.location.origin }), f)).toBeUndefined();
    expect(fromDemo(new MessageEvent('message', { data: move, origin: window.location.origin }), f)).toBeUndefined();
  });

  it('drops a move from another origin', () => {
    const f = frame();
    expect(fromDemo(new MessageEvent('message', { data: move, source: f.contentWindow, origin: 'https://elsewhere.example' }), f)).toBeUndefined();
    expect(fromDemo(new MessageEvent('message', { data: move, source: f.contentWindow, origin: 'null' }), f)).toBeUndefined();
  });

  it('drops what doesn’t parse from the demo’s frame', () => {
    const f = frame();
    expect(fromDemo(new MessageEvent('message', { data: { kind: 'camera' }, source: f.contentWindow, origin: window.location.origin }), f)).toBeUndefined();
  });
});

describe('parseToDemo', () => {
  it('takes play', () => {
    expect(parseToDemo({ kind: 'play', extra: 'x' })).toEqual({ kind: 'play' });
  });

  it.each([
    ['not an object', 'play'],
    ['null', null],
    ['an array', [{ kind: 'play' }]],
    ['the demo’s ended', { kind: 'ended' }],
    ['a camera move', { kind: 'camera', rect: RECT, ms: 500 }],
  ])('drops %s', (_, data) => {
    expect(parseToDemo(data)).toBeUndefined();
  });
});

describe('toDemo', () => {
  // In the test's window, which has no page framing it, the parent is the window itself.
  const play = { kind: 'play' };

  it('takes play from the parent, of the demo’s origin', () => {
    expect(toDemo(new MessageEvent('message', { data: play, source: window.parent, origin: window.location.origin }))).toEqual(play);
  });

  it('drops play from another window or origin, and what doesn’t parse', () => {
    const f = document.createElement('iframe');
    document.body.append(f);
    expect(toDemo(new MessageEvent('message', { data: play, source: f.contentWindow, origin: window.location.origin }))).toBeUndefined();
    expect(toDemo(new MessageEvent('message', { data: play, origin: window.location.origin }))).toBeUndefined();
    expect(toDemo(new MessageEvent('message', { data: play, source: window.parent, origin: 'https://elsewhere.example' }))).toBeUndefined();
    expect(toDemo(new MessageEvent('message', { data: { kind: 'plays' }, source: window.parent, origin: window.location.origin }))).toBeUndefined();
  });
});

describe('frameTransform', () => {
  // Half the demo's size: the fit-to-slot scale is 0.5.
  const slot = { width: 600, height: 380 };

  it('fits the whole demo to the slot without a target', () => {
    expect(frameTransform(slot)).toEqual({ scale: 0.5, x: 0, y: 0 });
  });

  it('fits the whole page as a target the same way', () => {
    expect(frameTransform(slot, { rect: { left: 0, top: 0, width: 1200, height: 760 } })).toEqual({ scale: 0.5, x: 0, y: 0 });
  });

  it('centres the target at its zoom', () => {
    // At 2 × 0.5, the target's centre (600, 380) goes to the slot's (300, 190).
    expect(frameTransform(slot, { rect: { left: 500, top: 330, width: 200, height: 100 }, zoom: 2 })).toEqual({ scale: 1, x: -300, y: -190 });
  });

  it('without a zoom, fills two thirds of the slot’s width or height, whichever binds first', () => {
    // Width binds: 2/3 × 1200 / 400 = 2.
    expect(frameTransform(slot, { rect: { left: 400, top: 360, width: 400, height: 40 } }).scale).toBeCloseTo(1);
    // Height binds: 2/3 × 760 / 380 = 4/3.
    expect(frameTransform(slot, { rect: { left: 550, top: 190, width: 100, height: 380 } }).scale).toBeCloseTo(2 / 3);
  });

  it('without a zoom, zooms between 1× and 2.5×', () => {
    expect(frameTransform(slot, { rect: { left: 590, top: 370, width: 20, height: 20 } }).scale).toBeCloseTo(1.25);
    expect(frameTransform(slot, { rect: { left: 0, top: 0, width: 1100, height: 700 } }).scale).toBeCloseTo(0.5);
  });

  it('lowers the zoom as far as the target needs to fit in the slot, but never below 1×', () => {
    // 1200 / 800 = 1.5.
    expect(frameTransform(slot, { rect: { left: 200, top: 300, width: 800, height: 100 }, zoom: 2.5 }).scale).toBeCloseTo(0.75);
    expect(frameTransform(slot, { rect: { left: 0, top: 0, width: 1200, height: 760 }, zoom: 2 }).scale).toBeCloseTo(0.5);
  });

  it('pans by whole pixels, within the demo’s edges, so the whole page in a slot a fraction of a pixel short isn’t panned', () => {
    // 1166 wide and 738 high, where the demo fits 738.47 high: the page's centre is 0.23 px below the slot's.
    const short = { width: 1166, height: 738 };
    expect(frameTransform(short, { rect: { left: 0, top: 0, width: 1200, height: 760 } })).toEqual({ scale: 1166 / 1200, x: 0, y: 0 });
    // Centred, it would be at −300.6.
    expect(frameTransform(slot, { rect: { left: 500.6, top: 330, width: 200, height: 100 }, zoom: 2 }).x).toBe(-300);
  });

  it('never pans past the demo’s edges, so the frame covers the slot', () => {
    // At the top left corner, and at the bottom right one: 600 − 1200 × 1 and 380 − 760 × 1.
    expect(frameTransform(slot, { rect: { left: 0, top: 0, width: 10, height: 10 }, zoom: 2 })).toEqual({ scale: 1, x: 0, y: 0 });
    expect(frameTransform(slot, { rect: { left: 1190, top: 750, width: 10, height: 10 }, zoom: 2 })).toEqual({ scale: 1, x: -600, y: -380 });
  });
});
