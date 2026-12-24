import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GLOW_MS, useResolvedGlow } from './resolvedGlow';
import type { ShownThread } from './threadsModel';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const thread = (id: number, resolved = false): ShownThread => ({
  key: `t${id}`,
  id: BigInt(id),
  kind: 'comment',
  quote: 'Spec',
  version: 1n,
  where: { kind: 'detached' },
  resolved: resolved ? { by: 'agent' } : undefined,
  comments: [],
  agentWorking: false,
});

function glowOf(threads: ShownThread[], live: boolean) {
  return renderHook(({ threads, live }) => useResolvedGlow(threads, live), { initialProps: { threads, live } });
}

describe('the Resolved count', () => {
  it('doesn’t glow for the threads resolved when the page opens', () => {
    expect(glowOf([thread(1, true)], true).result.current).toBeUndefined();
  });

  it('glows for a while when a thread is resolved live', () => {
    const h = glowOf([thread(1), thread(2)], true);
    h.rerender({ threads: [thread(1, true), thread(2)], live: true });
    expect(h.result.current).toBe(1);
    act(() => vi.advanceTimersByTime(GLOW_MS - 1));
    expect(h.result.current).toBe(1);
    act(() => vi.advanceTimersByTime(1));
    expect(h.result.current).toBeUndefined();
  });

  it('starts glowing again, for as long, on a second resolve during the glow', () => {
    const h = glowOf([thread(1), thread(2)], true);
    h.rerender({ threads: [thread(1, true), thread(2)], live: true });
    act(() => vi.advanceTimersByTime(GLOW_MS - 1));
    h.rerender({ threads: [thread(1, true), thread(2, true)], live: true });
    expect(h.result.current).toBe(2);
    act(() => vi.advanceTimersByTime(GLOW_MS - 1));
    expect(h.result.current).toBe(2);
    act(() => vi.advanceTimersByTime(1));
    expect(h.result.current).toBeUndefined();
  });

  it('doesn’t glow for a replayed resolve, a reopen or another change', () => {
    const h = glowOf([thread(1), thread(2, true)], true);
    h.rerender({ threads: [thread(1, true), thread(2, true)], live: false });
    h.rerender({ threads: [thread(1, true), thread(2)], live: true });
    h.rerender({ threads: [thread(1, true), thread(2), thread(3)], live: true });
    expect(h.result.current).toBeUndefined();
  });
});
