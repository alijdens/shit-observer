import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { NewVersion } from './NewVersion';

// The plugin's hook, as it behaves once the browser has registered the worker, and has installed a new
// one that waits when the test calls installed.
const sw = vi.hoisted(() => ({
  installed: () => {},
  update: vi.fn(async () => {}),
  registration: { update: async () => {} } as unknown as ServiceWorkerRegistration,
}));
vi.mock('virtual:pwa-register/react', async () => {
  const { useEffect, useState } = await import('react');
  return {
    useRegisterSW: (options?: { onRegisteredSW?: (url: string, r: ServiceWorkerRegistration) => void }) => {
      const [ready, setReady] = useState(false);
      sw.installed = () => setReady(true);
      useEffect(() => options?.onRegisteredSW?.('/sw.js', sw.registration), []);
      return { needRefresh: [ready, setReady], offlineReady: [false, () => {}], updateServiceWorker: sw.update };
    },
  };
});

const lineRegistered = vi.hoisted(() => vi.fn());
vi.mock('./lineWorker', () => ({ lineRegistered }));

// jsdom has no service workers.
const register = vi.fn(async () => ({}) as ServiceWorkerRegistration);
Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true });

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, 'visibilityState');
});

it('offers a new version once it is installed, and switches only when the owner taps the offer', () => {
  render(<NewVersion />);
  expect(screen.getByRole('status')).toBeEmptyDOMElement();

  act(() => sw.installed());
  expect(screen.getByRole('status')).toHaveTextContent('A new version is ready');
  expect(sw.update).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'A new version is ready' }));
  expect(sw.update).toHaveBeenCalledOnce();
});

it('puts the offer away on Dismiss, without switching', () => {
  sw.update.mockClear();
  render(<NewVersion />);
  act(() => sw.installed());

  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByRole('button', { name: 'A new version is ready' })).toBeNull();
  expect(sw.update).not.toHaveBeenCalled();
});

it('checks for a new version hourly, and when the app comes back on screen', () => {
  vi.useFakeTimers();
  // Each test's own, as the listeners of an earlier test's render stay on the document.
  const update = vi.fn(async () => {});
  sw.registration = { update } as unknown as ServiceWorkerRegistration;
  render(<NewVersion />);

  vi.advanceTimersByTime(60 * 60 * 1000 - 1);
  expect(update).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(update).toHaveBeenCalledOnce();

  const show = (state: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  show('hidden');
  expect(update).toHaveBeenCalledOnce();
  show('visible');
  expect(update).toHaveBeenCalledTimes(2);
});

it('hands the registration it made to the push code (lineWorker.ts)', () => {
  const registration = { update: async () => {} } as unknown as ServiceWorkerRegistration;
  sw.registration = registration;
  render(<NewVersion />);
  expect(lineRegistered).toHaveBeenCalledWith(registration);
});

it("registers the root's worker once the line's is registered, and not before", () => {
  register.mockClear();
  sw.registration = undefined as unknown as ServiceWorkerRegistration;
  render(<NewVersion />);
  expect(register).not.toHaveBeenCalled();

  sw.registration = { update: async () => {} } as unknown as ServiceWorkerRegistration;
  render(<NewVersion />);
  expect(register).toHaveBeenCalledExactlyOnceWith('/sw.js', { scope: '/' });
});
