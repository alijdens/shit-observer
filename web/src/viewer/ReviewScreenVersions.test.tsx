import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { DocVersionInfo } from '../api/reviews';
import { PlacementState } from '../api/threads';
import { boxMarkdown, typeInBox } from '../commentEditor/testing';
import type { SourceHighlight } from '../frame/messages';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { Author } from '../protogen/shit/app/v1/thread_pb';
import { ScriptedReview } from './scriptedReview';
import {
  busyText,
  commentMessage,
  commentOf,
  commentOnSpec,
  doc,
  fromChip,
  fromFrame,
  frameReady,
  lastChanges,
  lastRender,
  liveScreen,
  media,
  nextCall,
  offline,
  reviewOf,
  settle,
  showChanges,
  showScreen,
  threadMessage,
  versionChip,
} from './screenTesting';

const v2 = '# Spec\n\nFirst.\n\nSecond.\n';
const v5 = '# Spec\n\nFirst, revised.\n\nSecond.\n\nThird.\n';

const info = (number: bigint): DocVersionInfo => ({ number, hash: `hash${number}`, recordedAt: new Date('2026-12-06T10:00:00Z') });

// The screen of r1 at v3, last shown at v2 (or at v3, on a browser that never showed the doc), with its
// frame ready and its version list open, on a desktop unless on a phone. whileListing runs once they're
// asked for and before they're in.
async function listed({ neverShown = false, wide = true, whileListing = () => {} } = {}) {
  media({ wide });
  const { review, posted } = liveScreen([], { revision: 9n, doc: doc(3n, v5) }, neverShown ? {} : { lastShown: doc(2n, v2) });
  expect(versionChip()).toHaveTextContent(/^v3/);
  fromChip('All versions');
  const listing = await nextCall(review, 'listVersions');
  whileListing();
  await settle(() => listing.answer([info(1n), info(2n), info(3n)]));
  expect(review.calls.filter((c) => c.method === 'listVersions')).toHaveLength(1);
  const list = screen.getByRole(wide ? 'complementary' : 'dialog', { name: 'Versions' });
  within(list).getAllByRole('listitem');
  return { review, posted, list };
}

// Answers the page's next fetch of a version, which must be number's, with content.
async function fetched(review: ScriptedReview, number: bigint, content: string, placements: Parameters<typeof doc>[2] = []) {
  const call = await nextCall(review, 'getVersion');
  expect(call.args).toEqual([number]);
  await settle(() => call.answer(doc(number, content, placements)));
}

// Opens v1 from the list, fetched, and returns its navigator.
async function openV1(review: ScriptedReview, list: HTMLElement) {
  act(() => within(list).getByRole('button', { name: /^v1/ }).click());
  await fetched(review, 1n, '# Spec\n\nFirst draft.\n');
  return screen.getByRole('region', { name: 'Version' });
}

describe('the versions', () => {
  it('are listed when opened, marking the one shown and the one last seen here', async () => {
    const { list } = await listed();
    const items = within(list).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatch(/^v3.*Showing$/);
    expect(items[1]).toMatch(/^v2.*Last seen on this device$/);
    expect(items[2]).toMatch(/^v1/);
  });

  it('say with a swipe that they’re being listed, and that one is opening', async () => {
    let listing: HTMLElement | null = null;
    const { review, list } = await listed({ whileListing: () => (listing = busyText(screen.getByText('Listing the versions…'))) });
    expect(listing).not.toBeNull();
    act(() => within(list).getByRole('button', { name: /^v1/ }).click());
    const call = await nextCall(review, 'getVersion');
    expect(busyText(screen.getByText('Opening the version…'))).not.toBeNull();
    await settle(() => call.answer(doc(1n, '# Spec\n\nFirst draft.\n')));
    expect(screen.getByRole('region', { name: 'Version' })).toHaveTextContent(/^v1/);
    expect(screen.queryByText('Opening the version…')).not.toBeInTheDocument();
  });

  it('on a desktop take the threads column’s place, with no backdrop, until closed or Escape, then give it back', async () => {
    const { list } = await listed();
    const threads = () => screen.queryByRole('complementary', { name: 'Threads beside the doc' });
    const versions = () => screen.queryByRole('complementary', { name: 'Versions' });
    expect(threads()).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.querySelector('.sheet-backdrop')).toBeNull();

    act(() => within(list).getByRole('button', { name: 'Close' }).click());
    expect(versions()).not.toBeInTheDocument();
    expect(threads()).toBeInTheDocument();

    fromChip('All versions');
    expect(threads()).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(versions()).not.toBeInTheDocument();
    expect(threads()).toBeInTheDocument();

    // All threads takes the place back from them.
    fromChip('All versions');
    act(() => screen.getByRole('button', { name: 'Threads (0)' }).click());
    expect(versions()).not.toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'All threads' })).toBeInTheDocument();
  });

  it('on a desktop stay open while the owner opens versions, compares and goes back', async () => {
    const { review, list } = await listed();
    const showing = () => within(list).getByText('Showing').closest('li');
    expect(await openV1(review, list)).toHaveTextContent(/^v1/);
    expect(showing()).toHaveTextContent(/^v1/);

    const [from, to] = within(list).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(from, { target: { value: '1' } });
    fireEvent.change(to, { target: { value: '2' } });
    act(() => within(list).getByRole('button', { name: 'Compare' }).click());
    const changes = await screen.findByRole('region', { name: 'Changes' });
    expect(changes).toHaveTextContent('Changes from v1 to v2');
    expect(showing()).toHaveTextContent(/^v2/);

    act(() => within(changes).getByRole('button', { name: 'Close' }).click());
    expect(screen.queryByRole('region', { name: 'Changes' })).not.toBeInTheDocument();
    expect(showing()).toHaveTextContent(/^v3/);
    expect(screen.getByRole('complementary', { name: 'Versions' })).toBe(list);
  });

  it('are listed again when a version comes while they are open', async () => {
    const { review, list } = await listed();
    act(() => review.event({ kind: 'docChanged', doc: doc(4n, `${v5}\nFourth.\n`) }));
    const listing = await nextCall(review, 'listVersions');
    await settle(() => listing.answer([info(1n), info(2n), info(3n), info(4n)]));
    expect(within(list).getAllByRole('listitem')).toHaveLength(4);
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent(/^v4.*Showing$/);
  });

  it('are listed again after a listing failed, and listed once for the chip’s menu and All versions', async () => {
    media({ wide: true });
    const { review } = liveScreen([], { revision: 9n, doc: doc(3n, v5) }, { lastShown: doc(2n, v2) });
    const listings = () => review.calls.filter((c) => c.method === 'listVersions');
    expect(versionChip()).toHaveTextContent(/^v3/);
    const menu = () => screen.getByRole('menu', { name: 'Version' });

    act(() => versionChip().click());
    const failed = await nextCall(review, 'listVersions');
    await settle(() => failed.refuse(ErrorCode.INTERNAL, 'disk full'));
    expect(screen.getByRole('alert')).toHaveTextContent("The versions can't be listed: disk full");

    act(() => versionChip().click());
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    act(() => versionChip().click());
    const listing = await nextCall(review, 'listVersions');
    await settle(() => listing.answer([info(1n), info(2n), info(3n)]));
    expect(within(menu()).getAllByRole('menuitem', { name: /^v\d/ })).toHaveLength(3);

    await act(async () => within(menu()).getByRole('menuitem', { name: 'All versions' }).click());
    expect(within(screen.getByRole('complementary', { name: 'Versions' })).getAllByRole('listitem')).toHaveLength(3);
    expect(listings()).toHaveLength(2);
  });

  it('on a phone are a sheet over the doc, which opening a version closes', async () => {
    const { review, list } = await listed({ wide: false });
    expect(document.querySelector('.sheet-backdrop')).not.toBeNull();
    act(() => within(list).getByRole('button', { name: /^v1/ }).click());
    expect(screen.queryByRole('dialog', { name: 'Versions' })).not.toBeInTheDocument();
    expect(document.querySelector('.sheet-backdrop')).toBeNull();
    await fetched(review, 1n, '# Spec\n\nFirst draft.\n');
    expect(screen.getByRole('region', { name: 'Version' })).toHaveTextContent(/^v1/);
  });

  it('open an older version read-only, fetched, with its threads where the instance placed them', async () => {
    const { review, posted, list } = await listed();
    act(() => within(list).getByRole('button', { name: /^v1/ }).click());
    await fetched(review, 1n, '# Spec\n\nFirst draft.\n', [
      { thread: 7n, version: 1n, state: PlacementState.UNCHANGED, start: 8, end: 13 },
      { thread: 8n, version: 1n, state: PlacementState.DETACHED, start: 0, end: 0 },
    ]);
    expect(screen.getByRole('region', { name: 'Version' })).toHaveTextContent(/^v1, recorded .*, read-only/);
    await waitFor(() => expect(lastRender(posted)?.source).toBe('# Spec\n\nFirst draft.\n'));
    expect(posted.filter((m) => (m as { kind: string }).kind === 'highlight').at(-1)).toMatchObject({
      highlights: [{ id: 'thread-7', seed: '7', kind: 'thread', start: 8, end: 13 }],
    });

    act(() => screen.getByRole('button', { name: 'Back to latest' }).click());
    await waitFor(() => expect(lastRender(posted)?.source).toBe(v5));
  });

  it('on a desktop have their navigator in the review bar’s line’s place, over the notice slot, and give the line back as it was once closed', async () => {
    const { review, list } = await listed();
    const header = document.querySelector<HTMLElement>('header.app-header')!;
    const line = header.querySelector('.app-header-bar')!;
    act(() => within(header).getByRole('button', { name: 'Source' }).click());
    const version = await openV1(review, list);
    expect(header).toContainElement(version);
    expect(line).not.toBeVisible();
    expect(version.closest('.header-navigator')!.compareDocumentPosition(header.querySelector('.notice-slot')!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    act(() => within(version).getByRole('button', { name: 'Compare with latest' }).click());
    const changes = await within(header).findByRole('region', { name: 'Changes' });
    expect(line).not.toBeVisible();
    act(() => within(changes).getByRole('button', { name: 'Close' }).click());
    expect(line).toBeVisible();
    expect(header.querySelector('.header-navigator')).toBeEmptyDOMElement();
    expect(within(header).getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('on a phone have their navigator in the bottom bar’s place, the chip in the bar reading what’s shown, and give the bottom bar back once closed', async () => {
    const { review, list } = await listed({ neverShown: true, wide: false });
    const version = await openV1(review, list);
    expect(version.parentElement).toHaveClass('bottom-bar');
    expect(version.parentElement).toHaveAttribute('data-covers', 'bottom');
    expect(screen.queryByRole('navigation', { name: 'Threads' })).not.toBeInTheDocument();
    expect(versionChip()).toHaveTextContent(/^v1 ▾$/);
    expect(versionChip()).toHaveClass('new');

    act(() => within(version).getByRole('button', { name: 'Compare with latest' }).click());
    const changes = await screen.findByRole('region', { name: 'Changes' });
    expect(changes.parentElement).toHaveClass('bottom-bar');
    expect(versionChip()).toHaveTextContent(/^v1→v3 ▾$/);
    act(() => within(changes).getByRole('button', { name: 'Close' }).click());
    expect(screen.getByRole('navigation', { name: 'Threads' })).toBeVisible();
    expect(versionChip()).toHaveTextContent(/^v3 · /);
    expect(versionChip()).not.toHaveClass('new');
  });

  it('compare any two, fetching only those not at hand', async () => {
    const { review, posted, list } = await listed();
    const [from, to] = within(list).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(from, { target: { value: '1' } });
    fireEvent.change(to, { target: { value: '2' } });
    act(() => within(list).getByRole('button', { name: 'Compare' }).click());
    await fetched(review, 1n, '# Spec\n\nFirst.\n');

    expect(screen.getByRole('region', { name: 'Changes' })).toHaveTextContent('Changes from v1 to v2');
    await waitFor(() => expect(lastRender(posted)?.source).toBe(v2));
    expect(lastChanges(posted)!.map((c) => [v2.slice(c.start, c.end), c.removed])).toEqual([['\nSecond.\n', '']]);
    expect(review.calls.filter((c) => c.method === 'getVersion').map((c) => c.args[0])).toEqual([1n]);
    act(() => within(screen.getByRole('region', { name: 'Changes' })).getByRole('button', { name: 'Close' }).click());
    await waitFor(() => expect(lastRender(posted)?.source).toBe(v5));
  });

  it('compare two not at hand, fetching each once', async () => {
    const { review, posted, list } = await listed({ neverShown: true });
    const [from, to] = within(list).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(from, { target: { value: '1' } });
    fireEvent.change(to, { target: { value: '2' } });
    act(() => within(list).getByRole('button', { name: 'Compare' }).click());
    for (const content of ['# Spec\n\nFirst.\n', v2]) {
      const call = await nextCall(review, 'getVersion');
      await settle(() => call.answer(doc(call.args[0] as bigint, content)));
    }

    await waitFor(() => expect(lastRender(posted)?.source).toBe(v2));
    expect(review.calls.filter((c) => c.method === 'getVersion').map((c) => c.args[0])).toEqual([1n, 2n]);
  });

  it('open the one last seen here fetched, with the threads placed in it since it was shown', async () => {
    const { review, posted, list } = await listed();
    act(() => within(list).getByRole('button', { name: /^v2/ }).click());
    await fetched(review, 2n, v2, [{ thread: 9n, version: 2n, state: PlacementState.UNCHANGED, start: 8, end: 14 }]);
    expect(screen.getByRole('region', { name: 'Version' })).toHaveTextContent(/^v2, recorded/);
    await waitFor(() => expect(lastRender(posted)?.highlights).toEqual([{ id: 'thread-9', seed: '9', kind: 'thread', start: 8, end: 14 }]));
  });

  it('offline, are the latest and the one last seen here, which open from what the browser keeps', async () => {
    const review = new ScriptedReview({ review: reviewOf([], { doc: doc(3n, v5) }), lastShown: doc(2n, v2), status: 'offline' });
    showScreen(review, { props: offline });
    expect(screen.getByRole('status', { name: 'Viewing the offline version' })).toBeInTheDocument();
    const posted = frameReady();
    fromChip('All versions');
    const list = screen.getByRole('complementary', { name: 'Versions' });
    const items = within(list).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatch(/^v3.*Showing$/);
    expect(items[1]).toMatch(/^v2.*Last seen on this device$/);

    act(() => within(list).getByRole('button', { name: /^v2/ }).click());
    expect(screen.getByRole('region', { name: 'Version' })).toHaveTextContent(/^v2, recorded/);
    await waitFor(() => expect(lastRender(posted)?.source).toBe(v2));
  });

  it('offline, lead back to the latest from a comparison with one not at hand', async () => {
    const start5 = v5.indexOf('First, revised.');
    const cached = {
      ...reviewOf([], { doc: doc(3n, v5) }),
      threads: [
        {
          id: 7n,
          kind: 'comment' as const,
          anchor: { version: 1n, start: 8, end: 14, quote: 'First.' },
          placement: { thread: 7n, version: 3n, state: PlacementState.EDITED, start: start5, end: start5 + 15 },
          createdAt: new Date('2026-12-06T09:00:00Z'),
          comments: [{ id: 1n, thread: 7n, author: 'owner' as const, text: 'Why?', createdAt: new Date('2026-12-06T09:00:00Z'), pickedUp: true }],
        },
      ],
    };
    const review = new ScriptedReview({ review: cached, lastShown: doc(2n, v2), status: 'offline' });
    showScreen(review, { props: offline });
    const posted = frameReady();
    const card = () => screen.getByRole('article', { name: 'Thread on “First.”' });
    act(() => card().click());
    act(() => within(card()).getByRole('button', { name: 'Compare' }).click());
    act(() => within(card()).getByRole('button', { name: 'Show in doc' }).click());

    const notice = screen.getByText('Older versions open while shit is reachable.').closest<HTMLElement>('[role="status"]')!;
    act(() => within(notice).getByRole('button', { name: 'Back to the latest version' }).click());
    expect(screen.queryByText('Older versions open while shit is reachable.')).not.toBeInTheDocument();
    await waitFor(() => expect(lastRender(posted)?.source).toBe(v5));
  });
});

describe('threads', () => {
  it('work on the latest version while its changes show, and are neither drawn nor made on an older one', async () => {
    const { review, posted } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    const placed = (version: bigint) => [{ thread: 7n, version, state: PlacementState.UNCHANGED, start: 2, end: 6 }];
    act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3, longer', placed(3n)) }));
    await showChanges();

    const lastHighlights = () =>
      (posted.filter((m) => ['render', 'highlight'].includes((m as { kind: string }).kind)).at(-1) as { highlights: SourceHighlight[] }).highlights;
    const select = () => {
      const { seq } = posted.filter((m) => (m as { kind: string }).kind === 'render').at(-1) as { seq: number };
      fromFrame({ kind: 'selection', seq, selection: { start: 2, end: 6, rect: { top: 10, left: 5, width: 30, height: 16 }, focus: { top: 10, left: 35, width: 0, height: 16 }, handles: [] } });
    };
    expect(lastChanges(posted)).toHaveLength(1);
    expect(lastHighlights()).toEqual([{ id: 't7', seed: '7', kind: 'thread', start: 2, end: 6, opens: true }]);
    expect(screen.getByRole('article', { name: 'Thread on “Spec”' })).toBeInTheDocument();
    select();
    expect(screen.getByRole('button', { name: 'Comment' })).toBeInTheDocument();
    const report = (id: string) => {
      const { seq } = posted.filter((m) => (m as { kind: string }).kind === 'render').at(-1) as { seq: number };
      fromFrame({ kind: 'positions', seq, positions: [{ id, rects: [{ top: 40, left: 0, width: 100, height: 16 }] }] });
    };
    report('t7');
    act(() => screen.getByRole('article', { name: 'Thread on “Spec”' }).click());
    // The change stepped to is revealed once: the thread opened reveals its passage instead, and an agent's
    // reply doesn't scroll the change's box back to it.
    act(() => review.event({ kind: 'commentAdded', comment: commentOf(commentMessage(2n, Author.AGENT, 'Speed.')) }));
    expect(screen.getByText('Speed.')).toBeInTheDocument();
    expect(posted.flatMap((m) => ((m as { kind: string }).kind === 'reveal' ? [(m as { id: string }).id] : []))).toEqual(['change-0', 't7']);
    typeInBox(screen.getByRole('textbox', { name: 'Reply' }), 'This read better in v2');

    // Back on the latest version, the versions open from the chip's All versions.
    act(() => screen.getByRole('button', { name: 'Done' }).click());
    fromChip('All versions');
    const listing = await nextCall(review, 'listVersions');
    await settle(() => listing.answer());
    const versions = screen.getByRole('complementary', { name: 'Versions' });
    act(() => within(versions).getByRole('button', { name: /^v2/ }).click());
    const fetching = await nextCall(review, 'getVersion');
    expect(fetching.args).toEqual([2n]);
    await settle(() => fetching.answer(doc(2n, '# Spec v2', placed(2n))));

    // The same frame shows it, with the threads where the instance placed them in it, and nothing to work on them.
    expect(lastRender(posted)?.source).toBe('# Spec v2');
    report('thread-7');
    expect(lastHighlights()).toEqual([{ id: 'thread-7', seed: '7', kind: 'thread', start: 2, end: 6 }]);
    expect(screen.queryByRole('article', { name: 'Thread on “Spec”' })).not.toBeInTheDocument();
    select();
    expect(screen.queryByRole('button', { name: 'Comment' })).not.toBeInTheDocument();
    const revealed = posted.filter((m) => (m as { kind: string }).kind === 'reveal').length;
    for (const id of ['thread-7', 't7']) fromFrame({ kind: 'highlight-click', id });
    expect(posted.filter((m) => (m as { kind: string }).kind === 'reveal')).toHaveLength(revealed);

    act(() => within(versions).getByRole('button', { name: 'Close' }).click());
    act(() => screen.getByRole('button', { name: 'Back to latest' }).click());
    expect(lastRender(posted)?.source).toBe('# Spec v3, longer');
    expect(screen.getByRole('article', { name: 'Thread on “Spec”' })).toBeInTheDocument();
    // What the owner was typing stays.
    expect(boxMarkdown(screen.getByRole('textbox', { name: 'Reply' }))).toBe('This read better in v2');
  });

  it('on a desktop take the column back from the versions when a highlight is clicked or a comment started, and Escape in the doc closes them', async () => {
    const { review } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    const versions = () => screen.queryByRole('complementary', { name: 'Versions' });
    const cards = () => screen.queryAllByRole('article', { name: 'Thread on “Spec”' });
    const openVersions = async () => {
      fromChip('All versions');
      await nextCall(review, 'listVersions');
      expect(cards()).toHaveLength(0);
    };

    await openVersions();
    fromFrame({ kind: 'highlight-click', id: 't7' });
    expect(versions()).not.toBeInTheDocument();
    expect(cards()).toHaveLength(1);

    await openVersions();
    commentOnSpec('A new one');
    expect(versions()).not.toBeInTheDocument();
    // The comment is sent, and shows as a second card on the same passage.
    expect((await nextCall(review, 'createThread')).args).toEqual([{ version: 2n, start: 2, end: 6, quote: 'Spec' }, 'A new one']);
    expect(screen.getByText('Sending…')).toBeInTheDocument();
    expect(cards()).toHaveLength(2);

    await openVersions();
    fromFrame({ kind: 'escape' });
    expect(versions()).not.toBeInTheDocument();
    expect(cards()).toHaveLength(2);
    // Listed once for the version, however many times they open.
    expect(review.calls.filter((c) => c.method === 'listVersions')).toHaveLength(1);
  });
});
