import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { InstanceOfflineError, RelayLimitedError, TransportClosedError } from '../channel/session';
import { CloseCode } from '../protogen/shit/relay/v1/relay_pb';
import { HINT_AFTER_MS, offlineSince, recordStatus, useOfflineForADay } from './offlineSince';

const T0 = Date.UTC(2026, 11, 1, 12);
const KEY = 'shit.offline-since.i1';

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

const relayOffline = () => recordStatus('i1', 'offline', new InstanceOfflineError());

const hint = (instance = 'i1') => renderHook(() => useOfflineForADay(instance));

const later = (ms: number) => act(() => vi.advanceTimersByTime(ms));

it('shows on a page left open once a day has passed since the relay first said the instance is offline', () => {
  relayOffline();
  const { result } = hint();
  expect(result.current).toBe(false);
  later(HINT_AFTER_MS - 1);
  expect(result.current).toBe(false);
  later(1);
  expect(result.current).toBe(true);
});

it('counts from the first answer: more of them, with no connection between, start nothing new', () => {
  relayOffline();
  vi.advanceTimersByTime(HINT_AFTER_MS / 2);
  relayOffline();
  expect(offlineSince('i1')).toBe(T0);
  vi.advanceTimersByTime(HINT_AFTER_MS / 2);
  expect(hint().result.current).toBe(true);
});

it('takes the relay’s offline close code as it comes off the transport too', () => {
  recordStatus('i1', 'offline', new TransportClosedError('closed', CloseCode.OFFLINE));
  expect(offlineSince('i1')).toBe(T0);
});

it.each([
  ['a relay that can’t be reached, or no network', 'offline', new TransportClosedError('the connection failed')],
  ['a channel that ended', 'offline', new Error('the channel ended')],
  ['an offline status without its error', 'offline', undefined],
  ['the relay limiting this browser', 'limited', new RelayLimitedError()],
  ['an attempt under way', 'connecting', undefined],
] as const)('starts nothing on %s', (_, status, err) => {
  recordStatus('i1', status, err);
  expect(localStorage.getItem(KEY)).toBeNull();
});

it.each([
  ['a successful connection', 'online'],
  ['the instance answering that it hasn’t paired this browser', 'unpaired'],
] as const)('forgets the time on %s, and the hint goes from an open page', (_, status) => {
  relayOffline();
  const { result } = hint();
  later(HINT_AFTER_MS);
  expect(result.current).toBe(true);
  act(() => recordStatus('i1', status));
  expect(localStorage.getItem(KEY)).toBeNull();
  expect(result.current).toBe(false);
  later(HINT_AFTER_MS);
  expect(result.current).toBe(false);
});

it('keeps the time across reloads', () => {
  relayOffline();
  hint().unmount();
  vi.advanceTimersByTime(HINT_AFTER_MS);
  expect(hint().result.current).toBe(true);
});

it('follows what another tab records', () => {
  const { result } = hint();
  // Another tab's write reaches this one as a storage event, not through recordStatus.
  const fromOtherTab = (newValue: string | null) =>
    act(() => {
      if (newValue === null) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, newValue);
      window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue }));
    });
  fromOtherTab(String(T0 - HINT_AFTER_MS));
  expect(result.current).toBe(true);
  fromOtherTab(null);
  expect(result.current).toBe(false);
  fromOtherTab(String(T0));
  later(HINT_AFTER_MS);
  expect(result.current).toBe(true);
});

it('is kept per instance', () => {
  relayOffline();
  vi.advanceTimersByTime(HINT_AFTER_MS);
  expect(hint('i2').result.current).toBe(false);
  recordStatus('i2', 'online');
  expect(hint('i1').result.current).toBe(true);
});
