// A guest's page of a shared review: what it shows and
// offers on a desktop and on a phone, and what it says of what isn't shared.
import { act, fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { OpenFileRefusal_Reason } from '../api/files';
import { typeInBox } from '../commentEditor/testing';
import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import { card } from './agentActivityTesting';
import type { ScriptedReview } from './scriptedReview';
import {
  commentMessage,
  commentOnSpec,
  doc,
  fromFrame,
  liveScreen,
  location,
  nextCall,
  phone,
  settle,
  threadMessage,
  type LiveOptions,
  type ReviewOver,
  type ThreadInit,
} from './screenTesting';

const SHARING = { guest: true, shared: true, asksOwner: true, sendsOnArrival: false, ownerName: 'Sam' };

const resolvedThread = { ...threadMessage(8n, [commentMessage(2n, Author.OWNER, 'Settled', false, 8n)], PlacementState.UNCHANGED, 'Other'), resolvedBy: Author.OWNER };
const saying = (text: string) => threadMessage(7n, [commentMessage(1n, Author.AGENT, text)]);

// A guest's page of a review on which its owner could do everything.
const guests = (threads: ThreadInit[] = [saying('Why?')], over: ReviewOver = {}, o: LiveOptions = {}) =>
  liveScreen(threads, { agentName: 'Claude', listening: true, takesEdits: true, takesShares: true, unreadEdits: { count: 2, told: false }, sharing: SHARING, ...over }, { guestName: 'Ana', ...o });

// The agent changes the doc, live.
const docChanges = (review: ScriptedReview) =>
  act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3', review.review.doc!.placements.map((p) => ({ ...p, version: 3n }))) }));

const LAYOUTS = [
  { layout: 'a desktop', on: () => {}, opened: () => card('Spec') },
  { layout: 'a phone', on: phone, opened: () => screen.getByRole('dialog', { name: 'Thread' }) },
];

const press = (el: HTMLElement) => act(() => el.click());
const more = () => screen.getByRole('button', { name: 'More' });
const openMore = () => {
  act(() => more().click());
  return document.querySelector<HTMLElement>('.overflow-panel')!;
};
const notShared = () => screen.getByRole('status', { name: 'Not shared' });
const dismiss = () => act(() => within(notShared()).getByRole('button', { name: 'Dismiss' }).click());
const nameDialog = () => screen.getByRole('dialog', { name: 'Your name' });
const typeName = (value: string) => fireEvent.change(within(nameDialog()).getByRole('textbox', { name: 'Name on your comments' }), { target: { value } });
const saveName = () => settle(() => within(nameDialog()).getByRole('button', { name: 'Save name' }).click());

// What only the owner has, by the names of its controls.
const OWNERS = /^(v\d.*|Shared?( this review)?|Resolve|Reopen|Tell .*|Edit.*|Add.*here.*|Notify me|Let .* merge conflicts|Show in doc|All versions|Send to .*)$/;
const offered = () =>
  [...document.querySelectorAll<HTMLElement>('button, a[href], select, [role="switch"], [role="menuitem"], [tabindex="0"]')]
    .map((el) => el.getAttribute('aria-label') ?? el.textContent.trim())
    .filter((name) => OWNERS.test(name));

describe.each(LAYOUTS)('a guest’s page on $layout', ({ on, opened }) => {
  const openThread = () => {
    fromFrame({ kind: 'highlight-click', id: 't7' });
    return opened();
  };

  it('says whose review it is, beside whether the agent listens, and first in ⋯', () => {
    on();
    guests();
    const header = document.querySelector<HTMLElement>('.review-header')!;
    const by = header.querySelector('.shared-by')!;
    expect(by).toHaveTextContent('Shared by Sam');
    expect(by.previousElementSibling).toHaveTextContent('Claude listening');
    expect(openMore().querySelector('.overflow-items')!.firstElementChild).toHaveTextContent('Shared by Sam');
  });

  it('says it is shared by the owner while they gave no name, and nothing of comments waiting for the agent', () => {
    on();
    guests(undefined, { listening: false, sharing: { ...SHARING, ownerName: undefined } });
    const header = document.querySelector<HTMLElement>('.review-header')!;
    expect(header).toHaveTextContent('Shared by the owner');
    expect(header).toHaveTextContent('Claude busy');
    expect(header).not.toHaveTextContent('comments wait');
  });

  const selection = { start: 2, end: 6, rect: { top: 10, left: 5, width: 30, height: 16 }, focus: { top: 10, left: 35, width: 0, height: 16 }, handles: [] };

  // What of the owner's the page offers on an open thread and on a resolved one, with the mouse on a block and a sentence
  // selected, and in ⋯; and what it calls for them.
  function walk(over: ReviewOver = {}) {
    const { review, posted } = guests([saying('Why?'), resolvedThread], over);
    docChanges(review);
    openThread();
    const open = offered();
    press(screen.getByRole('button', { name: /^Threads/ }));
    press(screen.getByRole('tab', { name: /Resolved/ }));
    press(screen.getByRole('button', { name: /Other/ }));
    expect(screen.getAllByText(/Resolved by /).length).toBeGreaterThan(0);
    const resolved = offered();
    const { seq } = posted.findLast((m) => (m as { kind: string }).kind === 'render') as { seq: number };
    fromFrame({ kind: 'pointed', seq, over: true, id: null, line: null });
    fromFrame({ kind: 'hover', seq, block: { offset: 0, rect: { top: 0, left: 0, width: 100, height: 20 } }, gap: null, focused: null, moved: 'mouse' });
    fromFrame({ kind: 'selection', seq, selection });
    const onDoc = offered();
    openMore();
    return { offered: { open, resolved, onDoc, inMore: offered() }, calls: review.calls.map((c) => c.method) };
  }

  it('offers nothing that is the owner’s, in the bar, ⋯, the threads or the doc', () => {
    on();
    expect(walk()).toEqual({ offered: { open: [], resolved: [], onDoc: [], inMore: [] }, calls: [] });
  });

  it('is told apart so from the owner’s, which offers each there', () => {
    on();
    const { open, resolved, onDoc, inMore } = walk({ sharing: { ...SHARING, guest: false } }).offered;
    expect(open).toEqual(expect.arrayContaining(['Resolve', expect.stringMatching(/^v3/)]));
    expect(resolved).toContain('Reopen');
    expect(onDoc).toEqual(expect.arrayContaining(['Edit heading', expect.stringMatching(/^Tell Claude/)]));
    expect(inMore).toContainEqual(expect.stringMatching(/^Share/));
  });

  it.each([
    ['nothing for a guest', true, 0],
    ['the selection’s block for the owner', false, 1],
  ])('opens %s on Edit’s key', async (_, guest, opened) => {
    on();
    const { posted } = guests(undefined, { sharing: { ...SHARING, guest } });
    // Until it has read the drafts, the page edits nothing.
    await settle(() => {});
    fromFrame({ kind: 'selection', seq: 1, selection });
    act(() => void fireEvent.keyDown(document.body, { key: 'e' }));
    expect(posted.filter((m) => (m as { kind: string }).kind === 'edit-open')).toHaveLength(opened);
  });

  it('shows the doc as it is on a link to its changes', () => {
    on();
    const { posted } = guests([], {}, { path: '/r/r1?changes', lastShown: doc(1n, '# Spec v1') });
    expect(screen.queryByRole('region', { name: 'Changes' })).not.toBeInTheDocument();
    expect(posted.findLast((m) => (m as { kind: string }).kind === 'render')).not.toHaveProperty('changes.0');
    expect(location()).toBe('/r/r1');
  });

  it.each([
    ['nothing more for a guest', true, 0],
    ['the versions’ changes in the doc for the owner', false, 1],
  ])('compares a passage the agent rewrote with what was commented on, leading to %s', (_, guest, leads) => {
    on();
    const thread = { ...saying('Why?'), anchor: { version: 1n, start: 2n, end: 6n, quote: 'Specs' } };
    guests([{ ...thread, placement: { ...thread.placement!, state: PlacementState.EDITED } }], { sharing: { ...SHARING, guest } });
    fromFrame({ kind: 'highlight-click', id: 't7' });
    press(screen.getByRole('button', { name: 'Compare' }));
    expect(screen.queryAllByRole('button', { name: 'Show in doc' })).toHaveLength(leads);
  });

  it('says a version came, which no chip says', () => {
    on();
    const { review } = guests();
    expect(screen.queryByText('The doc changed.')).not.toBeInTheDocument();
    docChanges(review);
    expect(screen.getByText('The doc changed.').closest('[role="status"]')).toBeInTheDocument();
  });

  it('takes a comment on a passage and a reply', async () => {
    on();
    const { review } = guests();
    const thread = openThread();
    typeInBox(within(thread).getByRole('textbox', { name: 'Reply' }), 'Because');
    await settle(() => screen.getByRole('button', { name: 'Reply' }).click());
    expect((await nextCall(review, 'reply')).args).toEqual([7n, 'Because']);
    commentOnSpec('From Ana');
    expect((await nextCall(review, 'createThread')).args).toEqual([{ version: 2n, start: 2, end: 6, quote: 'Spec' }, 'From Ana']);
  });

  it('changes the name the guest comments under from ⋯, says so, and gives ⋯ the focus back', async () => {
    on();
    const { review } = guests();
    const change = within(openMore()).getByRole('button', { name: 'Change your name' });
    expect(change).toHaveAccessibleDescription('You comment as Ana');
    act(() => change.click());
    expect(within(nameDialog()).getByRole('textbox')).toHaveValue('Ana');
    typeName('  ');
    await saveName();
    expect(within(nameDialog()).getByRole('alert')).toHaveTextContent('Type your name first.');
    expect(within(nameDialog()).getByRole('textbox')).toHaveFocus();
    typeName(' Ana María ');
    await saveName();
    expect(screen.queryByRole('dialog', { name: 'Your name' })).not.toBeInTheDocument();
    expect(review.asGuest.naming!.name()).toBe('Ana María');
    expect(screen.getByText('You comment as Ana María now.').closest('[role="status"]')).toBeInTheDocument();
    expect(more()).toHaveFocus();
  });

  it('asks a guest whose browser kept no name for it on the first comment, which stays written', async () => {
    on();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const { review } = guests(undefined, {}, { guestName: null });
    commentOnSpec('From nobody yet');
    await settle(() => {});
    typeName('Ana');
    await saveName();
    const composer = screen.getByRole('form', { name: 'New comment' });
    expect(within(composer).getByRole('alert')).toHaveTextContent('Not sent: it needs your name. Give one, then send it again.');
    expect(within(composer).getByRole('textbox', { name: 'Comment' })).toHaveFocus();
    expect(review.calls).toEqual([]);
    await settle(() => screen.getByRole('button', { name: 'Comment' }).click());
    expect((await nextCall(review, 'createThread')).args[1]).toBe('From nobody yet');
  });

  it.each([
    ['a link in the doc', () => fromFrame({ kind: 'link', href: 'other.md' })],
    ['a link in a comment', () => press(within(openThread()).getByRole('link', { name: 'the other' }))],
  ])('doesn’t follow %s to another file, and says it isn’t shared', (_, follow) => {
    on();
    const { review } = guests([saying('See [the other](other.md).')]);
    follow();
    expect(notShared()).toHaveTextContent("That file isn't shared with you, only this doc is.");
    expect(location()).not.toContain('#');
    expect(review.calls).toEqual([]);
    dismiss();
    expect(screen.queryByRole('status', { name: 'Not shared' })).not.toBeInTheDocument();
  });

  it.each(['#link=other.md', '#file=docs/other.md', '#doc=other.md'])('opened at another file’s address (%s) shows the shared doc, and says the file isn’t shared', (hash) => {
    on();
    const { review } = guests([saying('Why?')], {}, { path: `/r/r1${hash}` });
    expect(screen.getByRole('heading', { name: 'docs/specs/spec.md' })).toBeInTheDocument();
    expect(notShared()).toHaveTextContent("That file isn't shared with you");
    expect(review.calls).toEqual([]);
    dismiss();
    expect(location()).toBe('/r/r1');
    expect(screen.queryByRole('status', { name: 'Not shared' })).not.toBeInTheDocument();
  });

  it.each([
    ['a thread', '[it](shit:thread/12)', '?thread=12', "Thread 12 isn't shared with you"],
    ['a comment', '[it](shit:comment/400)', '?comment=400', "Comment 400 isn't shared with you"],
    ['a passage', '[it](shit:passage/87)', '?passage=87', "Passage 87 isn't shared with you"],
  ])('says %s the guest doesn’t get isn’t shared, from a comment’s link and from an address', async (_, link, query, says) => {
    on();
    const { unmount } = guests([saying(`See ${link}.`)]);
    press(within(openThread()).getByText('it', { selector: 'a, a *' }));
    expect(notShared()).toHaveTextContent(says);
    unmount();
    guests([saying('Why?')], {}, { path: `/r/r1${query}` });
    await settle(() => {});
    expect(notShared()).toHaveTextContent(says);
  });

  it('follows links to the web, to a heading, and to a place in the shared doc by its name, each after any other', () => {
    on();
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    onTestFinished(() => opened.mockRestore());
    const { posted } = guests([saying('See [one](#one).')]);
    fromFrame({ kind: 'positions', seq: 1, positions: [] });
    fromFrame({ kind: 'link', href: 'https://example.com/' });
    expect(opened).toHaveBeenCalledWith('https://example.com/', '_blank', 'noopener,noreferrer');
    const anchors = () => posted.filter((m) => (m as { kind: string }).kind === 'anchor');
    const byName = (href: string) => () => fromFrame({ kind: 'link', href });
    const inComment = () => press(within(openThread()).getByRole('link', { name: 'one' }));
    for (const [follow, place] of [
      [byName('./spec.md#usage'), { fragment: 'usage' }],
      [inComment, { fragment: 'one' }],
      [byName('./spec.md#usage'), { fragment: 'usage' }],
      [byName('docs/specs/spec.md#two'), { fragment: 'two' }],
      [byName('spec.md:3'), { line: 3 }],
      [inComment, { fragment: 'one' }],
    ] as const) {
      const before = anchors().length;
      follow();
      expect(anchors().slice(before)).toEqual([expect.objectContaining(place)]);
    }
    expect(screen.queryByRole('status', { name: 'Not shared' })).not.toBeInTheDocument();
  });

  it('draws the doc’s images it is given, and shows the alternative text of one it isn’t, with nothing to press', async () => {
    on();
    const { review, posted } = guests();
    fromFrame({ kind: 'images', srcs: ['a.png', 'secret.png'] });
    const [given, refused] = review.waiting('openImage');
    expect([given.args, refused.args]).toEqual([['a.png'], ['secret.png']]);
    const content = new Uint8Array([1, 2]);
    await settle(() => given.answer({ kind: 'image', path: 'a.png', mediaType: 'image/png', content }));
    await settle(() => refused.answer({ kind: 'refused', reason: OpenFileRefusal_Reason.MISSING, message: 'no such image', path: 'secret.png' }));
    const shown = posted.flatMap((m) => ((m as { kind: string }).kind === 'images' ? (m as { images: unknown[] }).images : []));
    expect(shown).toEqual([
      { src: 'a.png', state: 'drawn', type: 'image/png', content },
      { src: 'secret.png', state: 'none' },
    ]);
  });

  it('offers no Send to agent on a diagram that doesn’t draw', () => {
    on();
    const { review, posted } = guests();
    fromFrame({ kind: 'blocks', seq: 1, failed: [{ id: 'block-0', block: 'mermaid', error: 'Parse error', source: { start: 0, end: 6 } }], drawn: [] });
    fromFrame({ kind: 'send-problem', seq: 1, id: 'block-0' });
    expect(JSON.stringify(posted.filter((m) => (m as { kind: string }).kind === 'problems'))).not.toContain('offer');
    expect(review.calls).toEqual([]);
  });
});
