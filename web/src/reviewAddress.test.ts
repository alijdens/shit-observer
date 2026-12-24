import { afterEach, beforeEach, expect, it } from 'vitest';

import { appPath } from './appPages';
import { fileParams, movePathsToFragment, placeOf, withPathsInFragment } from './reviewAddress';

it('puts a file in the fragment, after the query', () => {
  expect(placeOf({ file: 'docs/a b.md' }, { thread: '8' })).toBe('?thread=8#file=docs%2Fa+b.md');
  expect(placeOf({}, { thread: '8' })).toBe('?thread=8');
  expect(placeOf({})).toBe('');
});

it('reads a file from a fragment, and none from a link to a heading', () => {
  expect(fileParams('#from=docs%2Fa.md&link=b%2526.md%23c').get('link')).toBe('b%26.md#c');
  for (const heading of ['', '#steps', '#file', '#link', '#doc', '#file%3Dx']) expect([...fileParams(heading)], heading).toEqual([]);
});

it.each([
  ['?file=docs%2Fa.md', '#file=docs%2Fa.md'],
  ['?file=docs%2Fa.md&thread=8', '?thread=8#file=docs%2Fa.md'],
  ['?from=docs%2Fa.md&link=b.md%23c#steps', '#from=docs%2Fa.md&link=b.md%23c'],
  ['?doc=..%2Fa.md&comment=4', '?comment=4#doc=..%2Fa.md'],
  ['?file=old.md#file=new.md', '#file=new.md'],
  ['?thread=8#file=a.md', '?thread=8#file=a.md'],
  ['?changes', '?changes'],
  ['', ''],
])('moves the paths in the query of %j to the fragment', (place, moved) => {
  expect(withPathsInFragment(place)).toBe(moved);
});

const address = () => window.location.pathname + window.location.search + window.location.hash;
beforeEach(() => window.history.pushState(null, '', '/'));
afterEach(() => window.history.pushState(null, '', '/'));

it('moves the paths of a review’s address in its own entry, keeping its state', () => {
  const state = { usr: null, key: 'k', idx: 3 };
  window.history.pushState(state, '', appPath('/i/abc/r/r1?file=docs%2Fa.md&thread=8'));
  const { length } = window.history;
  movePathsToFragment();
  expect(address()).toBe(appPath('/i/abc/r/r1?thread=8#file=docs%2Fa.md'));
  expect(window.history.state).toEqual(state);
  expect(window.history.length).toBe(length);
});

it('leaves other pages’ addresses alone', () => {
  window.history.replaceState(null, '', appPath('/?from=icon'));
  movePathsToFragment();
  expect(address()).toBe(appPath('/?from=icon'));
});
