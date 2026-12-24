import { afterEach, describe, expect, it, vi } from 'vitest';

import { REMEMBERED_FOR_MS, rememberReview, takeReview } from './reviewToOpen';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

function at(ms: number) {
  vi.spyOn(Date, 'now').mockReturnValue(ms);
}

describe('the review to open once paired', () => {
  it('is the remembered review’s path on its instance, once', () => {
    rememberReview('i1', 'abc123');
    expect(takeReview('i1')).toBe('/i/i1/r/abc123');
    expect(takeReview('i1')).toBeUndefined();
  });

  it('is nothing on another instance, which forgets it too', () => {
    rememberReview('i1', 'abc123');
    expect(takeReview('i2')).toBeUndefined();
    expect(takeReview('i1')).toBeUndefined();
  });

  it('is the latest remembered review', () => {
    rememberReview('i1', 'abc123');
    rememberReview('i2', 'def456');
    expect(takeReview('i2')).toBe('/i/i2/r/def456');
  });

  it.each([
    ['up to the pairing offer’s lifetime', REMEMBERED_FOR_MS, '/i/i1/r/abc123'],
    ['not once older', REMEMBERED_FOR_MS + 1, undefined],
    ['not when remembered in the future', -1, undefined],
  ])('is remembered %s', (_, later, path) => {
    at(1_000_000);
    rememberReview('i1', 'abc123');
    at(1_000_000 + later);
    expect(takeReview('i1')).toBe(path);
  });

  it.each(['//evil.example', '../../pair', 'a/b', ''])('is never a path other than a review’s, so not of review %j', (review) => {
    rememberReview('i1', review);
    expect(takeReview('i1')).toBeUndefined();
  });

  it.each(['not json', '"i1"', '{"instance":"i1","review":"abc123"}'])('is nothing when what is stored is %s', (stored) => {
    localStorage.setItem('shit.review-to-open', stored);
    expect(takeReview('i1')).toBeUndefined();
  });
});
