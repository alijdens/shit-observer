import { describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION } from './channel/session';
import { moveToLine, takeMoveMark } from './lineMove';
import { at } from './lineMoveTesting';

const own = `/v/${PROTOCOL_VERSION}`;
const page = '/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG';

describe('a move to the instance’s line', () => {
  it('goes to the same path, query and fragment under the line', () => {
    const moves = at(`${own}${page}?thread=12#c3`);
    expect(moveToLine(PROTOCOL_VERSION - 1)).toBe(true);
    expect(moves).toHaveBeenCalledExactlyOnceWith(`/v/${PROTOCOL_VERSION - 1}${page}?thread=12#c3`);
  });

  it('marks where it went without the fragment, which may hold a pairing link’s secret', () => {
    at(`${own}/pair?review=PUBQAFNG#secret`);
    moveToLine(PROTOCOL_VERSION + 1);
    expect(Object.values({ ...sessionStorage })).toEqual([`/v/${PROTOCOL_VERSION + 1}/pair?review=PUBQAFNG`]);
  });

  it('takes a fragment the page took out of its address, and marks nothing of it', () => {
    const moves = at(`${own}/join`);
    expect(moveToLine(PROTOCOL_VERSION + 1, '#secret')).toBe(true);
    expect(moves).toHaveBeenCalledExactlyOnceWith(`/v/${PROTOCOL_VERSION + 1}/join#secret`);
    expect(Object.values({ ...sessionStorage })).toEqual([`/v/${PROTOCOL_VERSION + 1}/join`]);
  });

  it('isn’t made again by the page it opened', () => {
    const moves = at(`${own}${page}?thread=12`, true);
    expect(moveToLine(PROTOCOL_VERSION + 1)).toBe(false);
    expect(moves).not.toHaveBeenCalled();
  });

  it('is made by a page the mark doesn’t name, loaded since in the same tab', () => {
    const moves = at(`${own}/pair`);
    // A move to a page that never took its mark, as the relay's own page for a line it lacks doesn't.
    moveToLine(PROTOCOL_VERSION + 1);
    history.replaceState(null, '', `${own}${page}`);
    takeMoveMark();
    expect(moveToLine(PROTOCOL_VERSION + 1)).toBe(true);
    expect(moves).toHaveBeenLastCalledWith(`/v/${PROTOCOL_VERSION + 1}${page}`);
  });

  it('isn’t made to a line that isn’t one, or from a page outside its line', () => {
    const moves = at(`${own}${page}`);
    for (const line of [0, -1, 1.5, NaN]) expect(moveToLine(line)).toBe(false);
    history.replaceState(null, '', page);
    expect(moveToLine(PROTOCOL_VERSION + 1)).toBe(false);
    expect(moves).not.toHaveBeenCalled();
  });
});
