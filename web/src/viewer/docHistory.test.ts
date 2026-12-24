import { act, renderHook, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { DocVersion } from '../api/reviews';
import { sharedDocNumbers, useDocHistory } from './docHistory';

const version = (number: bigint): DocVersion => ({ number, hash: `hash${number}`, recordedAt: new Date('2026-12-06T10:00:00Z'), content: `v${number}`, placements: [] });

describe('the versions compared', () => {
  it('are fetched once each, when the later answer comes before the page has reacted to the first', async () => {
    const answers = new Map<bigint, (v: DocVersion) => void>();
    const get = vi.fn((n: bigint) => new Promise<DocVersion>((resolve) => answers.set(n, resolve)));
    const versions = { list: async () => [], get };
    let bothIn!: () => void;
    const both = new Promise<void>((resolve) => (bothIn = resolve));
    const { result } = renderHook(() => {
      const h = useDocHistory('r1', version(3n), false, version(3n), () => {}, versions)!;
      // v2's answer comes as v1's is shown, before the effects of that render run.
      useLayoutEffect(() => {
        if (h.version(1n) !== undefined) answers.get(2n)!(version(2n));
        if (h.version(2n) !== undefined) bothIn();
      });
      return h;
    });
    act(() => result.current.setMode({ kind: 'compare', from: 1n, to: 2n }));
    expect(get.mock.calls).toEqual([[1n], [2n]]);

    // Outside act, as answers come on a live page, React runs a render's effects after the render.
    const actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    onTestFinished(() => void ((globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = actEnvironment));
    answers.get(1n)!(version(1n));
    await both;

    expect(get.mock.calls).toEqual([[1n], [2n]]);
  });
});

describe('whose the numbers are for the shared doc', () => {
  const file = (path: string, n?: bigint) => ({ path, threads: [], ...(n && { version: { number: n, hash: '', recordedAt: new Date(0) } }) });

  it('tells the other files’ it knows, and can’t tell the rest up to their latest', () => {
    const taken = sharedDocNumbers([file('a.md', 6n), file('b.md', 4n), file('gone.md')], new Set([2n]));
    expect([1n, 2n, 3n, 4n, 5n, 6n, 7n].map(taken)).toEqual(['unknown', 'other', 'unknown', 'other', 'unknown', 'other', 'this']);
  });

  it('tells its own versions that later ones replaced, whatever came after', () => {
    const taken = sharedDocNumbers([file('a.md', 4n)], undefined, new Set([2n]));
    expect([2n, 3n].map(taken)).toEqual(['this', 'unknown']);
  });

  it('are all its own without other files', () => {
    expect(sharedDocNumbers(undefined)(3n)).toBe('this');
  });
});

describe('the versions unseen', () => {
  const unknown = () => 'unknown' as const;
  const at = (number: bigint, content: string): DocVersion => ({ ...version(number), content });
  const never = () => new Promise<never>(() => {});

  it('are counted from their numbers, not from the passages changed', () => {
    const list = vi.fn(never);
    const { result } = renderHook(() => useDocHistory('r1', at(3n, 'a b c'), false, at(1n, 'x y z'), () => {}, { list, get: never }));
    expect(result.current!.unseen).toHaveLength(1);
    expect(result.current!.unseenVersions).toBe(2);
    expect(list).not.toHaveBeenCalled();
  });

  it('leave out the numbers known to be another file’s, unlisted', () => {
    const list = vi.fn(never);
    const { result } = renderHook(() =>
      useDocHistory('r1', at(4n, 'b'), false, at(1n, 'a'), () => {}, { list, get: never }, (n) => (n === 2n ? 'other' : 'this')),
    );
    expect(result.current!.unseenVersions).toBe(2);
    expect(list).not.toHaveBeenCalled();
  });

  it('leave out this device’s save that follows another file’s version', () => {
    const list = vi.fn(never);
    const markShown = vi.fn();
    const { result, rerender } = renderHook(
      ({ doc }) => useDocHistory('r1', doc, true, at(1n, 'A\nB\n'), markShown, { list, get: never }, (n) => (n === 3n ? 'other' : 'this')),
      { initialProps: { doc: at(2n, 'A2\nB\n') } },
    );
    act(() => result.current!.saveStarted());
    rerender({ doc: at(4n, 'A2\nB4\n') });
    act(() => result.current!.saveEnded(4n));
    expect(result.current!.isOwn(4n)).toBe(true);
    expect(result.current!.unseenVersions).toBe(1);
    expect(result.current!.unseen).toHaveLength(1);
    expect(list).not.toHaveBeenCalled();
  });

  it('are counted from their list for a file whose numbers skip the other files’, uncounted until listed', async () => {
    let answer!: (vs: DocVersion[]) => void;
    const list = vi.fn(() => new Promise<DocVersion[]>((resolve) => (answer = resolve)));
    const { result } = renderHook(() => useDocHistory('r1', at(9n, 'b'), false, at(4n, 'a'), () => {}, { list, get: never }, unknown));
    expect(result.current!.unseenVersions).toBeUndefined();
    expect(result.current!.counting).toBe(true);
    act(() => answer([at(4n, 'a'), at(7n, 'c'), at(9n, 'b')]));
    await waitFor(() => expect(result.current!.unseenVersions).toBe(2));
    expect(result.current!.counting).toBe(false);
  });

  it('stay uncounted, no longer waited for, when their list fails', async () => {
    const list = vi.fn(() => Promise.reject(new Error('offline')));
    const { result } = renderHook(() => useDocHistory('r1', at(9n, 'b'), false, at(4n, 'a'), () => {}, { list, get: never }, unknown));
    await waitFor(() => expect(result.current!.counting).toBe(false));
    expect(result.current!.unseenVersions).toBeUndefined();
  });

  it('are none, unlisted, when nothing changed since the version last shown', () => {
    const list = vi.fn(never);
    const { result } = renderHook(() => useDocHistory('r1', at(9n, 'a'), false, at(4n, 'a'), () => {}, { list, get: never }, unknown));
    expect(result.current!.unseenVersions).toBe(0);
    expect(list).not.toHaveBeenCalled();
  });
});
