import 'fake-indexeddb/auto';

import { act, render, screen, waitFor, within } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserRouter, MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { App } from './App';
import { source } from './channel/bytes';
import { exportPublicKey, generateECDHKey, instanceId, keepGuestOf, pinInstance } from './channel/keys';
import type { Transport } from './channel/session';
import { answerNotPaired, pipe } from './channel/testing';
import { AFTER_PAIRING, catchInstallOffer } from './install';
import { offerInstall, onDevice } from './installTesting';
import { SHOW_WHO_ASKS } from './appPages';
import { OPEN_PAGE } from './push/payload';
import { takeReview } from './reviewToOpen';
import { raiseVersion } from './storeTesting';

catchInstallOffer();

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

function renderAt(path: string, state?: unknown) {
  render(
    <MemoryRouter initialEntries={[{ pathname: path, state }]}>
      <App />
    </MemoryRouter>,
  );
}

// A WebSocket whose other end is answer's.
function socketTo(answer: (t: Transport) => unknown) {
  return class extends EventTarget {
    private readonly end: Transport;
    constructor() {
      super();
      const [browserEnd, instanceEnd] = pipe();
      this.end = browserEnd;
      void (async () => {
        // Once the opener listens.
        await Promise.resolve();
        this.dispatchEvent(new Event('open'));
        for (;;) this.dispatchEvent(new MessageEvent('message', { data: source(await browserEnd.receive()).buffer }));
      })().catch(() => this.dispatchEvent(new CloseEvent('close', { code: 1000 })));
      void answer(instanceEnd);
    }
    send(frame: Uint8Array) {
      void this.end.send(frame);
    }
    close() {
      this.end.close();
    }
  };
}

describe('App', () => {
  it('shows the placeholder page at /, whose heading is the header’s logo', () => {
    renderAt('/');
    const heading = screen.getByRole('heading', { name: 'S.H.I.T.' });
    expect(screen.getByRole('banner')).toContainElement(heading);
    expect(within(screen.getByRole('main')).queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'S.H.I.T.' })).not.toBeInTheDocument();
  });

  const laptop = { key: new Uint8Array(65).fill(4), name: 'laptop' };
  const desktop = { key: new Uint8Array(65).fill(5), name: 'desktop' };

  // Whether the instance refuses the browser's handshake is up to the daemon: e2e/pair.spec.ts.
  it('doesn’t tell a browser that kept the key of a review’s instance to pair before the instance answers', async () => {
    await pinInstance(laptop);
    await pinInstance(desktop);
    renderAt(`/i/${await instanceId(laptop.key)}/r/abc123`);
    expect(await screen.findByText('Opening the review…')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('opens a review for a browser that is only a guest of its instance', async () => {
    await keepGuestOf(laptop.key);
    renderAt(`/i/${await instanceId(laptop.key)}/r/abc123`);
    expect(await screen.findByText('Opening the review…')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('tells a guest whose pairing with the instance ended that its access did, not to pair', async () => {
    onTestFinished(() => void vi.unstubAllGlobals());
    const instance = await generateECDHKey();
    const key = await exportPublicKey(instance.publicKey);
    await pinInstance({ key, name: 'laptop' });
    await keepGuestOf(key);
    vi.stubGlobal('WebSocket', socketTo((t) => answerNotPaired(t, instance)));
    renderAt(`/i/${await instanceId(key)}/r/abc123`);
    expect(await screen.findByRole('alert')).toHaveTextContent("You can't open this review any more");
  });

  it('shows the page a share link opens at /join', async () => {
    renderAt('/join');
    expect(await screen.findByRole('heading', { name: "This link doesn't work any more" })).toBeInTheDocument();
  });

  it('says to reload, or update shit, in place of a review when a newer app changed the keys', async () => {
    await pinInstance(laptop);
    await raiseVersion('shit-browser', 3);
    renderAt(`/i/${await instanceId(laptop.key)}/r/abc123`);
    expect(await screen.findByRole('heading', { name: 'Reload this page' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('This browser has data from a newer version of this app.');
  });

  it('tells a browser that kept no key of a review’s instance to pair, remembering the review for the pairing page', async () => {
    onTestFinished(() => localStorage.clear());
    await pinInstance(desktop);
    const id = await instanceId(laptop.key);
    renderAt(`/i/${id}/r/abc123`);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("This browser isn't paired with the instance this link is for, so it can't open this review.");
    const steps = within(alert).getAllByRole('listitem');
    expect(steps[0]).toHaveTextContent('Run shit pair where your agent runs, or ask your agent to.');
    expect(steps.at(-1)).toHaveTextContent("Once it's approved, this browser comes back to this review.");
    // An effect remembers the review, which React may run after the alert is on the page.
    await waitFor(() => expect(takeReview(id)).toBe(`/i/${id}/r/abc123`));
  });

  it.each([
    ['suggests installing the app on a review a pairing opened', AFTER_PAIRING, true],
    ['doesn’t suggest installing the app on a review opened otherwise', undefined, false],
  ])('on a phone, %s', async (_, state, shown) => {
    onDevice();
    offerInstall();
    onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      window.dispatchEvent(new Event('appinstalled'));
      localStorage.clear();
    });
    await pinInstance(laptop);
    renderAt(`/i/${await instanceId(laptop.key)}/r/abc123`, state);
    await screen.findByText('Opening the review…');
    expect(screen.queryByRole('dialog', { name: 'Install S.H.I.T.' }) !== null).toBe(shown);
  });

  it.each(['/i/q3JxV0d8pR2kM4tY7wNc9/r/abc123', '/i/q3JxV0d8pR2kM4tY7wNc9A=/r/abc123', '/i/q3JxV0d8pR2kM4tY7w.c9A/r/abc123', '/r/abc123'])(
    'shows not found for a review URL without a well-formed instance id: %s',
    (path) => {
      renderAt(path);
      expect(within(screen.getByRole('main')).getByRole('heading', { name: 'Not found' })).toBeInTheDocument();
    },
  );

  it('opens the page a tapped notification asks for, and only a path of the app', async () => {
    const container = new EventTarget();
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container });
    onTestFinished(() => void delete (navigator as { serviceWorker?: unknown }).serviceWorker);
    renderAt('/pair');
    const post = (data: unknown) => act(() => void container.dispatchEvent(new MessageEvent('message', { data })));

    post({ type: OPEN_PAGE, page: 'nope' });
    post({ type: 'OTHER', page: '/nope' });
    expect(screen.queryByRole('heading', { name: 'Not found' })).not.toBeInTheDocument();
    post({ type: OPEN_PAGE, page: '/nope?thread=3' });
    expect(within(screen.getByRole('main')).getByRole('heading', { name: 'Not found' })).toBeInTheDocument();
  });

  it('gives the page a notification asks for the open one’s entry when it is that page or a thread of it', () => {
    const container = new EventTarget();
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container });
    onTestFinished(() => {
      delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      window.history.pushState(null, '', '/');
    });
    // A file's entry, with its way back (viewer/fileMove.ts), which the entry taken keeps.
    const cameFrom = { path: 'docs/plan.md', search: '', index: 0 };
    window.history.pushState({ usr: { cameFrom }, key: 'file', idx: 1 }, '', '/nope?comment=1#file=docs%2Fnotes.md');
    render(
      <BrowserRouter>
        <App />
      </BrowserRouter>,
    );
    const length = window.history.length;
    const post = (page: string) => act(() => void container.dispatchEvent(new MessageEvent('message', { data: { type: OPEN_PAGE, page } })));
    const entry = () => [window.location.pathname + window.location.search + window.location.hash, window.history.length, (window.history.state as { usr?: unknown }).usr];

    // Nothing to open in it, as when someone asks to join: it stays where the owner is.
    const showWhoAsks = vi.fn();
    window.addEventListener(SHOW_WHO_ASKS, showWhoAsks);
    onTestFinished(() => window.removeEventListener(SHOW_WHO_ASKS, showWhoAsks));
    post('/nope');
    expect(entry()).toEqual(['/nope?comment=1#file=docs%2Fnotes.md', length, { cameFrom }]);
    expect(showWhoAsks).toHaveBeenCalledOnce();
    post('/nope?thread=7');
    expect(entry()).toEqual(['/nope?thread=7', length, { from: '?comment=1#file=docs%2Fnotes.md', cameFrom }]);
    post('/nope?thread=7');
    expect(entry()).toEqual(['/nope?thread=7', length, { from: '?thread=7', cameFrom }]);
    post('/nope?changes');
    expect(entry()).toEqual(['/nope?changes', length + 1, null]);
  });

  it('takes back a sheet’s entry before a notification’s thread takes the page’s', async () => {
    const container = new EventTarget();
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container });
    onTestFinished(() => {
      delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      window.history.pushState(null, '', '/');
    });
    window.history.pushState(null, '', '/before');
    window.history.pushState(null, '', '/nope');
    render(
      <BrowserRouter>
        <App />
      </BrowserRouter>,
    );
    // As useBackCloses leaves it under an open sheet (viewer/backCloses.ts).
    window.history.pushState({ ...(window.history.state as object | null), sheet: true }, '', window.location.href);
    // The timeout only bounds a test whose pop never comes.
    const popped = () =>
      new Promise<void>((resolve, reject) => {
        window.addEventListener('popstate', () => resolve(), { once: true });
        setTimeout(() => reject(new Error('no popstate')), 1000);
      });

    const taken = popped();
    act(() => void container.dispatchEvent(new MessageEvent('message', { data: { type: OPEN_PAGE, page: '/nope?thread=7' } })));
    await act(() => taken);
    expect(window.location.search).toBe('?thread=7');
    const back = popped();
    window.history.back();
    await act(() => back);
    expect(window.location.pathname).toBe('/before');
  });

  it('shows not found for other paths, under a header whose logo links home', () => {
    renderAt('/nope');
    expect(within(screen.getByRole('main')).getByRole('heading', { name: 'Not found' })).toBeInTheDocument();
    expect(within(screen.getByRole('banner')).getByRole('link', { name: 'S.H.I.T.' })).toHaveAttribute('href', '/');
    expect(screen.queryByRole('heading', { name: 'S.H.I.T.' })).not.toBeInTheDocument();
  });
});
