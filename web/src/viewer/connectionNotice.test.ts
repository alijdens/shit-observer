import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import type { ConnectionStatus } from '../api/connection';
import type { Unreachable } from '../ConnectionBanner';
import { CONNECTING_AFTER_MS, OFFLINE_AFTER_MS, useConnectionNotice } from './connectionNotice';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

interface Connection {
  status: ConnectionStatus;
  unreachable?: Unreachable;
  retrying?: boolean;
}

// The notice of a page whose connection goes through the statuses ReviewPage keeps: unreachable is set
// from a failed attempt until one is served, retrying from a Try again press until its attempt settles.
function notice(initial: Connection) {
  return renderHook(({ status, unreachable, retrying }: Connection) => useConnectionNotice(status, unreachable, retrying), {
    initialProps: initial,
  });
}

const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

it('says nothing while the first attempt is brief, nor once it gets through', () => {
  const { result, rerender } = notice({ status: 'connecting' });
  wait(CONNECTING_AFTER_MS - 1);
  expect(result.current).toBeUndefined();
  rerender({ status: 'online' });
  wait(OFFLINE_AFTER_MS * 2);
  expect(result.current).toBeUndefined();
});

it('says it is connecting once the first attempt takes a while, and that the server can’t be reached once it has not settled after the delay', () => {
  const { result } = notice({ status: 'connecting' });
  wait(CONNECTING_AFTER_MS);
  expect(result.current).toBe('connecting');
  wait(OFFLINE_AFTER_MS - CONNECTING_AFTER_MS - 1);
  expect(result.current).toBe('connecting');
  wait(1);
  expect(result.current).toBe('server-unreachable');
});

it('says this device is offline when the first attempt has not settled after the delay and the browser has no network', () => {
  const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => onLine.mockRestore());
  const { result } = notice({ status: 'connecting' });
  wait(OFFLINE_AFTER_MS);
  expect(result.current).toBe('device-offline');
});

it('counts the delay from the first attempt when it fails late', () => {
  const { result, rerender } = notice({ status: 'connecting' });
  wait(OFFLINE_AFTER_MS - 1);
  rerender({ status: 'limited', unreachable: 'limited' });
  rerender({ status: 'connecting', unreachable: 'limited' });
  expect(result.current).toBe('connecting');
  wait(1);
  expect(result.current).toBe('limited');
});

it('says it is connecting as soon as an attempt failed, and that the instance is offline only once it still is after the delay', () => {
  const { result } = notice({ status: 'offline', unreachable: 'instance-offline' });
  expect(result.current).toBe('connecting');
  wait(OFFLINE_AFTER_MS - 1);
  expect(result.current).toBe('connecting');
  wait(1);
  expect(result.current).toBe('instance-offline');
});

it('says the relay is busy after the same delay', () => {
  const { result } = notice({ status: 'limited', unreachable: 'limited' });
  expect(result.current).toBe('connecting');
  wait(OFFLINE_AFTER_MS);
  expect(result.current).toBe('limited');
});

it('says nothing once the connection gets through before the delay, nor when the delay would have ended', () => {
  const { result, rerender } = notice({ status: 'offline', unreachable: 'instance-offline' });
  wait(OFFLINE_AFTER_MS - 1);
  rerender({ status: 'online' });
  expect(result.current).toBeUndefined();
  wait(OFFLINE_AFTER_MS);
  expect(result.current).toBeUndefined();
});

it('says it is connecting while a Try again attempt runs, and offline again as soon as it fails', () => {
  const { result, rerender } = notice({ status: 'offline', unreachable: 'instance-offline' });
  wait(OFFLINE_AFTER_MS);
  rerender({ status: 'offline', unreachable: 'instance-offline', retrying: true });
  expect(result.current).toBe('connecting');
  rerender({ status: 'connecting', unreachable: 'instance-offline', retrying: true });
  wait(OFFLINE_AFTER_MS);
  expect(result.current).toBe('connecting');
  rerender({ status: 'offline', unreachable: 'instance-offline' });
  expect(result.current).toBe('instance-offline');
});

it('says nothing once the page stops trying', () => {
  const { result, rerender } = notice({ status: 'connecting' });
  wait(OFFLINE_AFTER_MS);
  rerender({ status: 'unpaired' });
  expect(result.current).toBeUndefined();
});

it('starts again from connecting when a connection is lost after the instance was found offline', () => {
  const { result, rerender } = notice({ status: 'offline', unreachable: 'instance-offline' });
  wait(OFFLINE_AFTER_MS);
  rerender({ status: 'online' });
  rerender({ status: 'offline', unreachable: 'instance-offline' });
  expect(result.current).toBe('connecting');
  wait(OFFLINE_AFTER_MS);
  expect(result.current).toBe('instance-offline');
});
