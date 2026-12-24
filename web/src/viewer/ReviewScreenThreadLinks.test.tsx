import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import type { Passage } from '../api/threads';
import { boxMarkdown, typeInBox } from '../commentEditor/testing';
import { Author, PlacementState, ThreadKind } from '../protogen/shit/app/v1/thread_pb';
import { ScriptedReview } from './scriptedReview';
import {
  commentMessage,
  doc,
  frameReady,
  fromChip,
  fromFrame,
  highlights,
  liveScreen,
  location,
  media,
  navigate,
  nextCall,
  phone,
  reviewOf,
  scrollEnds,
  selectSpec,
  settle,
  showScreen,
  threadMessage,
  versionChip,
} from './screenTesting';

describe('threads', () => {
  // The screen opened on path, before the instance's state is in: the review comes with threads.
  function opening(path: string, threads: Parameters<typeof reviewOf>[0]) {
    const review = new ScriptedReview({ status: 'opening' });
    showScreen(review, { path });
    expect(location()).toBe(path);
    act(() => {
      review.replace(reviewOf(threads));
      review.setStatus('live');
    });
  }

  it('open the one a link names, once the instance’s state is in, and the URL keeps naming it', () => {
    opening('/r/r1?thread=8', [
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      threadMessage(8n, [commentMessage(2n, Author.AGENT, 'Renamed.', false, 8n)], PlacementState.UNCHANGED, 'Other'),
    ]);
    const opened = screen.getByRole('article', { name: 'Thread on “Other”' });
    expect(within(opened).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
    expect(location()).toBe('/r/r1?thread=8');
  });

  it.each(['99', 'x'])('open none for a link naming thread %s, which the review doesn’t have, and the link stops naming it', (thread) => {
    opening(`/r/r1?thread=${thread}`, [threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    expect(location()).toBe('/r/r1');
    expect(screen.queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
  });

  describe('named by a link followed on an open page', () => {
    const twoThreads = () => [
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Other'),
    ];
    // As the app follows a tapped notification in a window already open (App.tsx).
    const follow = (path: string) => act(() => void navigate(path));

    it('on a phone open it over a comment being written, which stays a draft, and the URL keeps naming it', () => {
      phone();
      liveScreen(twoThreads());
      fromFrame({ kind: 'selection', seq: 1, selection: { start: 2, end: 6, rect: { top: 10, left: 5, width: 30, height: 16 }, focus: { top: 10, left: 35, width: 0, height: 16 }, handles: [] } });
      act(() => screen.getByRole('button', { name: 'Comment' }).click());
      const comment = () => within(screen.getByRole('dialog', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' });
      typeInBox(comment(), 'Half a thought');

      follow('/r/r1?thread=8');
      expect(location()).toBe('/r/r1?thread=8');
      expect(screen.getByRole('dialog', { name: 'Thread' })).toHaveTextContent('And this?');
      expect(screen.queryByRole('dialog', { name: 'New comment' })).not.toBeInTheDocument();
      act(() => screen.getByRole('button', { name: 'Threads (3)' }).click());
      act(() => within(screen.getByRole('dialog', { name: 'All threads' })).getByRole('button', { name: /Half a thought/ }).click());
      expect(boxMarkdown(comment())).toBe('Half a thought');
    });

    // The thread opened on the page, as the open page of a notification that comes in over it.
    const opened = (name: string) => (name === 'phone' ? screen.queryByRole('dialog', { name: 'Thread' }) : screen.queryByRole('textbox', { name: 'Reply' }));
    const changed = (review: ScriptedReview) => act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3, longer') }));

    describe.each(['phone', 'desktop'])('on a %s', (device) => {
      beforeEach(() => {
        if (device === 'phone') phone();
      });

      it('close the thread that was open for the doc’s changes, which the link asks for', () => {
        const { review } = liveScreen(twoThreads());
        follow('/r/r1?thread=7');
        expect(opened(device)).toBeInTheDocument();
        changed(review);
        expect(versionChip()).toHaveTextContent('v3 · 1 new');

        follow('/r/r1?changes');
        expect(screen.getByRole('region', { name: 'Changes' })).toBeInTheDocument();
        expect(opened(device)).not.toBeInTheDocument();
        expect(location()).toBe('/r/r1');
      });

      it('close it when the changes are already shown too, with nothing new to show', () => {
        liveScreen(twoThreads());
        follow('/r/r1?thread=7');
        expect(opened(device)).toBeInTheDocument();

        follow('/r/r1?changes');
        expect(location()).toBe('/r/r1');
        expect(opened(device)).not.toBeInTheDocument();
      });

      it('open the thread a link names in the place of the one that was open', () => {
        liveScreen(twoThreads());
        follow('/r/r1?thread=7');
        expect(opened(device)).toBeInTheDocument();

        follow('/r/r1?thread=8');
        expect(location()).toBe('/r/r1?thread=8');
        expect(screen.getByRole('article', { name: 'Thread on “Other”' })).toHaveClass('active');
        expect(screen.getAllByRole('textbox', { name: 'Reply' })).toHaveLength(1);
      });
    });

    it('keep a reply being written on a desktop in the thread that closes, as closing it by hand does', () => {
      const { review } = liveScreen(twoThreads());
      follow('/r/r1?thread=7');
      typeInBox(screen.getByRole('textbox', { name: 'Reply' }), 'Half a reply');
      changed(review);

      follow('/r/r1?changes');
      expect(location()).toBe('/r/r1');
      expect(screen.queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
      follow('/r/r1?thread=7');
      expect(boxMarkdown(screen.getByRole('textbox', { name: 'Reply' }))).toBe('Half a reply');
    });

    it('open it on the latest version when an older one is shown', async () => {
      const { review } = liveScreen(twoThreads(), {}, { versions: [doc(1n, '# Spec v1')] });
      fromChip('All versions');
      const listing = await nextCall(review, 'listVersions');
      await settle(() => listing.answer());
      act(() => within(screen.getByRole('complementary', { name: 'Versions' })).getByRole('button', { name: /^v1/ }).click());
      const opening = await nextCall(review, 'getVersion');
      await settle(() => opening.answer());
      expect(screen.getByRole('region', { name: 'Version' })).toHaveTextContent(/^v1/);

      follow('/r/r1?thread=8');
      const opened = screen.getByRole('article', { name: 'Thread on “Other”' });
      expect(within(opened).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Version' })).not.toBeInTheDocument();
      expect(location()).toBe('/r/r1?thread=8');
    });
  });

  it('open the one holding the comment a link names, and the URL keeps naming the comment', () => {
    opening('/r/r1?comment=2', [
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      threadMessage(8n, [commentMessage(2n, Author.AGENT, 'Renamed.', false, 8n)], PlacementState.UNCHANGED, 'Other'),
    ]);
    expect(screen.getByRole('article', { name: 'Thread on “Other”' })).toHaveClass('active');
    expect(location()).toBe('/r/r1?comment=2');
  });

  it('open none for a link naming a comment the review doesn’t have, and the link stops naming it', () => {
    opening('/r/r1?comment=7', [threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    expect(location()).toBe('/r/r1');
    expect(screen.queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
  });

  describe('named by a reference in a comment', () => {
    // Thread 7's agent reply links thread 8 and its comment 3, and thread 12 and comment 400, which the
    // review doesn't have.
    const linking = '[the other](shit:thread/8), [its answer](shit:comment/3), [an old one](shit:thread/12) and [a reply](shit:comment/400).';
    const threads = (other = PlacementState.UNCHANGED) => [
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?'), commentMessage(2n, Author.AGENT, linking)]),
      threadMessage(8n, [commentMessage(3n, Author.OWNER, 'And this?', false, 8n)], other, 'Other'),
    ];
    const link = (within_: HTMLElement, name: string) => within(within_).getByText(name).closest('a')!;

    it.each([
      ['a thread', 'the other', '/r/r1?thread=8'],
      ['a comment', 'its answer', '/r/r1?comment=3'],
    ])('on a desktop open the thread %s link leads to, from a preview, the address naming it', (_, name, address) => {
      media({ wide: true });
      liveScreen(threads());
      const preview = screen.getByRole('article', { name: 'Thread on “Spec”' });
      act(() => link(preview, name).click());
      expect(screen.getByRole('article', { name: 'Thread on “Other”' })).toHaveClass('active');
      expect(screen.getByRole('article', { name: 'Thread on “Spec”' })).not.toHaveClass('active');
      expect(location()).toBe(address);
    });

    it.each([
      ['resolved', { ...threads()[1], resolvedBy: Author.AGENT }, 'Thread on “Other”'],
      ['detached', threads(PlacementState.DETACHED)[1], 'Thread on “Other”'],
      [
        'render problem',
        { ...threads()[1], kind: ThreadKind.RENDER_PROBLEM, comments: [commentMessage(3n, Author.DEVICE, 'Mermaid couldn’t draw this diagram', false, 8n)] },
        'Render problem on “Other”',
      ],
    ])('on a desktop open a %s thread alike', (_, other, label) => {
      media({ wide: true });
      liveScreen([threads()[0], other]);
      act(() => link(screen.getByRole('article', { name: 'Thread on “Spec”' }), 'the other').click());
      expect(screen.getByRole('article', { name: label })).toHaveClass('active');
    });

    it('on a desktop open it in the doc’s changes, which stay shown', () => {
      media({ wide: true });
      const { review } = liveScreen(threads());
      act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3, longer') }));
      act(() => void navigate('/r/r1?changes'));
      expect(screen.getByRole('region', { name: 'Changes' })).toBeInTheDocument();
      act(() => link(screen.getByRole('article', { name: 'Thread on “Spec”' }), 'the other').click());
      expect(screen.getByRole('article', { name: 'Thread on “Other”' })).toHaveClass('active');
      expect(screen.getByRole('region', { name: 'Changes' })).toBeInTheDocument();
    });

    it('on a desktop keep a new comment being written as its draft', () => {
      media({ wide: true });
      liveScreen(threads());
      selectSpec();
      act(() => screen.getByRole('button', { name: 'Comment' }).click());
      typeInBox(screen.getByRole('textbox', { name: 'Comment' }), 'Half a thought');
      act(() => link(screen.getByRole('article', { name: 'Thread on “Spec”' }), 'the other').click());
      expect(screen.getByRole('article', { name: 'Thread on “Other”' })).toHaveClass('active');
      expect(screen.queryByRole('textbox', { name: 'Comment' })).not.toBeInTheDocument();
      expect(screen.getByText('Your comment is a draft')).toBeInTheDocument();
    });

    it('on a phone open the thread’s sheet in the place of the one open, expanded', () => {
      phone();
      liveScreen(threads());
      fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
      act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
      const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
      act(() => within(sheet()).getByRole('button', { name: 'Full screen' }).click());
      act(() => link(sheet(), 'its answer').click());
      expect(screen.getAllByRole('dialog', { name: 'Thread' })).toHaveLength(1);
      expect(sheet()).toHaveTextContent('And this?');
      expect(within(sheet()).getByRole('button', { name: 'Full screen' })).toHaveAttribute('aria-expanded', 'false');
      expect(within(sheet()).getByRole('button', { name: 'Minimize' })).toBeInTheDocument();
      expect(location()).toBe('/r/r1?comment=3');
    });

    it('on a phone leave the thread the link is in where it is', () => {
      phone();
      liveScreen([{ ...threads()[0], comments: [commentMessage(1n, Author.AGENT, 'See [this one](shit:thread/7).')] }]);
      fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
      act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
      const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
      act(() => within(sheet()).getByRole('button', { name: 'Full screen' }).click());
      act(() => link(sheet(), 'this one').click());
      expect(within(sheet()).getByRole('button', { name: 'Exit full screen' })).toBeInTheDocument();
    });

    it.each([
      ['a thread', 'an old one', "Thread 12 isn't in this review"],
      ['a comment', 'a reply', "Comment 400 isn't in this review"],
    ])('say %s not in the review isn’t, in a notice of its own, until dismissed', (_, name, says) => {
      media({ wide: true });
      liveScreen(threads());
      const preview = screen.getByRole('article', { name: 'Thread on “Spec”' });
      expect(link(preview, name)).not.toHaveAttribute('href');
      act(() => link(preview, name).click());
      expect(screen.getByRole('status', { name: 'Not in this review' })).toHaveTextContent(says);
      expect(screen.queryByRole('status', { name: 'Link not opened' })).not.toBeInTheDocument();
      expect(screen.getByRole('article', { name: 'Thread on “Spec”' })).not.toHaveClass('active');

      act(() => within(screen.getByRole('status', { name: 'Not in this review' })).getByRole('button', { name: 'Dismiss' }).click());
      expect(screen.queryByRole('status', { name: 'Not in this review' })).not.toBeInTheDocument();
    });
  });

  describe('a comment’s link to a fragment of the doc', () => {
    const linking = [threadMessage(7n, [commentMessage(1n, Author.AGENT, 'See [the usage](#usage).')])];
    const asked = (posted: unknown[]) => posted.filter((m) => (m as { kind: string }).kind === 'anchor') as { kind: 'anchor'; seq: number; id: number; fragment: string }[];
    const target = { top: 300, left: 0, width: 200, height: 24 };

    it('on a desktop asks the frame where it is, rather than saying the link doesn’t open, and scrolls there', () => {
      media({ wide: true });
      const { posted } = liveScreen(linking);
      fromFrame({ kind: 'positions', seq: 1, positions: [] });
      const scrolled = vi.spyOn(window, 'scrollTo');
      act(() => screen.getByRole('link', { name: 'the usage' }).click());
      expect(screen.queryByRole('status', { name: 'Link not opened' })).not.toBeInTheDocument();
      const [ask] = asked(posted);
      expect(ask).toMatchObject({ fragment: 'usage' });

      fromFrame({ kind: 'anchor', seq: ask.seq, id: ask.id, rect: target });
      expect(scrolled).toHaveBeenCalled();
      scrollEnds();
    });

    it('on a phone leaves the thread’s sheet as it is once the doc scrolled there, and asks again each time', () => {
      phone();
      const { posted } = liveScreen(linking);
      fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
      act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
      const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
      const follow = () => {
        act(() => within(sheet()).getByRole('link', { name: 'the usage' }).click());
        return asked(posted).at(-1)!;
      };

      const missing = follow();
      fromFrame({ kind: 'anchor', seq: missing.seq, id: missing.id, rect: null });
      const found = follow();
      expect(found.id).not.toBe(missing.id);
      const scrolled = vi.spyOn(window, 'scrollTo');
      fromFrame({ kind: 'anchor', seq: found.seq, id: found.id, rect: target });
      expect(scrolled).toHaveBeenCalled();
      expect(sheet()).not.toHaveClass('minimized');
      scrollEnds();
    });
  });

  describe('a link to a passage', () => {
    const PLAN = 'docs/notes/plan.md';
    const passages: Passage[] = [
      { id: 87n, version: 2n, state: PlacementState.UNCHANGED, start: 2, end: 6 },
      { id: 88n, version: 2n, state: PlacementState.DETACHED, start: 0, end: 0, at: 4 },
      { id: 89n, version: 2n, state: PlacementState.DETACHED, start: 0, end: 0 },
      { id: 90n, version: 4n, state: PlacementState.UNCHANGED, start: 0, end: 4, path: PLAN },
    ];
    const linking = [threadMessage(7n, [commentMessage(1n, Author.AGENT, '[kept](shit:passage/87), [cut](shit:passage/88), [lost](shit:passage/89), [the plan](shit:passage/90) and [none](shit:passage/91).')])];
    const reveals = (posted: unknown[]) => posted.filter((m) => (m as { kind: string }).kind === 'reveal');
    const link = (name: string) => screen.getByText(name).closest('a')!;

    it('reveals it in the doc, or the point where it was, with nothing but a place drawn, and lights it up once there', () => {
      media({ wide: true });
      const { posted } = liveScreen(linking, { passages });
      act(() => link('kept').click());
      expect(reveals(posted)).toEqual([{ kind: 'reveal', seq: 1, id: 'p87' }]);
      expect(highlights(posted)).toContainEqual(expect.objectContaining({ id: 'p87', kind: 'passage', start: 2, end: 6 }));
      fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 'p87', rects: [{ top: 300, left: 0, width: 100, height: 16 }] }], revealed: 'p87' });
      expect(posted).toContainEqual({ kind: 'pulse', seq: 1, id: 'p87' });

      act(() => link('cut').click());
      expect(reveals(posted).at(-1)).toEqual({ kind: 'reveal', seq: 1, id: 'p88' });
      expect(highlights(posted)).toContainEqual(expect.objectContaining({ id: 'p88', kind: 'point', start: 4 }));
      expect(highlights(posted)).not.toContainEqual(expect.objectContaining({ id: 'p87' }));
      // The thread the first link's preview is of, as any opening names it.
      expect(location()).toBe('/r/r1?thread=7');
    });

    it('lights up once the page scrolled there, not when a heading’s link was followed meanwhile', () => {
      media({ wide: true });
      const { posted } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.AGENT, '[kept](shit:passage/87) and [the usage](#usage).')])], { passages });
      const pulses = () => posted.filter((m) => (m as { kind: string }).kind === 'pulse');
      const follow = () => {
        act(() => link('kept').click());
        fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 'p87', rects: [{ top: 5000, left: 0, width: 100, height: 16 }] }], revealed: 'p87' });
      };
      follow();
      expect(pulses()).toEqual([]);
      scrollEnds();
      expect(pulses()).toHaveLength(1);

      follow();
      act(() => link('the usage').click());
      scrollEnds();
      expect(pulses()).toHaveLength(1);
    });

    it('isn’t revealed again by a later version once its thread is closed', () => {
      media({ wide: true });
      const { posted, review } = liveScreen(linking, { passages });
      act(() => link('kept').click());
      const version = (n: bigint) => act(() => review.event({ kind: 'docChanged', doc: doc(n, `# Spec v${n}`), passages: [{ ...passages[0], version: n }] }));
      version(3n);
      expect(reveals(posted)).toEqual([expect.objectContaining({ seq: 1, id: 'p87' }), expect.objectContaining({ seq: 2, id: 'p87' })]);

      act(() => within(screen.getByRole('article', { name: 'Thread on “Spec”' })).getByRole('button', { name: 'Close' }).click());
      expect(highlights(posted)).not.toContainEqual(expect.objectContaining({ id: 'p87' }));
      version(4n);
      expect(posted).toContainEqual(expect.objectContaining({ kind: 'render', seq: 3 }));
      expect(reveals(posted)).toHaveLength(2);
    });

    it('goes nowhere when it is gone with no point', () => {
      media({ wide: true });
      const { posted } = liveScreen(linking, { passages });
      act(() => link('lost').click());
      expect(reveals(posted)).toEqual([]);
      expect(screen.queryByRole('status', { name: 'Not in this review' })).not.toBeInTheDocument();
    });

    it('to none in the review says so', () => {
      media({ wide: true });
      liveScreen(linking, { passages });
      expect(link('none')).not.toHaveAttribute('href');
      act(() => link('none').click());
      expect(screen.getByRole('status', { name: 'Not in this review' })).toHaveTextContent("Passage 91 isn't in this review");
    });

    it('on another file opens the file, and reveals it there', async () => {
      media({ wide: true });
      const { review } = liveScreen(linking, { passages });
      const { content, placements, ...version } = doc(4n, '# Plan');
      act(() => link('the plan').click());
      const call = await nextCall(review, 'openFile');
      await settle(() => call.answer({ kind: 'markdown', path: PLAN, content, sharedDoc: false, fragment: '', line: 0, joined: { version, placements, passages: [] } }));
      const posted = frameReady();
      await waitFor(() => expect(reveals(posted)).toEqual([expect.objectContaining({ id: 'p90' })]));
    });

    it('opened by an address reveals it, and the address stops naming one the review doesn’t have', () => {
      media({ wide: true });
      const review = new ScriptedReview({ status: 'opening' });
      showScreen(review, { path: '/r/r1?passage=87' });
      act(() => {
        review.replace(reviewOf(linking, { passages }));
        review.setStatus('live');
      });
      expect(reveals(frameReady())).toEqual([expect.objectContaining({ id: 'p87' })]);
      expect(location()).toBe('/r/r1?passage=87');
      act(() => void navigate('/r/r1?passage=91'));
      expect(location()).toBe('/r/r1');
    });
  });

  it('on a phone, clear a selection in a comment on Escape, leaving the versions open', async () => {
    phone();
    const { review } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?'), commentMessage(2n, Author.AGENT, 'Speed. It scales too.')])]);
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 10, 10);
    onTestFinished(() => {
      delete (Range.prototype as Partial<Range>).getBoundingClientRect;
      document.getSelection()!.removeAllRanges();
    });
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
    act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
    fromChip('All versions');
    await nextCall(review, 'listVersions');
    // jsdom leaves a range where the chip's menu moved the focus, which a browser doesn't.
    document.getSelection()!.removeAllRanges();
    const versions = () => screen.queryByRole('dialog', { name: 'Versions' });
    expect(versions()).toBeInTheDocument();
    const sheet = screen.getByRole('dialog', { name: 'Thread' });
    const range = document.createRange();
    const agentText = within(sheet).getByText('Speed. It scales too.').firstChild!;
    range.setStart(agentText, 0);
    range.setEnd(agentText, 6);
    const changed = new Promise((r) => document.addEventListener('selectionchange', r, { once: true }));
    await act(async () => {
      document.getSelection()!.addRange(range);
      await changed;
    });
    expect(within(sheet).getByRole('button', { name: 'Quote' })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(within(sheet).queryByRole('button', { name: 'Quote' })).not.toBeInTheDocument();
    expect(versions()).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(versions()).not.toBeInTheDocument();
  });

  describe('Back', () => {
    // The page's history entry as the test starts, on the browser's router.
    const entry = () => ({ state: window.history.state as unknown, length: window.history.length });
    const onBrowser = (threads = twoThreads(), over = {}, o = {}) => liveScreen(threads, over, { ...o, router: 'browser' });
    // The next pops. The timeout only bounds a test whose pops never come.
    const popped = (count = 1) =>
      new Promise<void>((resolve, reject) => {
        const pop = () => {
          if (--count > 0) return;
          window.removeEventListener('popstate', pop);
          resolve();
        };
        window.addEventListener('popstate', pop);
        setTimeout(() => reject(new Error('no popstate')), 1000);
      });
    // Back, and the pops it causes.
    async function pressBack(pops = 1) {
      const done = popped(pops);
      window.history.back();
      await act(() => done);
    }
    const sheet = (name: string) => screen.queryByRole('dialog', { name });
    const twoThreads = () => [
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Done'),
    ];
    const showMarker = () => fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });

    const threeThreads = () => [...twoThreads(), threadMessage(9n, [commentMessage(3n, Author.OWNER, 'Third?', false, 9n)], PlacementState.UNCHANGED, 'v2')];
    const card = (quote: string) => screen.getByRole('article', { name: `Thread on “${quote}”` });
    const forward = async () => {
      const done = popped();
      window.history.forward();
      await act(() => done);
    };

    it('on a desktop steps back and forward through the threads opened, by a card and a link', async () => {
      media({ wide: true });
      onBrowser([{ ...twoThreads()[0], comments: [commentMessage(1n, Author.AGENT, 'See [the other](shit:thread/8).')] }, twoThreads()[1]]);
      const page = entry();
      act(() => card('Spec').click());
      expect(location()).toBe('/r/r1?thread=7');
      act(() => within(card('Spec')).getByText('the other').closest('a')!.click());
      expect(location()).toBe('/r/r1?thread=8');
      expect(window.history.length).toBe(page.length + 2);

      await pressBack();
      expect(location()).toBe('/r/r1?thread=7');
      expect(card('Spec')).toHaveClass('active');
      await pressBack();
      expect(location()).toBe('/r/r1');
      expect(card('Spec')).not.toHaveClass('active');
      expect(card('Done')).not.toHaveClass('active');

      await forward();
      expect(card('Spec')).toHaveClass('active');
      await forward();
      expect(card('Done')).toHaveClass('active');
      expect(window.history.length).toBe(page.length + 2);
    });

    it('keeps the way back to the file the page came from in the entries it makes', () => {
      media({ wide: true });
      // As a link from another file leaves the entry (fileMove.ts).
      const cameFrom = { path: 'docs/plan.md', search: '', index: 0 };
      window.history.pushState({ usr: { cameFrom }, key: 'linked', idx: 1 }, '', '/r/r1');
      onBrowser(twoThreads(), {}, { keepEntry: true });
      act(() => card('Spec').click());
      expect(location()).toBe('/r/r1?thread=7');
      expect((window.history.state as { usr: unknown }).usr).toEqual({ thread: true, cameFrom });
    });

    it('on a desktop opens again a thread closed, and adds no entry for the thread already open', async () => {
      media({ wide: true });
      onBrowser([{ ...twoThreads()[0], comments: [commentMessage(1n, Author.AGENT, 'See [this one](shit:thread/7).')] }, twoThreads()[1]]);
      const page = entry();
      act(() => card('Spec').click());
      act(() => within(card('Spec')).getByText('this one').closest('a')!.click());
      expect(window.history.length).toBe(page.length + 1);
      act(() => within(card('Spec')).getByRole('button', { name: 'Close' }).click());
      expect(location()).toBe('/r/r1');
      expect(window.history.length).toBe(page.length + 2);

      await pressBack();
      expect(location()).toBe('/r/r1?thread=7');
      expect(card('Spec')).toHaveClass('active');
    });

    it('on a desktop opens nothing coming back to a resolved thread with nothing unseen', async () => {
      media({ wide: true });
      const { review } = onBrowser();
      act(() => card('Spec').click());
      act(() => card('Done').click());
      act(() => review.event({ kind: 'threadUpdated', thread: 7n, resolved: { by: 'owner', at: new Date() } }));

      await pressBack();
      expect(location()).toBe('/r/r1?thread=7');
      expect(screen.queryByRole('article', { name: 'Thread on “Spec”' })).not.toBeInTheDocument();
      expect(card('Done')).not.toHaveClass('active');
      await pressBack();
      expect(location()).toBe('/r/r1');
    });

    it('acts on each Back to an entry, so an older version still opens after coming to it twice', async () => {
      media({ wide: true });
      const { review } = onBrowser(twoThreads(), {}, { versions: [doc(1n, '# Spec v1')] });
      act(() => card('Spec').click());
      act(() => card('Done').click());
      await pressBack();
      act(() => card('Done').click());
      await pressBack();

      fromChip('All versions');
      const listing = await nextCall(review, 'listVersions');
      await settle(() => listing.answer());
      act(() => screen.getByRole('button', { name: /^v1/ }).click());
      const older = await nextCall(review, 'getVersion');
      await settle(() => older.answer(doc(1n, '# Spec v1')));
      expect(screen.getByRole('region', { name: 'Version' })).toBeInTheDocument();
    });

    it('gives one entry to a thread of the page that replaced its own, and keeps the one before for another', async () => {
      media({ wide: true });
      onBrowser();
      act(() => card('Spec').click());
      const page = entry();
      // As the app follows a tapped notification to a thread of the open page (App.tsx).
      const replace = (thread: number, from: string) => act(() => void navigate(`/r/r1?thread=${thread}`, { replace: true, state: { from } }));

      replace(7, '?comment=1');
      expect(window.history.length).toBe(page.length);
      expect(location()).toBe('/r/r1?thread=7');
      // One not in the review leaves what was there.
      replace(99, '?thread=7');
      expect(location()).toBe('/r/r1?thread=7');

      replace(8, '?thread=7');
      expect(window.history.length).toBe(page.length + 1);
      expect(location()).toBe('/r/r1?thread=8');
      await pressBack();
      expect(location()).toBe('/r/r1?thread=7');
      expect(card('Spec')).toHaveClass('active');
    });

    it('opens nothing on Back from another page to a thread resolved and read since', async () => {
      media({ wide: true });
      const { unmount } = onBrowser();
      act(() => card('Spec').click());
      unmount();
      window.history.pushState(null, '', '/elsewhere');
      await pressBack();

      const review = new ScriptedReview({ status: 'opening' });
      showScreen(review, { router: 'browser', keepEntry: true });
      act(() => {
        review.replace(reviewOf(twoThreads()));
        review.event({ kind: 'threadUpdated', thread: 7n, resolved: { by: 'owner', at: new Date() } });
        review.setStatus('live');
      });
      expect(location()).toBe('/r/r1?thread=7');
      expect(card('Done')).toBeInTheDocument();
      expect(screen.queryByRole('article', { name: 'Thread on “Spec”' })).not.toBeInTheDocument();
    });

    it('leaves the thread closed under the one the page’s link opens', async () => {
      media({ wide: true });
      window.history.pushState(null, '', '/before');
      onTestFinished(() => window.history.pushState(null, '', '/'));
      liveScreen(twoThreads(), {}, { router: 'browser', path: '/r/r1?thread=8' });
      expect(card('Done')).toHaveClass('active');
      expect(location()).toBe('/r/r1?thread=8');

      await pressBack();
      expect(location()).toBe('/r/r1');
      expect(card('Done')).not.toHaveClass('active');
      await pressBack();
      expect(location()).toBe('/before');
    });

    it('on a phone steps back through Next, and Close adds an entry Back opens the thread from', async () => {
      phone();
      onBrowser(threeThreads());
      showMarker();
      const page = entry();
      act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
      const next = () => act(() => within(sheet('Thread')!).getByRole('button', { name: 'Next' }).click());
      next();
      next();
      expect(window.history.length).toBe(page.length + 3);
      const third = location();

      await pressBack();
      await pressBack();
      expect(sheet('Thread')).toHaveTextContent('Why?');
      await forward();
      await forward();
      expect(location()).toBe(third);

      act(() => within(sheet('Thread')!).getByRole('button', { name: 'Close' }).click());
      expect(sheet('Thread')).not.toBeInTheDocument();
      await pressBack();
      expect(location()).toBe(third);
      expect(sheet('Thread')).toBeInTheDocument();
    });

    it('on a phone cancels a new comment, as Cancel does', async () => {
      phone();
      const { review } = onBrowser([]);
      const page = entry();
      selectSpec();
      act(() => screen.getByRole('button', { name: 'Comment' }).click());
      typeInBox(within(sheet('New comment')!).getByRole('textbox', { name: 'Comment' }), 'Rename it?');

      await pressBack();
      expect(sheet('New comment')).not.toBeInTheDocument();
      expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
      expect(review.calls).toEqual([]);
      expect(window.history.state).toEqual(page.state);
    });

    it('on a phone gives the thread opened from the list the entry the list had', async () => {
      phone();
      onBrowser();
      const page = entry();
      act(() => screen.getByRole('button', { name: 'Threads (2)' }).click());
      // The list's entry is taken back before the thread's is pushed.
      const taken = popped();
      act(() => within(sheet('All threads')!).getByRole('button', { name: /Done/ }).click());
      await act(() => taken);
      expect(location()).toBe('/r/r1?thread=8');
      expect(window.history.length).toBe(page.length + 1);

      await pressBack();
      expect(location()).toBe('/r/r1');
      expect(sheet('Thread')).not.toBeInTheDocument();
      expect(sheet('All threads')).not.toBeInTheDocument();

      act(() => screen.getByRole('button', { name: 'Threads (2)' }).click());
      await pressBack();
      expect(sheet('All threads')).not.toBeInTheDocument();
      expect(window.history.state).toEqual(page.state);
    });

    it('on a phone closes the versions over a thread, then the thread', async () => {
      phone();
      const { review } = onBrowser();
      showMarker();
      const page = entry();
      act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
      fromChip('All versions');
      await nextCall(review, 'listVersions');

      await pressBack();
      expect(sheet('Versions')).not.toBeInTheDocument();
      expect(sheet('Thread')).toBeInTheDocument();
      await pressBack();
      expect(sheet('Thread')).not.toBeInTheDocument();
      expect(window.history.state).toEqual(page.state);
    });

    it('on a phone takes back the versions’ entry as an older version opens', async () => {
      phone();
      const { review } = onBrowser(twoThreads(), {}, { versions: [doc(1n, '# Spec v1')] });
      showMarker();
      act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
      const page = entry();
      fromChip('All versions');
      const listing = await nextCall(review, 'listVersions');
      await settle(() => listing.answer());
      act(() => within(sheet('Versions')!).getByRole('button', { name: /^v1/ }).click());
      const opening = await nextCall(review, 'getVersion');
      expect(opening.args).toEqual([1n]);
      const done = popped();
      await settle(() => opening.answer());
      expect(screen.getByRole('region', { name: 'Version' })).toHaveTextContent(/^v1/);
      await act(() => done);
      expect(window.history.state).toEqual(page.state);
    });

    it('on a phone, after a link followed from a thread, comes back to the review and then leaves it', async () => {
      phone();
      window.history.pushState(null, '', '/before');
      onTestFinished(() => window.history.pushState(null, '', '/'));
      onBrowser();
      showMarker();
      act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
      fromFrame({ kind: 'link', href: 'plan.md' });
      expect(location()).toBe('/r/r1#from=docs%2Fspecs%2Fspec.md&link=plan.md');

      await pressBack();
      expect(location()).toBe('/r/r1?thread=7');
      await pressBack();
      expect(location()).toBe('/r/r1');
      expect(sheet('Thread')).not.toBeInTheDocument();
      await pressBack();
      expect(location()).toBe('/before');
    });
  });
});
