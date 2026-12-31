import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useHeldSet } from './heldSet';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
});

afterEach(() => {
  vi.useRealTimers();
});

const frames = (n: number) => act(() => vi.advanceTimersByTime(16 * n));

describe('the cards collapsed in the column', () => {
  const hook = (now: string[], reason: string) => ({ now: new Set(now), reason });
  const held = (initial: { now: Set<string>; reason: string }) => renderHook(({ now, reason }) => [...useHeldSet(() => now, reason)], { initialProps: initial });

  it('follow the cards’ heights while they settle after a change, then hold until the next one', () => {
    const { result, rerender } = held(hook([], 'opened t7'));
    // The opened card measured its height.
    rerender(hook(['t8'], 'opened t7'));
    expect(result.current).toEqual(['t8']);

    frames(2);
    // The owner types: the open card grows, which would collapse another one.
    rerender(hook(['t8', 't9'], 'opened t7'));
    expect(result.current).toEqual(['t8']);

    rerender(hook(['t8', 't9'], 'opened t8'));
    expect(result.current).toEqual(['t8', 't9']);
  });
});
