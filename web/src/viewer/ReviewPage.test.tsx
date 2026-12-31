// The review page's wiring to the instance: what it shows for a given state is ReviewScreen's
// (ReviewScreen*.test.tsx).
import { create, type DescMessage, type MessageInitShape } from '@bufbuild/protobuf';
import { anyPack, anyUnpack } from '@bufbuild/protobuf/wkt';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { answer, answerNewer, event, newPeers, nextRequest } from '../api/testing';
import { THREAD_PARAM } from '../appPages';
import { at } from '../lineMoveTesting';
import { ReviewCache, type CachedReview } from '../cache/reviewCache';
import { toHex } from '../channel/bytes';
import { PROTOCOL_VERSION, type Session } from '../channel/session';
import { TellAgentRequestSchema, TellAgentResponseSchema } from '../protogen/shit/app/v1/edit_pb';
import { ErrorCode, ResponseSchema } from '../protogen/shit/app/v1/envelope_pb';
import { OpenLinkedDocRequestSchema, OpenLinkedDocResponseSchema } from '../protogen/shit/app/v1/linked_doc_pb';
import { OpenFileRequestSchema, OpenFileResponseSchema } from '../protogen/shit/app/v1/open_file_pb';
import { AccessAnswered_Answer, AccessAnsweredSchema, AccessRequest_Reason } from '../protogen/shit/app/v1/access_pb';
import { takeReview } from '../reviewToOpen';
import { raiseVersion } from '../storeTesting';
import {
  AnswerGuestRequestSchema,
  AnswerGuestResponseSchema,
  GetShareRequestSchema,
  GetShareResponseSchema,
  GuestAnswer,
  GuestAnsweredSchema,
  RemoveGuestRequestSchema,
  RemoveGuestResponseSchema,
  ShareReviewRequestSchema,
  ShareReviewResponseSchema,
  StopSharingRequestSchema,
  StopSharingResponseSchema,
} from '../protogen/shit/app/v1/share_pb';
import { DocChangedSchema, ListeningChangedSchema, SetReviewVisibilityRequestSchema, SetReviewVisibilityResponseSchema, SubscribeReviewResponseSchema } from '../protogen/shit/app/v1/review_pb';
import { ANSWERS_WAIT_MS } from './asks';
import { HINT_AFTER_MS, offlineSince } from './offlineSince';
import { acknowledge, docVersion, frameReady, fromFrame, location, nextOf, rendered, snapshot, start, subscribe } from './testing';

// The notice named name, with its Details expanded.
function expanded(name: string): HTMLElement {
  const notice = screen.getByRole('status', { name });
  fireEvent.click(within(notice).getByRole('button', { name: 'Details' }));
  return notice;
}

describe('the review page', () => {
  it('shows the review the instance sends, and its events as they come', async () => {
    const page = await start();
    const instance = await page.accept();
    expect(await subscribe(instance, snapshot())).toBeUndefined();
    expect(await screen.findByText('spec.md')).toBeInTheDocument();
    const posted = frameReady();
    expect(rendered(posted)).toEqual(['# Spec v2']);

    await event(instance, 4n, DocChangedSchema, { change: { case: 'version', value: docVersion(3n, '# Spec v3') } }, 'r1');
    await waitFor(() => expect(rendered(posted)).toEqual(['# Spec v2', '# Spec v3']));
    expect(screen.getByText('v3')).toBeInTheDocument();
  });

  it('leaves nothing unhandled when torn down while the review is still opening', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => void unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => void process.off('unhandledRejection', onUnhandled));
    // The follower's read of the cached review waits until the page is gone and its cache closed.
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const read = ReviewCache.prototype.open;
    const opening = vi.spyOn(ReviewCache.prototype, 'open').mockImplementationOnce(async function (this: ReviewCache, review) {
      await gate;
      return read.call(this, review);
    });
    onTestFinished(() => opening.mockRestore());

    const page = await start();
    await waitFor(() => expect(opening).toHaveBeenCalled());
    page.unmount();
    release();
    await expect(opening.mock.results[0].value).rejects.toThrow();
    // Node reports an unhandled rejection once the microtasks drain.
    await new Promise((resolve) => setTimeout(resolve));
    expect(unhandled).toEqual([]);
  });

  it.each([
    ['outbox', () => 'shit-delivery', 2000],
    ['cache', (instanceKey: Uint8Array) => `shit-review-cache-${toHex(instanceKey)}`, 6],
  ])('says to reload, or update shit, in place of the review when a newer app changed its %s', async (_, database, version) => {
    const peers = await newPeers();
    await raiseVersion(database(peers.pub), version);
    await start(undefined, undefined, undefined, peers);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This browser has data from a newer version of this app. Reload this page. If this comes back, run shit update on the computer shit runs on, then reload.',
    );
    expect(screen.queryByText('Opening the review…')).not.toBeInTheDocument();
  });

  // What a newer shit of the page's line may send that this app doesn't know.
  it.each([
    ['its answer to subscribing', (instance: Session, id: string) => answerNewer(instance, id, SubscribeReviewResponseSchema)],
    // How an outcome case added since decodes here.
    ['the response’s outcome', (instance: Session, id: string) => instance.send(ResponseSchema, create(ResponseSchema, { id }))],
  ])('says the review needs a newer app when %s is one this app doesn’t know, and stops following it', async (_, answer) => {
    const page = await start();
    const instance = await page.accept();
    const { request } = await nextRequest(instance);
    expect(request.method).toBe('SubscribeReview');
    await answer(instance, request.id);
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByRole('heading', { name: 'This review needs a newer app' })).toBeInTheDocument();
    // Following stopped: the instance is told so.
    expect((await nextRequest(instance)).request.method).toBe('UnsubscribeReview');
  });

  it('shows the cached review at once while the instance is offline', async () => {
    const cached: CachedReview = {
      review: 'r1',
      revision: 3n,
      docPath: 'spec.md',
      listening: false,
      ended: false,
      threads: [],
      others: [],
      openedAt: Date.now(),
    };
    cached.doc = { number: 2n, hash: 'h', recordedAt: new Date(), content: '# Cached', placements: [] };
    const page = await start(cached);
    await page.unreachable();
    expect(await screen.findByText('spec.md')).toBeInTheDocument();
    expect(await screen.findByRole('status', { name: 'Viewing the offline version' })).toBeInTheDocument();
    expect(rendered(frameReady())).toEqual(['# Cached']);
    expect(document.title).toBe('Cached · S.H.I.T.');
  });

  it('says the instance is offline over the cached review while the relay says so, and goes live once it is back', async () => {
    const page = await start();
    await subscribe(await page.accept(), snapshot());
    await screen.findByText('spec.md');
    page.unmount();

    const again = await start(undefined, '/r/r1', undefined, page.peers);
    // Any number of them: none counts as the instance refusing this browser.
    for (let i = 0; i < 3; i++) await again.offline();
    expect(await screen.findByRole('status', { name: 'Viewing the offline version' })).toBeInTheDocument();
    expect(rendered(frameReady())).toEqual(['# Spec v2']);
    expect(screen.queryByRole('heading', { name: 'Pair this browser first' })).not.toBeInTheDocument();

    expect(await subscribe(await again.accept(), { state: { case: 'events', value: { revision: 3n, events: [] } } })).toBe(3n);
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Viewing the offline version' })).not.toBeInTheDocument());
  });

  it('remembers when the relay first said the instance is offline, and forgets it once connected', async () => {
    onTestFinished(() => localStorage.clear());
    const page = await start();
    await page.offline();
    await waitFor(() => expect(offlineSince('i1')).toBeDefined());
    await subscribe(await page.accept(), snapshot());
    await waitFor(() => expect(offlineSince('i1')).toBeUndefined());
  });

  it('adds to the offline notice that shit may have been reset once the relay has said so for a day, and drops it once connected', async () => {
    onTestFinished(() => localStorage.clear());
    localStorage.setItem('shit.offline-since.i1', String(Date.now() - HINT_AFTER_MS));
    const page = await start();
    await page.offline();
    const banner = await screen.findByRole('status', { name: 'Instance offline' });
    fireEvent.click(within(banner).getByRole('button', { name: 'Details' }));
    expect(banner).toHaveTextContent('If shit was reset on that machine, run shit pair there.');
    await subscribe(await page.accept(), snapshot());
    await waitFor(() => expect(screen.queryByText(/was reset/)).not.toBeInTheDocument());
  });

  it('tries again at once when its banner’s Try again is pressed, instead of waiting out the backoff, saying it is connecting meanwhile', async () => {
    const page = await start();
    await subscribe(await page.accept(), snapshot());
    await screen.findByText('spec.md');
    page.unmount();

    // A wait of at least half a minute, which the test never reaches.
    const again = await start(undefined, '/r/r1', undefined, page.peers, 'memory', 0, 60_000);
    await again.offline();
    const tryAgain = async () => {
      const banner = await screen.findByRole('status', { name: 'Viewing the offline version' });
      fireEvent.click(within(banner).getByRole('button', { name: 'Try again' }));
      expect(await screen.findByText('Connecting…')).toBeInTheDocument();
      expect(screen.queryByRole('status', { name: 'Viewing the offline version' })).not.toBeInTheDocument();
    };
    await tryAgain();
    await again.offline();
    await tryAgain();
    expect(await subscribe(await again.accept(), { state: { case: 'events', value: { revision: 3n, events: [] } } })).toBe(3n);
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Viewing the offline version' })).not.toBeInTheDocument());
  });

  it('says the server is limiting this browser over the cached review, and goes live once through', async () => {
    const page = await start();
    await subscribe(await page.accept(), snapshot());
    await screen.findByText('spec.md');
    page.unmount();

    const again = await start(undefined, '/r/r1', undefined, page.peers);
    for (let i = 0; i < 3; i++) await again.limited();
    await screen.findByRole('status', { name: 'Server busy' });
    expect(expanded('Server busy')).toHaveTextContent('as this browser last saw it');
    expect(rendered(frameReady())).toEqual(['# Spec v2']);
    expect(screen.queryByRole('status', { name: 'Viewing the offline version' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Pair this browser first' })).not.toBeInTheDocument();

    expect(await subscribe(await again.accept(), { state: { case: 'events', value: { revision: 3n, events: [] } } })).toBe(3n);
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Server busy' })).not.toBeInTheDocument());
  });

  it('asks to pair first once the instance answers that it hasn’t paired this browser, remembering the review for the pairing page', async () => {
    onTestFinished(() => localStorage.clear());
    const page = await start();
    await page.notPaired();
    expect(await screen.findByRole('heading', { name: 'Pair this browser first' })).toBeInTheDocument();
    // Remembered by an effect, which may run after the heading shows.
    await waitFor(() => expect(takeReview('i1')).toBe('/i/i1/r/r1'));
  });

  it('says what failed on the latest attempt: the instance offline, the server not answering, or this device offline', async () => {
    const page = await start();
    await page.offline();
    const instance = await screen.findByRole('status', { name: 'Instance offline' });
    expect(instance).toHaveTextContent("shit on the computer that shared this review can't be reached.");

    await page.unreachable();
    const server = await screen.findByRole('status', { name: 'Server unreachable' });
    expect(server).toHaveTextContent("The server can't be reached.");

    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    onTestFinished(() => onLine.mockRestore());
    await page.unreachable();
    expect(await screen.findByRole('status', { name: 'No connection' })).toHaveTextContent('This device is offline.');
  });

  it('adds that shit may have been reset only while the relay says the instance is offline', async () => {
    onTestFinished(() => localStorage.clear());
    localStorage.setItem('shit.offline-since.i1', String(Date.now() - HINT_AFTER_MS));
    const page = await start();
    await page.unreachable();
    const banner = await screen.findByRole('status', { name: 'Server unreachable' });
    fireEvent.click(within(banner).getByRole('button', { name: 'Details' }));
    expect(banner).not.toHaveTextContent('was reset');
  });

  it('says the instance is offline with nothing cached of it, and nothing once it opens', async () => {
    const page = await start();
    await page.offline();
    expect(await screen.findByRole('status', { name: 'Instance offline' })).toBeInTheDocument();
    expect(screen.queryByText('Opening the review…')).not.toBeInTheDocument();

    await subscribe(await page.accept(), snapshot());
    expect(await screen.findByText('spec.md')).toBeInTheDocument();
    expect(screen.queryByText(/can't be reached/)).not.toBeInTheDocument();
  });

  it('says the review shown is the cached one once the cache yields it while the instance is offline', async () => {
    const page = await start();
    await subscribe(await page.accept(), snapshot());
    await screen.findByText('spec.md');
    page.unmount();
    // The follower's read of the cached review waits until the instance is found offline.
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const read = ReviewCache.prototype.open;
    const opening = vi.spyOn(ReviewCache.prototype, 'open').mockImplementationOnce(async function (this: ReviewCache, review) {
      await gate;
      return read.call(this, review);
    });
    onTestFinished(() => opening.mockRestore());

    const again = await start(undefined, '/r/r1', undefined, page.peers);
    await again.offline();
    expect(await screen.findByRole('status', { name: 'Instance offline' })).toBeInTheDocument();

    release();
    expect(await screen.findByText('spec.md')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Viewing the offline version' })).toBeInTheDocument();
    expect(rendered(frameReady())).toEqual(['# Spec v2']);
  });

  it('moves to the same path, query and fragment under the instance’s line when it speaks another', async () => {
    const path = `/i/q3JxV0d8pR2kM4tY7wNc9A/r/r1?${THREAD_PARAM}=12#c3`;
    const moves = at(`/v/${PROTOCOL_VERSION}${path}`);
    const page = await start();
    await page.accept(PROTOCOL_VERSION + 1).catch(() => {});
    await waitFor(() => expect(moves).toHaveBeenCalledExactlyOnceWith(`/v/${PROTOCOL_VERSION + 1}${path}`));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says it can’t talk to shit, in place of the review, when it was moved to the instance’s line and meets another', async () => {
    const moves = at(`/v/${PROTOCOL_VERSION}/i/q3JxV0d8pR2kM4tY7wNc9A/r/r1`, true);
    const page = await start();
    await page.accept(PROTOCOL_VERSION + 1).catch(() => {});
    expect(await screen.findByRole('heading', { name: "This page and shit can't talk" })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Run shit update');
    expect(moves).not.toHaveBeenCalled();
    expect(document.querySelector('iframe')).toBeNull();
    // The header holds a link home and the text size button, and nothing of a page's, among its actions either.
    const header = screen.getByRole('banner');
    expect(within(header).getByRole('link', { name: 'S.H.I.T.' })).toHaveAttribute('href', '/');
    expect(within(header).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Text size']);
    expect([...header.querySelectorAll('.header-slots')].map((s) => s.childElementCount)).toEqual([0, 0, 0, 0]);
  });

  it('puts Notify me in the ⋯ of its header, saying when the browser can’t show notifications', async () => {
    const page = await start();
    await subscribe(await page.accept(), snapshot());
    const header = await screen.findByRole('banner');
    act(() => within(header).getByRole('button', { name: 'More' }).click());
    const more = within(header).getByRole('button', { name: 'More' });
    const panel = document.getElementById(more.getAttribute('aria-controls')!)!;
    // jsdom has no Web Push.
    await waitFor(() => expect(within(panel).getByRole('switch', { name: 'Notify me' })).toHaveAccessibleDescription("This browser can't show notifications."));
  });

  it('tells the agent about the owner’s edits through the instance', async () => {
    const page = await start();
    const instance = await page.accept();
    await subscribe(instance, snapshot({ staysOpen: true, unreadEdits: { count: 1 } }));
    const tell = await screen.findByRole('button', { name: 'Tell the agent, 1 edit' });
    act(() => tell.click());
    const told = await nextOf(instance, 'TellAgent');
    expect(anyUnpack(told.request.params!, TellAgentRequestSchema)).toMatchObject({ review: 'r1' });
    await act(() => acknowledge(instance, told, { schema: TellAgentResponseSchema, value: { revision: 3n, edits: 1 } }));
    expect(screen.queryByRole('button', { name: /^Tell / })).not.toBeInTheDocument();
  });

  it('shares the review, removes a guest and stops sharing through the instance', async () => {
    const page = await start();
    const instance = await page.accept();
    const { state } = snapshot();
    await subscribe(instance, { state: { ...state, value: { ...state.value, takesShares: true, sharing: { asksOwner: true, ownerName: 'Sam' } } } });
    // The params of the instance's next request, which must be method, answered with value.
    const asked = async <I extends DescMessage, O extends DescMessage>(method: string, params: I, schema: O, value: MessageInitShape<O>) => {
      const { request } = await nextRequest(instance);
      expect(request.method).toBe(method);
      await act(() => answer(instance, request.id, schema, value));
      return anyUnpack(request.params!, params);
    };
    const getsShare = async (state: MessageInitShape<typeof GetShareResponseSchema>['state']) =>
      expect(await asked('GetShare', GetShareRequestSchema, GetShareResponseSchema, { state })).toMatchObject({ review: 'r1' });
    const press = async (name: string) => {
      const button = await screen.findByRole('button', { name });
      act(() => button.click());
    };

    await press('Share');
    await getsShare({ case: 'notShared', value: {} });
    await press('Create link');
    expect(await asked('ShareReview', ShareReviewRequestSchema, ShareReviewResponseSchema, {})).toMatchObject({ review: 'r1' });
    await getsShare({ case: 'shared', value: { link: 'https://app.example/join#k', guests: [{ id: 'g1', name: 'Ana' }] } });
    await press('Remove Ana');
    expect(await asked('RemoveGuest', RemoveGuestRequestSchema, RemoveGuestResponseSchema, {})).toMatchObject({ review: 'r1', guest: 'g1' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove Ana' })).not.toBeInTheDocument());
    await press('Stop sharing');
    expect(await asked('StopSharing', StopSharingRequestSchema, StopSharingResponseSchema, {})).toMatchObject({ review: 'r1' });
    expect(await screen.findByRole('button', { name: 'Create new link' })).toBeInTheDocument();
  });

  it.each([
    ['Always let in', GuestAnswer.ALWAYS],
    ['Just this once', GuestAnswer.ONCE],
    ['Deny', GuestAnswer.DENIED],
  ])('sends the owner’s answer to who asks to join, under the name as they typed it: %s', async (name, given) => {
    const page = await start();
    const instance = await page.accept();
    const { state } = snapshot();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const sharing = { shared: true, asksOwner: true, asking: [{ id: 'a1', name: 'Ana  B', code: '4821' }] };
    await subscribe(instance, { state: { ...state, value: { ...state.value, takesShares: true, sharing } } });
    const button = await screen.findByRole('button', { name: `${name} “Ana B”` });
    act(() => vi.advanceTimersByTime(ANSWERS_WAIT_MS));
    act(() => button.click());
    const { request } = await nextRequest(instance);
    expect(request.method).toBe('AnswerGuest');
    expect(anyUnpack(request.params!, AnswerGuestRequestSchema)).toMatchObject({ review: 'r1', asking: 'a1', name: 'Ana  B', answer: given });
    await act(() => answer(instance, request.id, AnswerGuestResponseSchema, {}));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Asking to join' })).not.toBeInTheDocument());
  });

  it('says why an answer to who asks to join was refused, though what another device answered was held', async () => {
    const page = await start();
    const instance = await page.accept();
    const { state } = snapshot();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const sharing = { shared: true, asksOwner: true, asking: [{ id: 'a1', name: 'Ana', code: '4821' }] };
    await subscribe(instance, { state: { ...state, value: { ...state.value, takesShares: true, sharing } } });
    const deny = await screen.findByRole('button', { name: 'Deny “Ana”' });
    act(() => vi.advanceTimersByTime(ANSWERS_WAIT_MS));
    act(() => deny.click());
    const { request } = await nextRequest(instance);
    expect(request.method).toBe('AnswerGuest');
    await act(async () => {
      // The first shows at once, so the next is held.
      await event(instance, 4n, ListeningChangedSchema, { listening: true }, 'r1');
      await event(instance, 5n, GuestAnsweredSchema, { asking: 'a1', answer: GuestAnswer.ONCE }, 'r1');
      const error = { code: ErrorCode.FAILED_PRECONDITION, message: 'Already answered: they were let in just once.' };
      await instance.send(ResponseSchema, create(ResponseSchema, { id: request.id, outcome: { case: 'error', value: error } }));
    });
    const bar = await screen.findByRole('region', { name: 'Asking to join' });
    await waitFor(() => expect(bar).toHaveTextContent('Ana: Already answered: they were let in just once.'));
    act(() => vi.advanceTimersByTime(500));
    expect(bar).toBeInTheDocument();
    expect(bar).toHaveTextContent('Already answered: they were let in just once.');
  });

  it('tells the instance when the page is hidden and shown again, so it notifies only while no screen shows the review', async () => {
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    onTestFinished(() => void delete (document as { visibilityState?: unknown }).visibilityState);
    const page = await start();
    const instance = await page.accept();
    await subscribe(instance, snapshot());
    await screen.findByText('spec.md');
    const reported = async () => {
      const { request } = await nextRequest(instance);
      expect(request.method).toBe('SetReviewVisibility');
      await answer(instance, request.id, SetReviewVisibilityResponseSchema, {});
      return anyUnpack(request.params!, SetReviewVisibilityRequestSchema)!.visible;
    };

    visibility = 'hidden';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(await reported()).toBe(false);
    visibility = 'visible';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(await reported()).toBe(true);
  });
});

describe('links in the doc', () => {
  // Answers the instance's next request, which must open a linked doc, and returns the path asked for.
  async function linked(instance: Session, outcome: MessageInitShape<typeof OpenLinkedDocResponseSchema>['outcome']) {
    const { request } = await nextRequest(instance);
    expect(request.method).toBe('OpenLinkedDoc');
    await answer(instance, request.id, OpenLinkedDocResponseSchema, { outcome });
    return anyUnpack(request.params!, OpenLinkedDocRequestSchema)!.path;
  }

  // Answers the instance's next request, which must open a file, and returns the review, the file the link is in and the link.
  async function file(instance: Session, response: (id: string) => MessageInitShape<typeof ResponseSchema>) {
    const { request } = await nextRequest(instance);
    expect(request.method).toBe('OpenFile');
    await instance.send(ResponseSchema, create(ResponseSchema, response(request.id)));
    const { review, from, link } = anyUnpack(request.params!, OpenFileRequestSchema)!;
    return [review, from, link];
  }

  it('are asked of the instance, which the file then shows, the review still followed meanwhile', async () => {
    const page = await start();
    const instance = await page.accept();
    await subscribe(instance, snapshot());
    await screen.findByText('spec.md');
    frameReady();
    fromFrame({ kind: 'link', href: '../notes/plan.md#goals' });
    const value = anyPack(OpenFileResponseSchema, create(OpenFileResponseSchema, { outcome: { case: 'markdown', value: { path: 'docs/notes/plan.md', content: new TextEncoder().encode('# Plan') } } }));
    expect(await file(instance, (id) => ({ id, outcome: { case: 'result', value } }))).toEqual(['r1', 'docs/specs/spec.md', '../notes/plan.md#goals']);
    await waitFor(() => expect(location()).toBe('/r/r1#file=docs%2Fnotes%2Fplan.md'));
    expect(screen.getByText('Read-only')).toBeInTheDocument();
    expect(rendered(frameReady())).toEqual(['# Plan']);

    await event(instance, 4n, ListeningChangedSchema, { listening: true }, 'r1');
    act(() => screen.getByRole('link', { name: 'Back to spec.md' }).click());
    expect(await screen.findByText('Agent listening')).toBeInTheDocument();
  });

  describe('to a file that waits for the owner', () => {
    const waiting = (id: string, number = 1) => ({
      id,
      number,
      path: '.private/notes.md',
      reason: AccessRequest_Reason.MATCHES_ASK,
      pattern: '.*',
      approvalUrl: `http://127.0.0.1:4000/access/${id}`,
    });
    const answered = (outcome: MessageInitShape<typeof OpenFileResponseSchema>['outcome']) => (id: string) =>
      ({ id, outcome: { case: 'result', value: anyPack(OpenFileResponseSchema, create(OpenFileResponseSchema, { outcome })) } }) as const;
    const notes = { case: 'markdown', value: { path: '.private/notes.md', content: new TextEncoder().encode('# Notes') } } as const;

    // Follows a link to .private/notes.md, which the instance answers as waiting on request id.
    async function asked(id: string) {
      const page = await start();
      const instance = await page.accept();
      await subscribe(instance, snapshot());
      await screen.findByText('spec.md');
      frameReady();
      fromFrame({ kind: 'link', href: '../../.private/notes.md' });
      await file(instance, answered({ case: 'waiting', value: waiting(id) }));
      await screen.findByRole('heading', { name: '.private/notes.md needs your approval' });
      return Object.assign(instance, { page });
    }

    it('say why and wait, linking to the approval page, then open the file once an event says it was approved', async () => {
      const instance = await asked('a');
      await waitFor(() => expect(location()).toBe('/r/r1#file=.private%2Fnotes.md'));
      expect(screen.getByText("Its name or a folder it's in matches “.*”, which your settings ask about.")).toBeInTheDocument();
      expect(screen.getByText('Waiting for your approval where the agent runs')).toBeInTheDocument();
      const approve = screen.getByRole('link', { name: 'Approve it here' });
      expect(approve).toHaveAttribute('href', 'http://127.0.0.1:4000/access/a');
      expect(approve).toHaveAttribute('target', '_blank');
      expect(screen.queryByRole('button', { name: /approve/i })).not.toBeInTheDocument();

      await event(instance, 4n, AccessAnsweredSchema, { id: 'a', number: 1, path: '.private/notes.md', answer: AccessAnswered_Answer.APPROVED });
      // Asked again as the link first asked it.
      expect(await file(instance, answered(notes))).toEqual(['r1', 'docs/specs/spec.md', '../../.private/notes.md']);
      await screen.findByText('Read-only');
      expect(rendered(frameReady())).toEqual(['# Notes']);
      expect(location()).toBe('/r/r1#file=.private%2Fnotes.md');
    });

    it('say so once denied, and offer Ask again once expired, which asks once more', async () => {
      const instance = await asked('a');
      await event(instance, 4n, AccessAnsweredSchema, { id: 'a', number: 1, path: '.private/notes.md', answer: AccessAnswered_Answer.EXPIRED });
      const again = await screen.findByRole('button', { name: 'Ask again' });
      expect(screen.getByRole('alert')).toHaveTextContent('Nobody answered in time');
      act(() => again.click());
      expect(await file(instance, answered({ case: 'waiting', value: waiting('b', 2) }))).toEqual(['r1', 'docs/specs/spec.md', '../../.private/notes.md']);
      await screen.findByRole('heading', { name: '.private/notes.md needs your approval' });
      expect(screen.getByRole('link', { name: 'Approve it here' })).toHaveAttribute('href', 'http://127.0.0.1:4000/access/b');

      await event(instance, 5n, AccessAnsweredSchema, { id: 'b', number: 2, path: '.private/notes.md', answer: AccessAnswered_Answer.DENIED });
      expect(await screen.findByRole('alert')).toHaveTextContent(".private/notes.md wasn't openedYou denied opening it.");
      expect(screen.queryByRole('button', { name: 'Ask again' })).not.toBeInTheDocument();
    });

    it('show the request expired when the instance no longer lists it on the next connection, having ended unheard', async () => {
      const instance = await asked('a');
      instance.close();
      await subscribe(await instance.page.accept(), { state: { case: 'events', value: { revision: 3n, events: [] } } });
      expect(await screen.findByRole('button', { name: 'Ask again' })).toBeInTheDocument();
    });

    it('keep waiting after a reload on the request the instance lists for the address’s file, asking for nothing', async () => {
      const page = await start(undefined, '/r/r1#file=.private%2Fnotes.md');
      const instance = await page.accept();
      const { request } = await nextRequest(instance);
      expect(request.method).toBe('SubscribeReview');
      await answer(instance, request.id, SubscribeReviewResponseSchema, { state: { ...snapshot().state, value: { ...snapshot().state.value, accessRequests: [waiting('a')] } } });
      await screen.findByRole('heading', { name: '.private/notes.md needs your approval' });
      // What the page sends next is the visibility it reports: it asked for no file.
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      onTestFinished(() => void delete (document as { visibilityState?: unknown }).visibilityState);
      act(() => void document.dispatchEvent(new Event('visibilitychange')));
      const reported = await nextRequest(instance);
      expect(reported.request.method).toBe('SetReviewVisibility');
      await answer(instance, reported.request.id, SetReviewVisibilityResponseSchema, {});

      // The answer ends the request, which the instance no longer lists, and the file is asked for by its path.
      await event(instance, 4n, AccessAnsweredSchema, { id: 'a', number: 1, path: '.private/notes.md', answer: AccessAnswered_Answer.APPROVED });
      expect(await file(instance, answered(notes))).toEqual(['r1', '.private/notes.md', 'notes.md']);
      await screen.findByText('Read-only');
      expect(rendered(frameReady())).toEqual(['# Notes']);
    });
  });

  it('fall back to the linked doc with a shit that has no OpenFile', async () => {
    const page = await start();
    const instance = await page.accept();
    await subscribe(instance, snapshot());
    await screen.findByText('spec.md');
    frameReady();
    fromFrame({ kind: 'link', href: '../notes/plan.md#goals' });
    await file(instance, (id) => ({ id, outcome: { case: 'error', value: { code: ErrorCode.UNKNOWN_METHOD, message: 'no method "OpenFile"' } } }));
    const path = await linked(instance, { case: 'doc', value: { path: 'docs/notes/plan.md', content: new TextEncoder().encode('# Plan') } });
    expect(path).toBe('../notes/plan.md');
    expect(location()).toBe('/r/r1#doc=..%2Fnotes%2Fplan.md');
    expect(await screen.findByText('Read-only')).toBeInTheDocument();
    expect(rendered(frameReady())).toEqual(['# Plan']);
  });
});
