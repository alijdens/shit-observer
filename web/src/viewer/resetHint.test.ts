import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useResetHint } from './resetHint';

const PINNED = 'q3JxV0d8pR2kM4tY7wNc9A';
const OTHER = 'r3JxV0d8pR2kM4tY7wNc9A';

interface Props {
  offline: boolean;
  failures: number;
}

// The hint of a page pinned to PINNED whose origin answers what ask resolves to.
function hint(ask: () => Promise<string | undefined>, initial: Props) {
  return renderHook(({ offline, failures }: Props) => useResetHint(PINNED, offline, failures, ask), { initialProps: initial });
}

const settle = () => act(async () => {});

it("adds that shit was reset when the origin names another instance than the page's", async () => {
  const ask = vi.fn(async () => OTHER);
  const { result } = hint(ask, { offline: true, failures: 1 });
  await settle();
  expect(result.current).toBe('reset');
  expect(ask).toHaveBeenCalledTimes(1);
});

it.each([
  ["the page's own instance", PINNED],
  ['no instance (no answer, a page, as the relay gives)', undefined],
])('adds nothing when the origin names %s', async (_, answer) => {
  const { result } = hint(async () => answer, { offline: true, failures: 1 });
  await settle();
  expect(result.current).toBeUndefined();
});

it('asks nothing until the notice says offline', async () => {
  const ask = vi.fn(async () => OTHER);
  const { result } = hint(ask, { offline: false, failures: 3 });
  await settle();
  expect(ask).not.toHaveBeenCalled();
  expect(result.current).toBeUndefined();
});

it('asks again after each failed attempt, so a daemon that comes back reset shows it, and one that stops answering drops it', async () => {
  let answer: string | undefined;
  const ask = vi.fn(async () => answer);
  const { result, rerender } = hint(ask, { offline: true, failures: 1 });
  await settle();
  expect(result.current).toBeUndefined();

  answer = OTHER;
  rerender({ offline: true, failures: 2 });
  await settle();
  expect(result.current).toBe('reset');

  answer = undefined;
  rerender({ offline: true, failures: 3 });
  await settle();
  expect(result.current).toBeUndefined();
  expect(ask).toHaveBeenCalledTimes(3);
});

it('drops the hint once the notice is no longer offline, and an answer that comes after', async () => {
  let resolve: (id: string) => void = () => {};
  const ask = vi.fn(() => new Promise<string | undefined>((r) => (resolve = r)));
  const { result, rerender } = hint(ask, { offline: true, failures: 1 });
  resolve(OTHER);
  await settle();
  expect(result.current).toBe('reset');

  rerender({ offline: true, failures: 2 });
  rerender({ offline: false, failures: 2 });
  expect(result.current).toBeUndefined();
  resolve(OTHER);
  await settle();
  expect(result.current).toBeUndefined();
});
