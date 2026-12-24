// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { before } from './release-version';

describe('a test that needs a release', () => {
  it.each([
    ['0.9.0', '0.10.0', true],
    ['0.4.9', '0.5.0', true],
    ['0.9.9', '1.0.0', true],
    ['0.5.0', '0.5.0', false],
    ['0.10.0', '0.9.0', false],
    ['1.0.0', '0.9.9', false],
    [undefined, '9.9.9', false],
  ])('with the shit of %s, needing %s, is skipped: %s', (underTest, needed, skipped) => {
    expect(before(underTest, needed)).toBe(skipped);
  });

  it.each(['0.5', 'v0.5.0', '0.5.0-rc1', ''])('needing %j throws, even with the tree’s shit', (needed) => {
    expect(() => before(undefined, needed)).toThrow("isn't a release version");
  });

  it('throws on a shit under test that isn’t a release', () => {
    expect(() => before('0.9', '0.5.0')).toThrow("isn't a release version");
  });
});
