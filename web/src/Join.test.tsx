import 'fake-indexeddb/auto';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { guestOf, keepGuestOf, pinInstance, pinnedInstance } from './channel/keys';
import { PROTOCOL_VERSION, type Transport } from './channel/session';
import { pipe, relayLimited, relayOffline, type PipeEnd } from './channel/testing';
import { guestName, keepGuestName } from './guestName';
import { Join } from './Join';
import { sharingInstance, Standing, type Answer, type SharingInstance } from './joinTesting';
import { at } from './lineMoveTesting';
import { CloseCode } from './protogen/shit/relay/v1/relay_pb';
import { dropLink, keptLink } from './shareLink';
import { raiseVersion } from './storeTesting';

const PAGE = `/v/${PROTOCOL_VERSION}/join`;

let instance: SharingInstance;

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  instance = await sharingInstance();
});

afterEach(() => {
  vi.useRealTimers();
  dropLink();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

// Not setImmediate, which the IndexedDB fake and until run on.
const fakeTimeouts = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

// What check returns once it passes. Testing-library's own waits need the timeouts that some tests here fake.
async function until<T>(check: () => T): Promise<T> {
  const start = performance.now();
  for (;;) {
    try {
      return check();
    } catch (err) {
      if (performance.now() - start > 1000) throw err;
    }
    await act(() => new Promise((resolve) => setImmediate(resolve)));
  }
}

// Resolves once everything under way that waits on no timer is done.
const settled = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  });

const Elsewhere = () => <h1>Opened {useLocation().pathname}</h1>;

// Opens the page on hash, as the app does. Each join it makes waits in line for the test to take it.
function openPage(hash = `#${instance.fragment}`, here = async (): Promise<string | undefined> => undefined) {
  window.history.pushState(null, '', PAGE + hash);
  const joins: PipeEnd[] = [];
  let last: PipeEnd;
  let wake = () => {};
  const open = vi.fn(async (_id: string): Promise<Transport> => {
    const [browserEnd, instanceEnd] = pipe();
    joins.push(instanceEnd);
    wake();
    return browserEnd;
  });
  const { unmount } = render(
    <BrowserRouter basename={`/v/${PROTOCOL_VERSION}`} useTransitions={false}>
      <Routes>
        <Route path="/join" element={<Join open={open} here={here} />} />
        <Route path="*" element={<Elsewhere />} />
      </Routes>
    </BrowserRouter>,
  );
  // The page's next join.
  const next = async () => {
    while (joins.length === 0) await new Promise<void>((resolve) => (wake = resolve));
    return (last = joins.shift()!);
  };
  // Resolves once the page is done with its last join, so that a page that waits has set the time of its next.
  const idle = async () => {
    await until(() => expect(last.closed).toBe(true));
    await settled();
  };
  return { open, unmount, next, idle, answer: async (a: Answer) => instance.answer(await next(), a) };
}

type Page = ReturnType<typeof openPage>;

const heading = (name: string) => until(() => screen.getByRole('heading', { level: 1, name }));
const NOT_ASKED = { standing: Standing.NOT_ASKED };
const WAITING = { standing: Standing.WAITING, code: '0427' };
const IN = { standing: Standing.IN, review: 'PUBQAFNG' };
const DEAD = "This link doesn't work any more";

async function ask(page: Page, name: string, answer: Answer = WAITING) {
  await page.answer(NOT_ASKED);
  fireEvent.change(await until(() => screen.getByLabelText('Your name')), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask to join' }));
  return page.answer(answer);
}

function look(state: DocumentVisibilityState) {
  const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  onTestFinished(() => spy.mockRestore());
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
}


describe('the page a share link opens', () => {
  it('joins without a name, says who shared the review, then asks under the name typed and waits with the code', async () => {
    const page = openPage();
    expect(await ask(page, '  Ana ')).toBe('Ana');
    expect(page.open).toHaveBeenCalledWith(instance.id);
    expect(await heading('Waiting for Sam')).toBeInTheDocument();
    expect(screen.getByText('Ana').closest('p')).toHaveTextContent('Sam sees that Ana wants to join.');
    expect(screen.getByRole('button', { name: 'Copy code 0 4 2 7' })).toHaveTextContent('0427');
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Sam may ask you for this code, to check it’s you.',
      'Once Sam lets you in, the review opens here. You can close this page and open the link again later.',
    ]);
    expect(screen.getByText('Only give the code to the person who sent you the link.')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/pair/i);
    expect(guestName()).toBe('Ana');
  });

  it('says whose review it is before any name is typed, with the kept name filled in', async () => {
    keepGuestName('Ana');
    const page = openPage();
    expect(await page.answer(NOT_ASKED)).toBeUndefined();
    expect(await heading('Sam shared a review with you')).toBeInTheDocument();
    expect(screen.getByLabelText('Your name')).toHaveValue('Ana');
    expect(screen.getByText('This link lets you ask to read and comment on one review, and nothing else.')).toBeInTheDocument();
    expect(document.title).not.toMatch(/Sam/);
  });

  it('opens the review right after the name when the owner isn’t asked, and says so', async () => {
    const page = openPage();
    await page.answer({ ...NOT_ASKED, asksOwner: false });
    fireEvent.change(await until(() => screen.getByLabelText('Your name')), { target: { value: 'Ana' } });
    expect(screen.queryByRole('button', { name: 'Ask to join' })).not.toBeInTheDocument();
    expect(screen.getByText('This link lets you read and comment on one review, and nothing else.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open the review' }));
    expect(await page.answer({ ...IN, asksOwner: false })).toBe('Ana');
    expect(await heading(`Opened /i/${instance.id}/r/PUBQAFNG`)).toBeInTheDocument();
  });

  it('goes straight to the review when the browser is in, keeping the instance’s key as its guest and no pairing', async () => {
    keepGuestName('Ana');
    const page = openPage();
    await page.answer(IN);
    expect(await heading(`Opened /i/${instance.id}/r/PUBQAFNG`)).toBeInTheDocument();
    expect([...(await guestOf(instance.id))!.key]).toEqual([...instance.instanceKey]);
    expect(await pinnedInstance(instance.id)).toBeUndefined();
    expect(keptLink()).toBeUndefined();
    expect(page.open).toHaveBeenCalledOnce();
  });

  it('asks a browser that is in for a name when it kept none', async () => {
    const page = openPage();
    await page.answer(IN);
    fireEvent.change(await until(() => screen.getByLabelText('Your name')), { target: { value: 'Ana' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open the review' }));
    expect(await heading(`Opened /i/${instance.id}/r/PUBQAFNG`)).toBeInTheDocument();
    expect(guestName()).toBe('Ana');
    expect(page.open).toHaveBeenCalledOnce();
  });

  it('takes a paired browser to the review with no name asked, its pairing as it was', async () => {
    const paired = { key: instance.instanceKey, name: 'laptop' };
    await pinInstance(paired);
    const page = openPage();
    await page.answer(IN);
    expect(await heading(`Opened /i/${instance.id}/r/PUBQAFNG`)).toBeInTheDocument();
    const kept = (await pinnedInstance(instance.id))!;
    expect({ ...kept, key: [...kept.key] }).toEqual({ ...paired, key: [...paired.key] });
    expect(await guestOf(instance.id)).toBeUndefined();
  });

  it('goes only to a review’s path, whatever handle the instance gives', async () => {
    keepGuestName('Ana');
    const page = openPage();
    await page.answer({ ...IN, review: '../../pair' });
    expect(await heading('This page is out of date')).toBeInTheDocument();
  });

  it.each(['Your session expired. Call +1 555 0100 to go on', '04271', '427', ''])('shows only four digits as the code, not “%s”', async (code) => {
    const page = openPage();
    await ask(page, 'Ana', { ...WAITING, code });
    expect(await heading('This page is out of date')).toBeInTheDocument();
    expect(keptLink()?.waiting).toBeUndefined();
  });

  it('asks a guest that also kept a pairing for a name when it kept none, as any guest', async () => {
    await pinInstance({ key: instance.instanceKey, name: 'laptop' });
    await keepGuestOf(instance.instanceKey);
    await openPage().answer(IN);
    expect(await until(() => screen.getByRole('button', { name: 'Open the review' }))).toBeInTheDocument();
  });

  it('says that a browser that keeps no key can’t join, without connecting', async () => {
    const opening = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    onTestFinished(() => opening.mockRestore());
    const page = openPage();
    expect(await heading("This browser can't join")).toBeInTheDocument();
    expect(page.open).not.toHaveBeenCalled();
  });

  it('shows the owner’s name as text, cut as a guest’s is, and speaks of the owner without one', async () => {
    const page = openPage();
    await page.answer({ ...NOT_ASKED, ownerName: `<b>${'W'.repeat(70)}` });
    expect(await heading(`<b>${'W'.repeat(57)} shared a review with you`)).toBeInTheDocument();
    page.unmount();
    await openPage().answer({ ...NOT_ASKED, ownerName: '' });
    expect(await heading('The owner shared a review with you')).toBeInTheDocument();
  });

  it.each<[string, (t: PipeEnd) => unknown, string, string]>([
    ['turns the link away', (t) => t.closeWith(CloseCode.PROTOCOL_ERROR), DEAD, 'Ask whoever sent it for a new one.'],
    ['denied it', (t) => instance.answer(t, { standing: Standing.DENIED }), "Sam didn't let you in", "This browser can't ask again with this link."],
    ['has a full share', (t) => instance.answer(t, { standing: Standing.FULL }), 'This review is full', 'as many people as it can take'],
    ['has too many waiting', (t) => instance.answer(t, { standing: Standing.TOO_MANY_WAITING }), 'Too many people are waiting', 'Try again later.'],
    ['is busy', (t) => instance.busy(t), 'Too many people are joining right now', 'Try again in a moment.'],
    ['answers what this app doesn’t know', (t) => instance.answer(t, { standing: 99 as typeof Standing.IN }), 'This page is out of date', 'Reload it'],
    ['is offline', relayOffline, "This review can't be reached", 'may be asleep or offline'],
    ['is behind a relay that limits the browser', relayLimited, 'Server busy', 'Try again in a minute.'],
    ['closes before its answer', (t) => t.close(), 'The connection closed before an answer', 'Nothing is wrong with the link.'],
  ])('says so when the instance %s', async (_, settle, title, text) => {
    const page = openPage();
    const t = await page.next();
    if (settle === relayOffline || settle === relayLimited || title === DEAD) await t.receive();
    await settle(t);
    expect(await heading(title)).toBeInTheDocument();
    expect(screen.getByRole('heading').closest('section')).toHaveTextContent(text);
  });

  it('says that a link that doesn’t parse doesn’t work, without connecting', async () => {
    const page = openPage('#not-a-link');
    expect(await heading(DEAD)).toBeInTheDocument();
    expect(page.open).not.toHaveBeenCalled();
  });

  it('says when the device is offline, and joins again on Try again', async () => {
    const page = openPage();
    relayOffline(await page.next());
    await heading("This review can't be reached");
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    onTestFinished(() => online.mockRestore());
    page.open.mockRejectedValueOnce(new Error('refused'));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await heading('No connection');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await page.answer(NOT_ASKED);
    expect(await heading('Sam shared a review with you')).toBeInTheDocument();
  });

  it('says that the link doesn’t work at a daemon’s own origin, which carries no joins', async () => {
    window.history.pushState(null, '', `${PAGE}#${instance.fragment}`);
    render(
      <BrowserRouter basename={`/v/${PROTOCOL_VERSION}`}>
        <Join open={() => Promise.reject(new Error('404'))} here={async () => instance.id} />
      </BrowserRouter>,
    );
    expect(await heading(DEAD)).toBeInTheDocument();
  });

  it('says to reload, or update shit, without connecting when a newer app changed the keys', async () => {
    await raiseVersion('shit-browser', 3);
    const page = openPage();
    expect(await screen.findByRole('heading', { name: 'Reload this page' })).toBeInTheDocument();
    expect(page.open).not.toHaveBeenCalled();
  });
});

describe('a page that waits for the owner', () => {
  it('joins again every 15 seconds on screen, and at once when it comes back, until it is let in', async () => {
    fakeTimeouts();
    const page = openPage();
    await ask(page, 'Ana');
    await heading('Waiting for Sam');
    await page.idle();
    act(() => void vi.advanceTimersByTime(14_999));
    await settled();
    expect(page.open).toHaveBeenCalledTimes(2);
    act(() => void vi.advanceTimersByTime(1));
    expect(await page.answer({ ...WAITING, code: '0428' })).toBeUndefined();
    await until(() => screen.getByText('0428'));
    await page.idle();

    look('hidden');
    act(() => void vi.advanceTimersByTime(60_000));
    await settled();
    expect(page.open).toHaveBeenCalledTimes(3);
    look('visible');
    await page.answer(IN);
    expect(await heading(`Opened /i/${instance.id}/r/PUBQAFNG`)).toBeInTheDocument();
    expect(page.open).toHaveBeenCalledTimes(4);
  });

  it.each<[string, (t: PipeEnd) => unknown]>([
    ['is busy', (t) => instance.busy(t)],
    ['is offline', (t) => t.receive().then(() => relayOffline(t))],
    ['is out of reach', (t) => t.receive().then(() => t.close())],
    ['doesn’t answer', () => act(() => void vi.advanceTimersByTime(25_000))],
  ])('goes on waiting while the instance %s, then opens the review', async (_, fail) => {
    fakeTimeouts();
    const page = openPage();
    await ask(page, 'Ana');
    await heading('Waiting for Sam');
    await page.idle();
    act(() => void vi.advanceTimersByTime(15_000));
    await fail(await page.next());
    await page.idle();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Waiting for Sam');
    act(() => void vi.advanceTimersByTime(15_000));
    await page.answer(IN);
    expect(await heading(`Opened /i/${instance.id}/r/PUBQAFNG`)).toBeInTheDocument();
  });

  it.each<[string, (page: Page) => unknown]>([
    ['got no answer', (page) => page.next()],
    ['never connected', (page) => page.open.mockReturnValueOnce(new Promise(() => {}))],
  ])('coming back on screen during a join that %s gives it up and joins again at once', async (_, hang) => {
    fakeTimeouts();
    // Nor does the page's own origin answer.
    const page = openPage(undefined, () => new Promise(() => {}));
    await ask(page, 'Ana');
    await heading('Waiting for Sam');
    await page.idle();
    const hung = hang(page);
    act(() => void vi.advanceTimersByTime(15_000));
    await hung;
    await settled();
    expect(page.open).toHaveBeenCalledTimes(3);
    look('hidden');
    look('visible');
    await settled();
    expect(page.open).toHaveBeenCalledTimes(4);
    await page.answer(IN);
    expect(await heading(`Opened /i/${instance.id}/r/PUBQAFNG`)).toBeInTheDocument();
  });

  it('coming back on screen while it asks goes on asking, and joins again only 15 seconds after the answer', async () => {
    fakeTimeouts();
    const page = openPage();
    await page.answer(NOT_ASKED);
    fireEvent.change(await until(() => screen.getByLabelText('Your name')), { target: { value: 'Ana' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask to join' }));
    const asking = await page.next();
    look('hidden');
    look('visible');
    expect(await instance.answer(asking, WAITING)).toBe('Ana');
    await heading('Waiting for Sam');
    await page.idle();
    expect(page.open).toHaveBeenCalledTimes(2);
    act(() => void vi.advanceTimersByTime(15_000));
    await settled();
    expect(page.open).toHaveBeenCalledTimes(3);
  });

  it('says that the link no longer works once the instance turns it away', async () => {
    fakeTimeouts();
    const page = openPage();
    await ask(page, 'Ana');
    await heading('Waiting for Sam');
    await page.idle();
    act(() => void vi.advanceTimersByTime(15_000));
    const t = await page.next();
    await t.receive();
    t.closeWith(CloseCode.PROTOCOL_ERROR);
    expect(await heading(DEAD)).toBeInTheDocument();
    expect(keptLink()).toBeUndefined();
  });

  it('goes on after a reload, with its code before the instance answers, also while the instance is offline', async () => {
    const page = openPage();
    await ask(page, 'Ana');
    await heading('Waiting for Sam');
    page.unmount();
    localStorage.clear();

    const again = openPage('');
    expect(screen.getByRole('button', { name: 'Copy code 0 4 2 7' })).toBeInTheDocument();
    expect(screen.getByText('Ana')).toBeInTheDocument();
    const t = await again.next();
    await t.receive();
    relayOffline(t);
    await again.idle();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Waiting for Sam');
  });

  it('goes on when the link is opened again', async () => {
    keepGuestName('Ana');
    const page = openPage();
    expect(await page.answer(WAITING)).toBeUndefined();
    expect(await heading('Waiting for Sam')).toBeInTheDocument();
  });
});

describe('the link’s secret', () => {
  it('leaves the address and the history at once, and the tab once the owner answered', async () => {
    const length = window.history.length + 1;
    const page = openPage();
    expect(window.location.href).not.toContain(instance.fragment);
    expect(window.location.pathname).toBe(PAGE);
    expect(JSON.stringify(window.history.state)).not.toContain(instance.fragment);
    await ask(page, 'Ana', { standing: Standing.DENIED });
    await heading("Sam didn't let you in");
    expect(window.history.length).toBe(length);
    expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain(instance.fragment);
    expect(keptLink()).toBeUndefined();
  });

  it('is read again from another link opened in the tab', async () => {
    const page = openPage('#not-a-link');
    await heading(DEAD);
    act(() => {
      window.history.pushState(null, '', `${PAGE}#${instance.fragment}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await page.answer(NOT_ASKED);
    expect(await heading('Sam shared a review with you')).toBeInTheDocument();
    expect(window.location.hash).toBe('');
  });

  it('goes with the page to its instance’s line, which clears it in turn', async () => {
    const page = openPage();
    const moves = at(PAGE);
    await instance.speaks(await page.next(), PROTOCOL_VERSION + 1);
    await waitFor(() => expect(moves).toHaveBeenCalledExactlyOnceWith(`/v/${PROTOCOL_VERSION + 1}/join#${instance.fragment}`));
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(instance.fragment);
    page.unmount();

    // As the page of that line, moved here, which doesn't move again.
    at(PAGE, true);
    const moved = openPage();
    expect(window.location.hash).toBe('');
    await instance.speaks(await moved.next(), PROTOCOL_VERSION + 1);
    expect(await heading("This page and shit can't talk")).toBeInTheDocument();
  });
});

describe('to a screen reader and by keyboard', () => {
  const said = () => screen.getAllByRole('status').find((el) => el.classList.contains('visually-hidden'))!;

  it('says why a name isn’t accepted beside its field, and asks nothing', async () => {
    const page = openPage();
    await page.answer(NOT_ASKED);
    const field = await until(() => screen.getByLabelText('Your name'));
    const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Ask to join' }));
    for (const [name, why] of [
      ['  ', 'Type your name first.'],
      ['W'.repeat(61), 'A name has at most 60 characters.'],
      ['Ana\u202e', 'This name has characters that don’t show. Type it without them.'],
    ]) {
      fireEvent.change(field, { target: { value: name } });
      submit();
      expect(screen.getByRole('alert')).toHaveTextContent(why);
      expect(field).toHaveAccessibleDescription(expect.stringContaining(why));
      expect(field).toBeInvalid();
      expect(field).toHaveFocus();
    }
    expect(page.open).toHaveBeenCalledOnce();
    fireEvent.change(field, { target: { value: 'W'.repeat(60) } });
    expect(field).toBeValid();
  });

  it('says each new state once: by the title when the focus went with the last one, else by the live region, and nothing on each check', async () => {
    fakeTimeouts();
    const page = openPage();
    await page.answer(NOT_ASKED);
    await heading('Sam shared a review with you');
    expect(said()).toHaveTextContent('Sam shared a review with you');

    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Ana' } });
    act(() => screen.getByRole('button', { name: 'Ask to join' }).focus());
    fireEvent.click(screen.getByRole('button', { name: 'Ask to join' }));
    await page.answer(WAITING);
    expect(await heading('Waiting for Sam')).toHaveFocus();
    expect(said()).toBeEmptyDOMElement();
    // The swipe under the code says nothing of its own.
    expect(within(screen.getByText('Waiting for Sam’s answer…').parentElement!).queryByRole('status')).toBeNull();

    const changes = vi.fn();
    const observer = new MutationObserver(changes);
    observer.observe(said(), { childList: true, characterData: true, subtree: true });
    onTestFinished(() => observer.disconnect());
    await page.idle();
    act(() => void vi.advanceTimersByTime(15_000));
    await page.answer(WAITING);
    await page.idle();
    expect(changes).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(15_000));
    await page.answer({ standing: Standing.DENIED });
    await heading("Sam didn't let you in");
    expect(said()).toHaveTextContent("Sam didn't let you in. This browser can't ask again with this link.");
  });
});
