import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { useServedByDaemon } from './servedByDaemon';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

const settle = () => act(async () => {});

it('says a daemon from an id, and a later load knows it without an answer', async () => {
  const { result } = renderHook(() => useServedByDaemon(async () => 'q3JxV0d8pR2kM4tY7wNc9A'));
  await settle();
  expect(result.current).toBe(true);

  const later = renderHook(() => useServedByDaemon(async () => undefined));
  expect(later.result.current).toBe(true);
});

it('says nothing when the origin names no instance, as a relay', async () => {
  const { result } = renderHook(() => useServedByDaemon(async () => undefined));
  await settle();
  expect(result.current).toBe(false);
});

it('still says a daemon for this load when storage refuses the write', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('denied', 'SecurityError');
  });
  const { result } = renderHook(() => useServedByDaemon(async () => 'q3JxV0d8pR2kM4tY7wNc9A'));
  await settle();
  expect(result.current).toBe(true);
});
