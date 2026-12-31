// The review page of a browser that a share link let in: how its access ends, how the instance's word on whether it is a
// guest replaces what the browser kept, and what it asks the instance for.
import { create } from '@bufbuild/protobuf';
import { anyUnpack } from '@bufbuild/protobuf/wkt';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { answer, event, newPeers, nextRequest } from '../api/testing';
import { ReviewCache, type CachedReview } from '../cache/reviewCache';
import { guestOf, instanceId, keepGuestOf, pinInstance, pinnedInstance } from '../channel/keys';
import { TransportClosedError, type Session } from '../channel/session';
import { typeInBox } from '../commentEditor/testing';
import { keepGuestName } from '../guestName';
import { ErrorCode, ResponseSchema, type Request } from '../protogen/shit/app/v1/envelope_pb';
import { RegisterPushResponseSchema } from '../protogen/shit/app/v1/push_pb';
import { DocChangedSchema, ReviewDeletedSchema, SetReviewVisibilityResponseSchema, SubscribeReviewRequestSchema, SubscribeReviewResponseSchema } from '../protogen/shit/app/v1/review_pb';
import { GetDocImageRequestSchema, GetDocImageResponseSchema } from '../protogen/shit/app/v1/share_pb';
import { Author, CreateThreadRequestSchema, CreateThreadResponseSchema, ReplyRequestSchema, ReplyResponseSchema } from '../protogen/shit/app/v1/thread_pb';
import { browserPush } from '../push/notifications';
import { HINT_AFTER_MS } from './offlineSince';
import { acknowledge, commentMessage, commentOnSpec, docVersion, frameReady, fromFrame, nextOf, rendered, selectSpec, snapshot, start, subscribe, threadMessage, withThreads } from './testing';

const ENDED = "You can't open this review any more";
const GUEST = { guest: true, shared: true, asksOwner: false, sendsOnArrival: false, ownerName: 'Sam' };

const cached = (sharing?: CachedReview['sharing']): CachedReview => ({
  review: 'r1',
  revision: 3n,
  docPath: 'docs/spec.md',
  listening: true,
  ended: false,
  staysOpen: true,
  takesEdits: true,
  threads: [],
  others: [],
  openedAt: Date.now(),
  ...(sharing && { sharing }),
});

// The page of r1 on a browser that kept that it is a guest of the instance, or that it paired with it.
async function open(guest: boolean, entry?: CachedReview, browser?: Awaited<ReturnType<typeof newPeers>>) {
  const peers = browser ?? (await newPeers());
  const id = await instanceId(peers.pub);
  if (guest) await keepGuestOf(peers.pub);
  return { id, page: await start(entry, undefined, undefined, peers, undefined, undefined, undefined, undefined, { id, guest }) };
}

async function inCache(pub: Uint8Array) {
  const cache = await ReviewCache.open(pub);
  onTestFinished(() => cache.close());
  return { entry: await cache.get('r1'), drafts: await cache.drafts('r1') };
}

async function refuse(instance: Session) {
  const { request } = await nextOf(instance, 'SubscribeReview');
  await instance.send(ResponseSchema, create(ResponseSchema, { id: request.id, outcome: { case: 'error', value: { code: ErrorCode.NOT_FOUND, message: 'no review "r1"' } } }));
}

async function saysEnded() {
  expect(await screen.findByRole('heading', { name: ENDED })).toBeInTheDocument();
  const card = screen.getByRole('alert');
  expect(card).toHaveTextContent("If it's still shared, open the link you were sent to ask again.");
  expect(document.body).not.toHaveTextContent(/shit pair|exist|deleted/);
  return card;
}

describe('a guest whose access ended', () => {
  it('while the review is open is told so, and what it wrote and didn’t send stays to copy, its cache gone', async () => {
    const { page } = await open(true);
    const instance = await page.accept();
    const { state } = withThreads([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    await subscribe(instance, { state: { ...state, value: { ...state.value, sharing: GUEST } } });
    await screen.findByText('spec.md');
    frameReady();
    const card = () => screen.getByRole('article', { name: 'Thread on “Spec”' });
    act(() => card().click());
    typeInBox(within(card()).getByRole('textbox', { name: 'Reply' }), 'Half a reply');
    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    typeInBox(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }), 'Half a comment');

    await event(instance, 0n, ReviewDeletedSchema, {}, 'r1');
    const ended = await saysEnded();
    const unsent = within(ended).getByRole('heading', { name: "What you wrote and didn't send" }).closest('section')!;
    expect(within(unsent).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['SpecHalf a comment', 'Half a reply']);
    await waitFor(async () => expect((await inCache(page.peers.pub)).entry).toBeUndefined());
  });

  it('coming back as a guest of another review there is told so, not that the review doesn’t exist', async () => {
    const { page } = await open(true, cached(GUEST));
    await refuse(await page.accept());
    const card = await saysEnded();
    expect(within(card).queryByRole('list')).not.toBeInTheDocument();
    await waitFor(async () => expect((await inCache(page.peers.pub)).entry).toBeUndefined());
  });

  it('coming back as a guest of nothing there is told so, not to pair', async () => {
    const { page } = await open(true, cached(GUEST));
    await page.notPaired();
    await saysEnded();
    expect((await inCache(page.peers.pub)).entry).toBeUndefined();
  });

  it.each<[string, (page: Awaited<ReturnType<typeof open>>['page']) => Promise<void>]>([
    ['has no such review', async (page) => refuse(await page.accept())],
    ['doesn’t know the browser', (page) => page.notPaired()],
  ])('coming back with drafts from when it was paired still shows them, when the instance %s', async (_, answer) => {
    const peers = await newPeers();
    const cache = await ReviewCache.open(peers.pub);
    await cache.put(cached());
    await cache.putDrafts('r1', {
      replies: { '7': [{ kind: 'text', text: 'Half a reply' }] },
      comments: {},
      edit: { baseVersion: 1n, range: { start: 0, end: 6 }, oldText: '# Spec', text: '# Spec, edited' },
    });
    cache.close();
    // The drafts come only after the answer, as from a slow disk.
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const read = ReviewCache.prototype.drafts;
    const reading = vi.spyOn(ReviewCache.prototype, 'drafts').mockImplementation(async function (this: ReviewCache, review) {
      const drafts = await read.call(this, review);
      await released;
      return drafts;
    });
    onTestFinished(() => reading.mockRestore());
    const { page } = await open(true, undefined, peers);
    await answer(page);
    // Only the answer leaves the page with neither the review nor a connection notice.
    await waitFor(() => expect(screen.getByRole('main')).toBeEmptyDOMElement());
    release();
    const items = within(await saysEnded()).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Half a reply', '# Spec# Spec, edited']);
  });

  it('keeps a comment the instance refuses as the access ends', async () => {
    const { page } = await open(true);
    const instance = await page.accept();
    await subscribe(instance, { state: { ...snapshot().state, value: { ...snapshot().state.value, sharing: GUEST } } });
    await screen.findByText('spec.md');
    frameReady();
    keepGuestName('Ana');
    commentOnSpec('Too late');
    const sent = await nextOf(instance, 'CreateThread');
    await acknowledge(instance, sent, { code: ErrorCode.NOT_FOUND, message: 'no review "r1"' });
    await event(instance, 0n, ReviewDeletedSchema, {}, 'r1');
    expect(await saysEnded()).toHaveTextContent('Too late');
  });

  it('is not what a paired browser is told of a review that was deleted', async () => {
    const { page } = await open(false, cached());
    await refuse(await page.accept());
    await waitFor(() => expect(screen.queryByText('Opening the review…')).not.toBeInTheDocument());
    await waitFor(async () => expect((await inCache(page.peers.pub)).entry).toBeUndefined());
    expect(screen.queryByRole('heading', { name: ENDED })).not.toBeInTheDocument();
  });
});

describe('what the browser kept of being a guest', () => {
  const live = (sharing: { guest: boolean }) => ({ state: { ...snapshot().state, value: { ...snapshot().state.value, sharing } } });

  it('goes once the instance answers it as the owner’s, when it kept the pairing', async () => {
    const { page, id } = await open(true, cached(GUEST));
    await pinInstance({ key: page.peers.pub, name: 'laptop' });
    const instance = await page.accept();
    // What a guest's browser kept isn't resumed from as the owner's: the instance answers in full.
    await subscribe(instance, { state: { case: 'events', value: { revision: 3n, sharing: { guest: false } } } });
    expect((await nextRequest(instance)).request.method).toBe('UnsubscribeReview');
    expect(await subscribe(instance, live({ guest: false }))).toBeUndefined();
    await screen.findByText('spec.md');
    await waitFor(async () => expect(await guestOf(id)).toBeUndefined());
  });

  it('stays when it kept no pairing, which alone would hold the instance’s key then', async () => {
    const { page, id } = await open(true);
    await subscribe(await page.accept(), live({ guest: false }));
    await screen.findByText('spec.md');
    // The same reads the page made before this, whose removal would come before this second one.
    expect(await pinnedInstance(id)).toBeUndefined();
    expect(await guestOf(id)).toBeDefined();
  });

  it('is kept once the instance answers a browser whose pairing ended as a guest', async () => {
    const { page, id } = await open(false);
    const instance = await page.accept();
    await subscribe(instance, live(GUEST));
    await screen.findByText('spec.md');
    await waitFor(async () => expect(await guestOf(id)).toBeDefined());
    await event(instance, 0n, ReviewDeletedSchema, {}, 'r1');
    await saysEnded();
  });
});

it('says to a guest that the computer is offline, never that pairing again may fix it', async () => {
  onTestFinished(() => localStorage.clear());
  const peers = await newPeers();
  localStorage.setItem(`shit.offline-since.${await instanceId(peers.pub)}`, String(Date.now() - HINT_AFTER_MS));
  const { page } = await open(true, cached(GUEST), peers);
  await page.offline();
  const banner = await screen.findByRole('status', { name: 'Viewing the offline version' });
  fireEvent.click(within(banner).getByRole('button', { name: 'Details' }));
  expect(banner).toHaveTextContent('It may be asleep or offline.');
  expect(banner).not.toHaveTextContent(/shit pair|was reset/);
});

describe('what a guest’s page asks the instance for', () => {
  // The guests' router's own list.
  const GUESTS_METHODS = ['CreateThread', 'GetDocImage', 'Reply', 'SubscribeReview', 'UnsubscribeReview'];
  const PNG = new Uint8Array([1, 2, 3]);

  // A browser whose notifications are on, for every instance it connects to.
  function notified() {
    const key = new Uint8Array(65).fill(4);
    const subscription = { endpoint: 'https://push.example/1', options: { applicationServerKey: key.slice().buffer }, getKey: () => new Uint8Array(16).buffer, unsubscribe: async () => true };
    const manager = { getSubscription: async () => subscription, subscribe: async () => subscription } as unknown as PushManager;
    const spies = [
      vi.spyOn(browserPush, 'pushManager').mockResolvedValue(manager),
      vi.spyOn(browserPush, 'permission').mockReturnValue('granted'),
      vi.spyOn(browserPush, 'senderKey').mockResolvedValue(key),
      vi.spyOn(browserPush, 'wanted').mockReturnValue(true),
    ];
    onTestFinished(() => spies.forEach((s) => s.mockRestore()));
  }

  let visibility: DocumentVisibilityState = 'visible';
  const show = (v: DocumentVisibilityState) => {
    visibility = v;
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
  };

  // Answers every request of instance until its connection ends, keeping them in asked.
  const serve = (instance: Session, sharing: typeof GUEST, asked: Request[]) =>
    void answerAll(instance, sharing, asked).catch((err: unknown) => {
      if (!(err instanceof TransportClosedError)) throw err;
    });

  async function answerAll(instance: Session, sharing: typeof GUEST, asked: Request[]) {
    const state = withThreads([threadMessage(7n, [commentMessage(1n, Author.AGENT, 'Why?')])]).state;
    const comment = { thread: 7n, comment: 50n, revision: 3n };
    for (;;) {
      const next = await nextRequest(instance);
      const { request } = next;
      asked.push(request);
      const { id, method, params } = request;
      if (method === 'SubscribeReview') {
        const resumes = anyUnpack(params!, SubscribeReviewRequestSchema)!.sinceRevision !== undefined;
        await answer(instance, id, SubscribeReviewResponseSchema, {
          state: resumes ? { case: 'events', value: { revision: 3n, sharing } } : { ...state, value: { ...state.value, takesEdits: true, sharing } },
        });
      } else if (method === 'CreateThread') await acknowledge(instance, next, { schema: CreateThreadResponseSchema, value: comment });
      else if (method === 'Reply') await acknowledge(instance, next, { schema: ReplyResponseSchema, value: comment });
      else if (method === 'GetDocImage') await answer(instance, id, GetDocImageResponseSchema, { mediaType: 'image/png', content: PNG });
      else if (method === 'RegisterPush') await answer(instance, id, RegisterPushResponseSchema, {});
      else if (method === 'SetReviewVisibility') await answer(instance, id, SetReviewVisibilityResponseSchema, {});
      else await refuseWith(instance, next, ErrorCode.UNKNOWN_METHOD);
    }
  }

  const refuseWith = async (instance: Session, { request, delivery }: Awaited<ReturnType<typeof nextRequest>>, code: ErrorCode) => {
    const refusal = { code, message: `no method ${request.method}` };
    if (delivery !== undefined) await acknowledge(instance, { request, delivery }, refusal);
    else await instance.send(ResponseSchema, create(ResponseSchema, { id: request.id, outcome: { case: 'error', value: refusal } }));
  };

  // Uses all of the page: a tab hidden and shown, the doc's image, a comment, a reply under another name, a link to a file,
  // a diagram that doesn't draw, a version that comes, and a connection that drops with a comment written meanwhile.
  async function use(kept: boolean, sharing: typeof GUEST) {
    notified();
    keepGuestName('Ana');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    onTestFinished(() => {
      visibility = 'visible';
      delete (document as { visibilityState?: unknown }).visibilityState;
    });
    const asked: Request[] = [];
    const methods = () => asked.map((r) => r.method);
    const did = (method: string, times = 1) => waitFor(() => expect(methods().filter((m) => m === method)).toHaveLength(times));

    show('hidden');
    const { page } = await open(kept);
    const first = await page.accept();
    serve(first, sharing, asked);
    await screen.findByText('spec.md');
    const posted = frameReady();
    show('visible');
    fromFrame({ kind: 'images', srcs: ['a.png'] });
    commentOnSpec('First');
    await did('CreateThread');

    if (sharing.guest) {
      act(() => screen.getByRole('button', { name: 'More' }).click());
      act(() => screen.getByRole('button', { name: 'Change your name' }).click());
      const dialog = screen.getByRole('dialog', { name: 'Your name' });
      fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Ana María' } });
      act(() => within(dialog).getByRole('button', { name: 'Save name' }).click());
    }
    fromFrame({ kind: 'highlight-click', id: 't7' });
    const card = screen.getAllByRole('article', { name: 'Thread on “Spec”' }).find((c) => c.classList.contains('active'))!;
    typeInBox(within(card).getByRole('textbox', { name: 'Reply' }), 'Because');
    act(() => within(card).getByRole('button', { name: 'Reply' }).click());
    await did('Reply');
    fromFrame({ kind: 'blocks', seq: 1, failed: [{ id: 'b', block: 'mermaid', error: 'Parse error', source: { start: 0, end: 6 } }], drawn: [] });
    fromFrame({ kind: 'send-problem', seq: 1, id: 'b' });
    await event(first, 4n, DocChangedSchema, { change: { case: 'version', value: docVersion(3n, '# Spec v3') } }, 'r1');
    await waitFor(() => expect(rendered(posted).at(-1)).toBe('# Spec v3'));

    first.close();
    await page.attempting();
    commentOnSpec('While away', 2);
    show('hidden');
    serve(await page.accept(), sharing, asked);
    await did('CreateThread', 2);
    // Of the owner's page, all it does by itself has been asked; a guest's has nothing to wait for but this turn.
    if (!sharing.guest) await did('RegisterPush', 2);
    await did('SubscribeReview', 2);
    show('visible');
    fromFrame({ kind: 'link', href: 'other.md' });
    await act(async () => {});
    page.unmount();
    return { asked, posted };
  }

  const comments = (asked: Request[]) =>
    asked.flatMap(({ method, params }) => {
      const m = method === 'CreateThread' ? anyUnpack(params!, CreateThreadRequestSchema) : method === 'Reply' ? anyUnpack(params!, ReplyRequestSchema) : undefined;
      return m ? [`${m.guestName}: ${m.text}`] : [];
    });

  it.each([
    ['that kept that it is a guest', true],
    ['that thought it was paired', false],
  ])('is only what a guest may ask, on a browser %s, each comment under the name it was sent with', async (_, kept) => {
    const { asked, posted } = await use(kept, GUEST);
    const methods = [...new Set(asked.map((r) => r.method))].sort();
    expect(methods.filter((m) => !GUESTS_METHODS.includes(m))).toEqual([]);
    expect(methods).toEqual(expect.arrayContaining(['CreateThread', 'GetDocImage', 'Reply', 'SubscribeReview']));
    expect(comments(asked)).toEqual(['Ana: First', 'Ana María: Because', 'Ana María: While away']);
    expect(posted).toContainEqual(expect.objectContaining({ kind: 'images', images: [{ src: 'a.png', state: 'drawn', type: 'image/png', content: PNG }] }));
  });

  it('is nothing more once refused a review, on a browser that thought it was paired', async () => {
    notified();
    const { page } = await open(false);
    const instance = await page.accept();
    await refuse(instance);
    expect(await screen.findByRole('heading', { name: 'This review no longer exists' })).toBeInTheDocument();
    const next = nextRequest(instance).then(({ request }) => request.method, () => 'none');
    await act(async () => {});
    page.unmount();
    expect(await next).toBe('none');
  });

  it('is more on the owner’s page, used the same way', async () => {
    const { asked } = await use(false, { ...GUEST, guest: false });
    const methods = asked.map((r) => r.method);
    for (const m of ['RegisterPush', 'SetReviewVisibility', 'OpenFile', 'ReportRenderProblem']) expect(methods).toContain(m);
    expect(methods).not.toContain('GetDocImage');
    expect(comments(asked)).toEqual([': First', ': Because', ': While away']);
  });

  it('shows the alternative text of an image the instance doesn’t give, and doesn’t ask again', async () => {
    const { page } = await open(true);
    const instance = await page.accept();
    await subscribe(instance, { state: { ...snapshot().state, value: { ...snapshot().state.value, sharing: GUEST } } });
    await screen.findByText('spec.md');
    const posted = frameReady();
    fromFrame({ kind: 'images', srcs: ['secret.png'] });
    const next = await nextRequest(instance);
    expect(anyUnpack(next.request.params!, GetDocImageRequestSchema)).toMatchObject({ review: 'r1', link: 'secret.png' });
    await refuseWith(instance, next, ErrorCode.NOT_FOUND);
    await waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ kind: 'images', images: [{ src: 'secret.png', state: 'none' }] })));
  });
});
