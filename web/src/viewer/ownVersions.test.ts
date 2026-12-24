import { describe, expect, it } from 'vitest';

import { arrived, carried, isOwn, ownCount, ownVersions, saveEnded, saveStarted, seenNow, shown, type OwnVersions } from './ownVersions';

const v = (number: bigint, content: string) => ({ number, content });

describe('carried', () => {
  it.each([
    ['the owner was up to date: what they saw is the latest', 'A\nB\n', 'A\nB\n', 'A\nB2\n', 'A\nB2\n'],
    ['the agent changed another line: the owner’s change is carried, the agent’s stays out', 'A\nB\nC\n', 'A2\nB\nC\n', 'A2\nB\nC2\n', 'A\nB\nC2\n'],
    ['the owner added lines', 'A\nB\n', 'A\nB\nX\n', 'A\nB\nX\nN\n', 'A\nB\nN\n'],
    ['the owner removed a line', 'A\nB\nC\n', 'A2\nB\nC\n', 'A2\nC\n', 'A\nC\n'],
    ['the owner changed the line the agent did: it stays out, part of the agent’s', 'A\nB\n', 'A\nB2\n', 'A\nB3\n', 'A\nB\n'],
    ['the owner changed lines on either side of the agent’s', 'A\nB\nC\n', 'A\nB2\nC\n', 'A3\nB2\nC3\n', 'A3\nB\nC3\n'],
  ])('%s', (_, seen, before, after, want) => {
    expect(carried(seen, before, after)).toBe(want);
  });
});

describe('own versions', () => {
  // Last shown v1; the agent's v2 changed the first line; the owner's save makes v3, changing the last.
  const v1 = v(1n, 'A\nB\n');
  const v2 = v(2n, 'A2\nB\n');
  const v3 = v(3n, 'A2\nB3\n');
  const atV2 = () => arrived(arrived(ownVersions(v1), v1), v2);

  const check = (o: OwnVersions) => {
    expect(seenNow(o)).toBe('A\nB3\n');
    expect(ownCount(o)).toBe(1);
    expect(isOwn(o, 3n)).toBe(true);
    expect(isOwn(o, 2n)).toBe(false);
  };

  it('counts the save’s version as the owner’s when it arrives before the reply, and while it waits', () => {
    let o = arrived(saveStarted(atV2()), v3);
    // Before the reply, the version that came while saving counts as the owner's.
    check(o);
    o = saveEnded(o, 3n);
    check(o);
    expect(o.held).toEqual([]);
  });

  it('counts the save’s version as the owner’s when the reply comes first', () => {
    let o = saveEnded(saveStarted(atV2()), 3n);
    expect(o.expected).toEqual([3n]);
    expect(ownCount(o)).toBe(0);
    o = arrived(o, v3);
    check(o);
    expect(o.expected).toEqual([]);
  });

  it('counts a version the agent made while the save was under way as the agent’s once the reply says which was the save’s', () => {
    const v4 = v(4n, 'A2\nB3\nC\n');
    let o = arrived(arrived(saveStarted(atV2()), v3), v(4n, v4.content));
    expect(ownCount(o)).toBe(2);
    o = saveEnded(o, 3n);
    expect(ownCount(o)).toBe(1);
    expect(isOwn(o, 4n)).toBe(false);
    expect(seenNow(o)).toBe('A\nB3\n');
  });

  it('counts nothing as the owner’s when the save was refused or failed', () => {
    const o = saveEnded(arrived(saveStarted(atV2()), v3));
    expect(ownCount(o)).toBe(0);
    expect(seenNow(o)).toBe('A\nB\n');
  });

  it('starts again from the version last shown once it changes', () => {
    const o = shown(saveEnded(arrived(saveStarted(atV2()), v3), 3n), v3);
    expect(o).toMatchObject({ from: 3n, seen: v3.content, own: [] });
    expect(ownCount(o)).toBe(0);
  });

  // The agent's v2 and the owner's v3 come folded into v3, to a page at v1.
  it.each([
    ['the reply first', (o: OwnVersions) => arrived(saveEnded(saveStarted(o), 3n), v3)],
    ['the version first', (o: OwnVersions) => saveEnded(arrived(saveStarted(o), v3), 3n)],
    ['while the save is under way', (o: OwnVersions) => arrived(saveStarted(o), v3)],
  ])('counts a version that came with a skipped one folded in as the agent’s, %s', (_, step) => {
    const o = step(arrived(ownVersions(v1), v1));
    expect(seenNow(o)).toBe(v1.content);
    expect(ownCount(o)).toBe(0);
    expect(isOwn(o, 3n)).toBe(false);
  });

  // The agent's v2, then the owner's save makes v5.
  it.each([
    ['another file’s versions alone count as the owner’s', [3n, 4n], 1],
    ['another file’s version and a skipped one count as the agent’s', [4n], 0],
    ['a skipped version and another file’s count as the agent’s', [3n], 0],
  ])('that come after %s', (_, others, own) => {
    const v5 = v(5n, v3.content);
    const o = saveEnded(arrived(saveStarted(atV2()), v5, (n) => others.includes(n)), 5n);
    expect(ownCount(o)).toBe(own);
    expect(isOwn(o, 5n)).toBe(own === 1);
    expect(seenNow(o)).toBe(own ? 'A\nB3\n' : v1.content);
  });

  it('leaves alone a version older than the latest, and any before there is a version last shown', () => {
    const o = atV2();
    expect(arrived(o, v1)).toBe(o);
    const none = arrived(arrived(saveStarted(ownVersions()), v1), v2);
    expect(ownCount(saveEnded(none, 2n))).toBe(0);
  });
});
