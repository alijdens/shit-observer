import { describe, expect, test } from 'vitest';

import { COMMAND, frameAt, JOKE, nextChange, ROUND, STILL } from './homeDemoTimeline';

const desktop = { touch: false, idleAfterMs: 60_000 };
const phone = { touch: true, idleAfterMs: 60_000 };
const JOKE_LENGTH = JOKE.join('').length;

describe('a round', () => {
  test('types the command, a character every 60ms from 0.7s, and enters it at 2.5s', () => {
    expect(frameAt(0, desktop)).toMatchObject({ typed: 0, entered: false, work: null, link: false });
    const half = Math.floor(COMMAND.length / 2);
    expect(frameAt(ROUND.typeFrom + half * ROUND.typeEvery, desktop)).toMatchObject({ typed: half, entered: false });
    expect(frameAt(2400, desktop)).toMatchObject({ typed: COMMAND.length, entered: false });
    expect(frameAt(2500, desktop)).toMatchObject({ typed: COMMAND.length, entered: true, work: 'thinking' });
  });

  test('works, shimmering, then prints the link', () => {
    expect(frameAt(3000, desktop)).toMatchObject({ work: 'thinking', reply: false });
    expect(frameAt(4000, desktop)).toMatchObject({ work: 'running', reply: false });
    expect(frameAt(4500, desktop)).toMatchObject({ work: 'ran', reply: true, link: false });
    expect(frameAt(4700, desktop)).toMatchObject({ link: true, clicked: false, pointer: null });
  });

  test('on a desktop a pointer glides onto the link and presses it, leaving the link tinted', () => {
    expect(frameAt(5000, desktop)).toMatchObject({ pointer: 'gliding', mark: null });
    expect(frameAt(6100, desktop)).toMatchObject({ pointer: 'gliding', mark: null, clicked: false });
    expect(frameAt(6200, desktop)).toMatchObject({ pointer: 'pressed', mark: 'pressed', clicked: true });
    expect(frameAt(6500, desktop)).toMatchObject({ pointer: 'leaving', mark: 'lifted', clicked: true });
    expect(frameAt(6700, desktop)).toMatchObject({ pointer: null, mark: null, clicked: true });
  });

  test('on a phone a finger’s mark shows over the link from 5.7s, and no pointer', () => {
    expect(frameAt(5500, phone)).toMatchObject({ pointer: null, mark: null });
    expect(frameAt(5700, phone)).toMatchObject({ pointer: null, mark: 'over', clicked: false });
    expect(frameAt(6200, phone)).toMatchObject({ pointer: null, mark: 'pressed', clicked: true });
  });

  test('holds the clicked link, fades at 11.4s, and starts again from an empty prompt at 12s', () => {
    expect(frameAt(11_000, desktop)).toMatchObject({ clicked: true, fading: false, joke: null });
    expect(frameAt(11_400, desktop)).toMatchObject({ clicked: true, fading: true });
    expect(frameAt(12_000, desktop)).toEqual(frameAt(0, desktop));
    expect(frameAt(24_000 + 4700, desktop)).toEqual(frameAt(4700, desktop));
  });
});

describe('the idle line', () => {
  // The rounds starting at 48s and 60s click at 54.2s and 66.2s: the second is the first past the minute.
  const jokeRound = 60_000;

  test('the rounds before the minute fade as usual', () => {
    expect(frameAt(48_000 + 11_400, desktop)).toMatchObject({ fading: true, joke: null });
  });

  test('the first round to click past it types the line in full, and stays so', () => {
    expect(frameAt(jokeRound + 6900, desktop)).toMatchObject({ joke: null });
    expect(frameAt(jokeRound + 7000, desktop)).toMatchObject({ joke: 1 });
    const full = frameAt(jokeRound + ROUND.jokeFrom + JOKE_LENGTH * ROUND.jokeEvery, desktop);
    expect(full).toMatchObject({ joke: JOKE_LENGTH, clicked: true, fading: false, pointer: null, mark: null, typed: COMMAND.length });
    expect(frameAt(jokeRound + 11_400, desktop)).toEqual(full);
    expect(frameAt(jokeRound + 2 * ROUND.length + 500, desktop)).toEqual(full);
    expect(nextChange(jokeRound + 11_000, desktop)).toBeNull();
  });

  test('on a phone too', () => {
    expect(frameAt(jokeRound + 3 * ROUND.length, phone)).toMatchObject({ joke: JOKE_LENGTH, fading: false });
  });
});

test('reduced motion’s still is the clicked link, with no pointer, mark or idle line', () => {
  expect(STILL).toEqual({
    typed: COMMAND.length,
    entered: true,
    work: 'ran',
    reply: true,
    link: true,
    clicked: true,
    pointer: null,
    mark: null,
    joke: null,
    fading: false,
  });
});

test('the next change is the next time the frame differs', () => {
  for (const options of [desktop, phone]) {
    let ms = 0;
    for (let next = nextChange(ms, options); next !== null; next = nextChange(ms, options)) {
      expect(frameAt(next - 1, options)).toEqual(frameAt(ms, options));
      expect(frameAt(next, options)).not.toEqual(frameAt(next - 1, options));
      ms = next;
    }
    expect(ms).toBe(60_000 + ROUND.jokeFrom + (JOKE_LENGTH - 1) * ROUND.jokeEvery);
  }
});
