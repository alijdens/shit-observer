import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { DocVersion, DocVersionInfo } from '../api/reviews';
import type { Thread } from '../api/threads';
import type { FrameChange, FrameStruck } from '../frame/messages';
import { ScriptedReview } from './scriptedReview';
import {
  doc,
  frameReady,
  fromChip,
  fromFrame,
  lastChanges,
  lastRender,
  liveScreen,
  location,
  media,
  nextCall,
  offline,
  reviewOf,
  settle,
  showChanges,
  showScreen,
  versionChip,
  versionNews,
} from './screenTesting';

const v2 = '# Spec\n\nFirst.\n\nSecond.\n';
const v3 = '# Spec\n\nFirst.\n\nSecond, revised.\n';
const v4 = `${v3}\nThird.\n`;
const v5 = '# Spec\n\nFirst, revised.\n\nSecond.\n\nThird.\n';

const kind = (m: unknown) => (m as { kind: string }).kind;
type Flashed = { seq: number; words: { start: number; end: number }[]; removed: FrameChange[]; struck: FrameStruck[] };
// Alone, or with the render of the version they're about.
const flashes = (posted: unknown[]) =>
  posted.flatMap((m) => {
    const { seq, flash } = m as { seq: number; flash?: Flashed };
    return kind(m) === 'flash' ? [m as Flashed] : kind(m) === 'render' && flash ? [{ ...flash, seq }] : [];
  });
const glowing = (posted: unknown[], source: string) => flashes(posted).map((f) => f.words.map((r) => source.slice(r.start, r.end)));
// The passages each flash shows leaving, where they were and what they held.
const leaving = (posted: unknown[], source: string) => flashes(posted).map((f) => f.removed.map((c) => [source.slice(c.start), c.removed]));
const arrives = (review: ScriptedReview, number: bigint, content: string) => act(() => review.event({ kind: 'docChanged', doc: doc(number, content) }));
const shows = (posted: unknown[], source: string) => waitFor(() => expect(lastRender(posted)?.source).toBe(source));
const versionInfo = (number: bigint): DocVersionInfo => ({ number, hash: `hash${number}`, recordedAt: new Date('2026-12-06T10:00:00Z') });

// The screen of r1, live at v2 and showing it, with its frame ready.
const live = () => liveScreen([], { doc: doc(2n, v2) });

describe('what changed', () => {
  // The screen of r1 at v5, revision 9, last shown at v2.
  const atV5 = () => liveScreen([], { revision: 9n, doc: doc(5n, v5) }, { lastShown: doc(2n, v2) });

  it('diffs the latest version against the one last shown on this browser, fetching no version', () => {
    const { review, posted } = atV5();
    expect(versionChip()).toHaveTextContent('v5 · 3 new');
    expect(lastRender(posted)).toMatchObject({ source: v5, changes: [] });
    fromChip('Show the 2 changes since you last looked');

    expect(screen.getByRole('region', { name: 'Changes' })).toHaveTextContent('Changes since v2, the version you last saw on this device, up to v5');
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    const changes = lastChanges(posted)!;
    expect(changes.map((c) => [v5.slice(c.start, c.end), c.removed])).toEqual([
      ['First, revised.\n', 'First.\n'],
      ['\nThird.\n', ''],
    ]);
    // The chip's menu lists the versions as it opens, and fetches none.
    expect(review.calls.map((c) => c.method)).toEqual(['listVersions']);

    act(() => screen.getByRole('button', { name: 'Next change' }).click());
    expect(screen.getByText('2 of 2')).toBeInTheDocument();
    act(() => screen.getByRole('button', { name: 'Hide highlights' }).click());
    expect(lastChanges(posted)).toEqual([]);
    act(() => screen.getByRole('button', { name: 'Show highlights' }).click());
    expect(lastChanges(posted)).toHaveLength(2);
  });

  it('brings the change stepped to into view, instantly when the browser asks for reduced motion', async () => {
    media({ reducedMotion: true });
    const scrollTo = vi.spyOn(window, 'scrollTo');
    const { posted } = atV5();
    await showChanges();

    const { seq } = posted.at(-1) as { seq: number };
    expect(posted.at(-1)).toEqual({ kind: 'reveal', seq, id: 'change-0' });
    fromFrame({ kind: 'positions', seq, positions: [{ id: 'change-0', rects: [{ top: 2000, left: 0, width: 100, height: 16 }] }], revealed: 'change-0' });
    expect(scrollTo.mock.calls).toEqual([[{ top: 2000 - window.innerHeight / 3, behavior: 'instant' }]]);
  });

  it('marks the chip for a version that comes while reading, opening nothing, and Done marks it shown', () => {
    const { review, posted } = liveScreen([], { doc: doc(2n, v2) });

    act(() => review.event({ kind: 'docChanged', doc: doc(3n, v2.replace('Second.', 'Second, revised.')) }));
    expect(versionChip()).toHaveTextContent('v3 · 1 new');
    expect(versionNews()).toHaveTextContent('The agent changed the doc: v2 → v3, 1 passage changed.');
    expect(versionNews()).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('region', { name: 'Changes' })).not.toBeInTheDocument();
    expect(lastChanges(posted)).toEqual([]);
    expect(review.view.lastShown?.number).toBe(2n);

    fromChip('Show the 1 change since you last looked');
    expect(lastChanges(posted)).toEqual([{ id: 'change-0', start: 16, end: 33, removed: 'Second.\n' }]);
    // The navigator has the bar's place, the chip with it, and the chip's focus until it's closed.
    expect(within(screen.getByRole('banner')).queryByRole('button', { name: /^v\d/ })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Changes' })).toHaveFocus();

    act(() => screen.getByRole('button', { name: 'Done' }).click());
    expect(versionChip()).toHaveFocus();
    expect(screen.queryByRole('region', { name: 'Changes' })).not.toBeInTheDocument();
    expect(versionChip()).not.toHaveClass('new');
    expect(versionChip()).toHaveTextContent(/^v3 · /);
    expect(lastChanges(posted)).toEqual([]);
    expect(review.view.lastShown?.number).toBe(3n);
  });

  it('on a phone have their navigator in the bottom bar’s place, the chip in the bar reading from the version last shown to the latest', async () => {
    media({ wide: false });
    atV5();
    await showChanges();
    const changes = screen.getByRole('region', { name: 'Changes' });
    expect(changes.parentElement).toHaveClass('bottom-bar');
    expect(screen.queryByRole('navigation', { name: 'Threads' })).not.toBeInTheDocument();
    expect(versionChip()).toHaveTextContent(/^v2→v5 ▾$/);
    expect(versionChip()).toHaveClass('new');

    act(() => within(changes).getByRole('button', { name: 'Done' }).click());
    expect(screen.getByRole('navigation', { name: 'Threads' })).toBeVisible();
    expect(versionChip()).toHaveTextContent(/^v5 · /);
  });

  it('open from a link that asks for them, once the instance’s version is in, and the link stops asking', async () => {
    // The cached review, at the version last shown, until the instance's comes.
    const review = new ScriptedReview({ review: reviewOf([], { doc: doc(2n, v2) }), status: 'opening' });
    showScreen(review, { path: '/r/r1?changes' });
    expect(screen.queryByRole('region', { name: 'Changes' })).not.toBeInTheDocument();
    expect(location()).toBe('/r/r1?changes');

    act(() => {
      review.replace(reviewOf([], { revision: 9n, doc: doc(5n, v5) }));
      review.setStatus('live');
    });
    expect(screen.getByRole('region', { name: 'Changes' })).toHaveTextContent('Changes since v2, the version you last saw on this device, up to v5');
    await waitFor(() => expect(location()).toBe('/r/r1'));
  });

  it('starts from the version shown first on a browser that never showed the doc', () => {
    // Opened with nothing known, so that the review comes with no version last shown.
    const review = new ScriptedReview({});
    review.replace(reviewOf());
    showScreen(review);
    expect(lastRender(frameReady())).toMatchObject({ source: '# Spec v2', changes: [] });
    expect(versionChip()).not.toHaveClass('new');
    expect(review.view.lastShown?.number).toBe(2n);
  });
});

describe('changes since your last comment', () => {
  const t = (min: number) => new Date(Date.UTC(2026, 11, 6, 10, min));
  const info = (number: bigint, min: number): DocVersionInfo => ({ number, hash: `hash${number}`, recordedAt: t(min) });
  const recorded = (number: bigint, min: number, content: string): DocVersion => ({ ...doc(number, content), recordedAt: t(min) });
  const comment = (id: bigint, thread: bigint, author: 'owner' | 'agent', min: number) => ({ id, thread, author, text: 'x', createdAt: t(min), pickedUp: false });
  const thread = (id: bigint, comments: ReturnType<typeof comment>[], resolved?: Thread['resolved']): Thread => ({
    id,
    kind: 'comment',
    anchor: { version: 1n, start: 2, end: 6, quote: 'Spec' },
    createdAt: t(0),
    comments,
    ...(resolved && { resolved }),
  });

  it('compares the version current when the owner last commented, on any thread, with the latest', async () => {
    const threads = [thread(7n, [comment(1n, 7n, 'owner', 5), comment(2n, 7n, 'agent', 18)]), thread(8n, [comment(3n, 8n, 'owner', 15)], { by: 'owner', at: new Date(0) })];
    const review = new ScriptedReview({ review: { ...reviewOf([], { revision: 9n, doc: recorded(4n, 30, v5) }), threads } });
    showScreen(review);
    const posted = frameReady();
    // The menu's listing, which the comparison waits for.
    fromChip('Changes since your last comment');

    const listing = await nextCall(review, 'listVersions');
    await settle(() => listing.answer([info(1n, 0), info(2n, 10), info(3n, 20), info(4n, 30)]));
    const fetch = await nextCall(review, 'getVersion');
    expect(fetch.args).toEqual([2n]);
    await settle(() => fetch.answer(recorded(2n, 10, v2)));

    expect(screen.getByRole('region', { name: 'Changes' })).toHaveTextContent('Changes from v2 to v4');
    expect(lastChanges(posted)!.map((c) => [v5.slice(c.start, c.end), c.removed])).toEqual([
      ['First, revised.\n', 'First.\n'],
      ['\nThird.\n', ''],
    ]);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('drops versions listed after the owner moved on, and compares up to a version that came while they were listed', async () => {
    const threads = [thread(7n, [comment(1n, 7n, 'owner', 15)])];
    const review = new ScriptedReview({ review: { ...reviewOf([], { revision: 9n, doc: recorded(4n, 30, v5) }), threads }, lastShown: doc(2n, v2) });
    showScreen(review);
    const menu = () => screen.getByRole('menu', { name: 'Version' });

    expect(versionChip()).toHaveTextContent(/^v4/);
    fromChip('Changes since your last comment');
    const first = await nextCall(review, 'listVersions');
    act(() => within(menu()).getByRole('menuitem', { name: /since you last looked/ }).click());
    await settle(() => first.answer([info(1n, 0), info(2n, 10), info(4n, 30)]));
    expect(screen.getByRole('region', { name: 'Changes' })).toHaveTextContent(/^Changes since v2/);

    act(() => screen.getByRole('button', { name: 'Done' }).click());
    act(() => review.event({ kind: 'docChanged', doc: recorded(5n, 40, `${v5}\nFourth.\n`) }));
    expect(versionChip()).toHaveTextContent(/^v5/);
    fromChip('Changes since your last comment');
    const second = await nextCall(review, 'listVersions');
    act(() => review.event({ kind: 'docChanged', doc: recorded(6n, 50, `${v5}\nFifth.\n`) }));
    expect(versionNews()).toHaveTextContent('→ v6');
    // The open menu lists them again for v6, which isn't answered.
    await waitFor(() => expect(review.waiting('listVersions')).toHaveLength(2));
    await settle(() => second.answer([info(1n, 0), info(2n, 10), info(4n, 30), info(5n, 40)]));
    const fetch = await nextCall(review, 'getVersion');
    expect(fetch.args).toEqual([2n]);
    await settle(() => fetch.answer(recorded(2n, 10, v2)));
    expect(screen.getByRole('region', { name: 'Changes' })).toHaveTextContent('Changes from v2 to v6');
  });

  it('offline, compares from the version last shown when the latest follows it and the owner commented between them', () => {
    const cached = { ...reviewOf([], { doc: recorded(3n, 20, v5) }), threads: [{ ...thread(7n, [comment(1n, 7n, 'owner', 15)]), anchor: { version: 2n, start: 2, end: 6, quote: 'Spec' }, createdAt: t(15) }] };
    const review = new ScriptedReview({ review: cached, lastShown: recorded(2n, 10, v2), status: 'offline' });
    showScreen(review, { props: { versions: undefined, openLinked: undefined, connection: 'server-unreachable' } });
    expect(versionChip()).toHaveTextContent('v3 · 1 new');
    fromChip('Changes since your last comment');
    expect(screen.getByRole('region', { name: 'Changes' })).toHaveTextContent('Changes from v2 to v3');
  });
});

describe('changed passages glow', () => {
  it('on what a version arriving live changed since the version on screen, with its render, with what it removed leaving', async () => {
    const { review, posted } = live();
    arrives(review, 3n, v3);
    await shows(posted, v3);
    expect(glowing(posted, v3)).toEqual([[', revised']]);
    // What replaced it takes its place, so nothing leaves.
    expect(leaving(posted, v3)).toEqual([[]]);
    // So the frame lays out what leaves as it lays out the version.
    expect(lastRender(posted)).toHaveProperty('flash');
    expect(posted.filter((m) => kind(m) === 'flash')).toEqual([]);

    // Since v3, on screen, not since v2, last seen, which the chip still counts from.
    const next = '# Spec\n\nSecond, revised.\n\nThird.\n';
    arrives(review, 4n, next);
    await shows(posted, next);
    expect(glowing(posted, next)[1]).toEqual(['Third.']);
    expect(leaving(posted, next)[1]).toEqual([[next.slice(next.indexOf('Second')), 'First.\n']]);
    expect(versionNews()).toHaveTextContent('v2 → v4');
  });

  it('in Show changes too, which stays as it is', async () => {
    const { review, posted } = live();
    arrives(review, 3n, v3);
    await showChanges();
    arrives(review, 4n, v4);
    await shows(posted, v4);
    expect(glowing(posted, v4)).toEqual([[', revised'], ['Third.']]);
    expect(lastChanges(posted)!.map((c) => [v4.slice(c.start, c.end), c.removed])).toEqual([['Second, revised.\n\nThird.\n', 'Second.\n']]);
  });

  it('with nothing leaving in Show changes, which shows removed text already', async () => {
    const { review, posted } = live();
    arrives(review, 3n, v3);
    await showChanges();
    arrives(review, 4n, '# Spec\n\nSecond, revised.\n');
    await shows(posted, '# Spec\n\nSecond, revised.\n');
    expect(flashes(posted)).toHaveLength(1);
  });

  it('on nothing where text was only removed, which leaves', async () => {
    const { review, posted } = live();
    arrives(review, 3n, '# Spec\n\nFirst.\n');
    await shows(posted, '# Spec\n\nFirst.\n');
    expect(glowing(posted, '# Spec\n\nFirst.\n')).toEqual([[]]);
    expect(leaving(posted, '# Spec\n\nFirst.\n')).toEqual([[['', 'Second.\n']]]);
  });

  it('and words removed from a block that stays go with them, struck where they were', async () => {
    const { review, posted } = live();
    arrives(review, 3n, '# Spec\n\nFirst.\n\nSecond.\n\nLast, very last.\n');
    const next = '# Spec\n\nFirst.\n\nSecond.\n\nLast.\n';
    arrives(review, 4n, next);
    await shows(posted, next);
    expect(flashes(posted)[1]).toMatchObject({ struck: [{ at: next.indexOf('Last') + 4, runs: [{ text: ', very last', marks: [] }] }] });
  });

  it('not on an older version or a comparison, nor on coming back from one', async () => {
    const { review, posted } = live();
    const versions = async (numbers: bigint[]) => {
      fromChip('All versions');
      const listing = await nextCall(review, 'listVersions');
      await settle(() => listing.answer(numbers.map(versionInfo)));
      const list = screen.getByRole('complementary', { name: 'Versions' });
      within(list).getAllByRole('listitem');
      return list;
    };
    const fetched = async (version: DocVersion) => {
      const call = await nextCall(review, 'getVersion');
      expect(call.args).toEqual([version.number]);
      await settle(() => call.answer(version));
    };
    arrives(review, 3n, v3);
    await shows(posted, v3);

    let list = await versions([2n, 3n]);
    act(() => within(list).getByRole('button', { name: /^v2/ }).click());
    // Closed, so a version arriving doesn't list them again.
    act(() => within(list).getByRole('button', { name: 'Close' }).click());
    await fetched(doc(2n, v2));
    await shows(posted, v2);
    arrives(review, 4n, v4);
    expect(versionNews()).toHaveTextContent('v2 → v4');
    act(() => screen.getByRole('button', { name: 'Back to latest' }).click());
    await shows(posted, v4);

    list = await versions([2n, 3n, 4n]);
    const [from] = within(list).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(from, { target: { value: '2' } });
    act(() => within(list).getByRole('button', { name: 'Compare' }).click());
    act(() => within(list).getByRole('button', { name: 'Close' }).click());
    expect(screen.getByText('Changes from v2 to v4')).toBeInTheDocument();
    const v5 = `${v4}\nFourth.\n`;
    arrives(review, 5n, v5);
    // v4 is no longer the latest, so it's fetched.
    await fetched(doc(4n, v4));
    expect(versionNews()).toHaveTextContent('v2 → v5');
    act(() => screen.getByRole('button', { name: 'Close' }).click());
    await shows(posted, v5);
    expect(flashes(posted)).toHaveLength(1);
  });

  it('not for the version the page opens with, a newer snapshot replacing the cached one, or after a reconnect', async () => {
    const review = new ScriptedReview({ review: reviewOf([], { doc: doc(2n, v2) }), status: 'offline' });
    const { setProps } = showScreen(review, { props: offline });
    const posted = frameReady();
    await shows(posted, v2);
    act(() => {
      review.replace(reviewOf([], { revision: 4n, doc: doc(3n, v3) }));
      review.setStatus('live');
    });
    setProps({});
    await shows(posted, v3);

    act(() => review.setStatus('offline'));
    setProps(offline);
    expect(screen.getByRole('status', { name: 'Viewing the offline version' })).toBeInTheDocument();
    // Replayed on reconnecting, removing a passage, which doesn't leave either.
    act(() => {
      review.event({ kind: 'docChanged', doc: doc(4n, '# Spec\n\nFirst.\n') }, false);
      review.setStatus('live');
    });
    setProps({});
    await shows(posted, '# Spec\n\nFirst.\n');
    expect(flashes(posted)).toEqual([]);
  });

  it('not on coming back from a linked doc', async () => {
    const { review, posted } = live();
    arrives(review, 3n, v3);
    await shows(posted, v3);
    expect(flashes(posted)).toHaveLength(1);

    fromFrame({ kind: 'link', href: 'plan.md' });
    const opening = await nextCall(review, 'openFile');
    await settle(() => opening.answer({ kind: 'markdown', path: 'docs/specs/plan.md', content: '# Plan', sharedDoc: false, fragment: '', line: 0 }));
    expect(screen.getByText('plan.md')).toBeInTheDocument();
    // Taken in, while the linked doc shows.
    arrives(review, 4n, v4);
    act(() => screen.getByRole('link', { name: 'Back to spec.md' }).click());
    expect(screen.getByText('docs/specs/')).toBeInTheDocument();
    const again = frameReady();
    await shows(again, v4);
    expect(flashes(again)).toEqual([]);
  });

  it('while the tab is hidden, waits until it is shown, then glows what changed since the version on screen then', async () => {
    const { review, posted } = live();
    let visibility: DocumentVisibilityState = 'hidden';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    onTestFinished(() => void delete (document as { visibilityState?: unknown }).visibilityState);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));

    arrives(review, 3n, v3);
    await shows(posted, v3);
    arrives(review, 4n, v4);
    await shows(posted, v4);
    expect(flashes(posted)).toEqual([]);

    visibility = 'visible';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(glowing(posted, v4)).toEqual([['Second, revised.', 'Third.']]);
    expect(flashes(posted)[0].seq).toBe((lastRender(posted) as unknown as { seq: number }).seq);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(flashes(posted)).toHaveLength(1);
  });
});

// The frame keeps the place through what each version changed of the one on screen.
describe('the owner’s place', () => {
  // What the frame was told the last render changed of the source before it.
  const edits = (posted: unknown[]) => (lastRender(posted) as { edits?: unknown }).edits;
  const second = v2.indexOf('Second.');
  const v3Edits = [{ from: second, to: v2.length, start: second, end: v3.length }];

  it('is kept in a version arriving live, in the latest version and in Show changes', async () => {
    const { review, posted } = live();
    expect(edits(posted)).toBeUndefined();
    arrives(review, 3n, v3);
    await shows(posted, v3);
    expect(edits(posted)).toEqual(v3Edits);
    await showChanges();
    arrives(review, 4n, v4);
    await shows(posted, v4);
    expect(edits(posted)).toEqual([{ from: v3.length, to: v3.length, start: v3.length, end: v4.length }]);
  });

  it('is kept in a version that arrives while the tab is hidden', async () => {
    const { review, posted } = live();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    onTestFinished(() => void delete (document as { visibilityState?: unknown }).visibilityState);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    arrives(review, 3n, v3);
    await shows(posted, v3);
    expect(edits(posted)).toEqual(v3Edits);
  });

  it('is kept in a version replayed after a reconnect', async () => {
    const review = new ScriptedReview({ review: reviewOf([], { doc: doc(2n, v2) }), status: 'live' });
    const { setProps } = showScreen(review);
    const posted = frameReady();
    await shows(posted, v2);
    act(() => review.setStatus('offline'));
    setProps(offline);
    act(() => {
      review.event({ kind: 'docChanged', doc: doc(3n, v3) }, false);
      review.setStatus('live');
    });
    setProps({});
    await shows(posted, v3);
    expect(edits(posted)).toEqual(v3Edits);
  });

  it('isn’t kept in a version the owner switches to', async () => {
    const { review, posted } = live();
    fromChip('All versions');
    const listing = await nextCall(review, 'listVersions');
    await settle(() => listing.answer([versionInfo(1n), versionInfo(2n)]));
    const list = screen.getByRole('complementary', { name: 'Versions' });
    act(() => within(list).getByRole('button', { name: /^v1/ }).click());
    act(() => within(list).getByRole('button', { name: 'Close' }).click());
    const fetching = await nextCall(review, 'getVersion');
    await settle(() => fetching.answer(doc(1n, '# Spec\n\nFirst.\n')));
    await shows(posted, '# Spec\n\nFirst.\n');
    expect(edits(posted)).toBeUndefined();
    act(() => screen.getByRole('button', { name: 'Back to latest' }).click());
    await shows(posted, v2);
    expect(edits(posted)).toBeUndefined();
  });
});
