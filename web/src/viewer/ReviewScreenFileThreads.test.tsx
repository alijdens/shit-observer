import { act, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { FileOutcome } from '../api/files';
import { PlacementState, type Thread } from '../api/threads';
import { typeInBox } from '../commentEditor/testing';
import { Author } from '../protogen/shit/app/v1/thread_pb';
import { ScriptedReview } from './scriptedReview';
import { commentMessage, commentOf, doc, frameReady, fromFrame, highlights, lastRender, liveScreen, location, nextCall, reviewOf, settle, showScreen, threadMessage } from './screenTesting';

const PLAN = 'docs/notes/plan.md';
const plan = '# Plan\n\nWe keep sessions in Redis.\n';
const rect = { top: 10, left: 5, width: 30, height: 16 };

// The version of a file as the instance records it, and as OpenFile answers with it joined.
const fileVersion = (number: bigint, content: string, placements: ReturnType<typeof placed>[] = []) => doc(number, content, placements);
const placed = (thread: bigint, version: bigint, start: number, end: number) => ({ thread, version, state: PlacementState.UNCHANGED, start, end });
const joined = (kind: 'markdown' | 'text', path: string, v: ReturnType<typeof fileVersion>): FileOutcome => {
  const { content, placements, ...version } = v;
  return kind === 'markdown'
    ? { kind, path, content, sharedDoc: false, fragment: '', line: 0, joined: { version, placements, passages: [] } }
    : { kind, path, content, line: 0, joined: { version, placements, passages: [] } };
};

// Opens the file a link of the shared doc names, answered with outcome, and returns the new frame's messages.
async function openFile(review: ScriptedReview, href: string, outcome: FileOutcome) {
  fromFrame({ kind: 'link', href });
  const call = await nextCall(review, 'openFile');
  await settle(() => call.answer(outcome));
  return frameReady();
}

// The owner selects the passage at start of the file shown, and comments on it with text.
function commentOn(start: number, end: number, text: string) {
  fromFrame({ kind: 'selection', seq: 1, selection: { start, end, rect, focus: rect, handles: [] } });
  act(() => screen.getByRole('button', { name: 'Comment' }).click());
  typeInBox(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }), text);
  act(() => screen.getByRole('button', { name: 'Comment' }).click());
}

const threadHighlights = (posted: unknown[]) =>
  (highlights(posted) as { id: string; kind: string; start: number; end: number }[]).filter((h) => h.kind === 'thread' || h.kind === 'open').map(({ id, start, end }) => ({ id, start, end }));

describe('another file of the review', () => {
  it('takes a comment on a passage as a thread on that file, which the agent’s reply and its passage moving in a new version follow', async () => {
    const { review } = liveScreen();
    const v4 = fileVersion(4n, plan);
    await settle(() => review.event({ kind: 'fileChanged', path: PLAN, doc: v4 }));
    let posted = await openFile(review, '../notes/plan.md', joined('markdown', PLAN, v4));
    expect(lastRender(posted)).toMatchObject({ source: plan });

    commentOn(28, 33, 'Why Redis?');
    const call = await nextCall(review, 'createFileThread');
    expect(call.args).toEqual([PLAN, { version: 4n, start: 28, end: 33, quote: 'Redis' }, 'Why Redis?']);
    const card = () => screen.getByRole('article', { name: 'Thread on “Redis”' });
    expect(within(card()).getByText('Sending…')).toBeInTheDocument();
    await settle(() => call.answer({ thread: 8n, comment: 80n }));
    expect(within(card()).getByText('Why Redis?')).toBeInTheDocument();
    expect(within(card()).queryByText('Sending…')).not.toBeInTheDocument();
    expect(review.review.files![0].threads.map((t) => t.id)).toEqual([8n]);
    expect(review.review.threads).toEqual([]);

    await settle(() => review.event({ kind: 'commentAdded', comment: commentOf(commentMessage(81n, Author.AGENT, 'It’s fast.', false, 8n)) }));
    expect(within(card()).getByText('It’s fast.')).toBeInTheDocument();

    // The agent's edit moves the passage, and the file shows the new version in the same frame.
    const v5 = fileVersion(5n, '# Plan\n\nToday we keep sessions in Redis.\n', [placed(8n, 5n, 34, 39)]);
    await settle(() => review.event({ kind: 'fileChanged', path: PLAN, doc: v5 }));
    expect(lastRender(posted)).toMatchObject({ source: v5.content });
    expect(threadHighlights(posted)).toEqual([{ id: 't8', start: 34, end: 39 }]);

    // A version the review names but no event brought, as after a snapshot, is fetched.
    const v6 = fileVersion(6n, '# Plan\n\nSessions live in Redis.\n', [placed(8n, 6n, 25, 30)]);
    await settle(() => review.replace({ ...review.review, files: [{ ...review.review.files![0], version: v6, threads: [{ ...review.review.files![0].threads[0], placement: v6.placements[0] }] }] }));
    const fetch = await nextCall(review, 'getFileVersion');
    expect(fetch.args).toEqual([PLAN, 6n]);
    await settle(() => fetch.answer(v6));
    expect(lastRender(posted)).toMatchObject({ source: v6.content });
    expect(threadHighlights(posted)).toEqual([{ id: 't8', start: 25, end: 30 }]);

    // Back on the shared doc, the file's thread isn't there.
    act(() => screen.getByRole('link', { name: 'Back to spec.md' }).click());
    posted = frameReady();
    expect(lastRender(posted)).toMatchObject({ source: '# Spec v2' });
    expect(screen.queryByRole('article', { name: 'Thread on “Redis”' })).not.toBeInTheDocument();
  });

  it('takes a comment on a code file in its text, by line, and shows its threads there', async () => {
    const code = 'package main\n\nfunc main() {}\n';
    const v4 = fileVersion(4n, code, [placed(8n, 4n, 14, 18)]);
    const { review } = liveScreen([], { files: [{ path: 'cmd/main.go', version: v4, threads: [{ ...commentThread(8n, 'func'), placement: v4.placements[0] }] }] });
    const posted = await openFile(review, '../../cmd/main.go', joined('text', 'cmd/main.go', v4));
    expect(lastRender(posted)).toMatchObject({ source: code, view: 'source' });
    expect(threadHighlights(posted)).toEqual([{ id: 't8', start: 14, end: 18 }]);
    expect(screen.getByRole('article', { name: 'Thread on “func”' })).toBeInTheDocument();

    commentOn(19, 23, 'Why main?');
    expect((await nextCall(review, 'createFileThread')).args).toEqual(['cmd/main.go', { version: 4n, start: 19, end: 23, quote: 'main' }, 'Why main?']);
  });

  it('offers no edit, nor telling the agent, and an older shit’s file no comments', async () => {
    const { review } = liveScreen([], { takesEdits: true, unreadEdits: { count: 1, told: false } });
    await settle(() => {});
    expect(screen.getByRole('button', { name: /^Tell/ })).toBeInTheDocument();
    const v4 = fileVersion(4n, plan);
    let posted = await openFile(review, '../notes/plan.md', joined('markdown', PLAN, v4));
    expect(posted).not.toContainEqual(expect.objectContaining({ kind: 'edits', on: true }));
    expect(screen.queryByRole('button', { name: /^Tell/ })).not.toBeInTheDocument();
    expect(screen.getByText('Read-only')).toBeInTheDocument();

    act(() => screen.getByRole('link', { name: 'Back to spec.md' }).click());
    posted = await openFile(review, 'old.md', { kind: 'markdown', path: 'docs/specs/old.md', content: plan, sharedDoc: false, fragment: '', line: 0 });
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 28, end: 33, rect, focus: rect, handles: [] } });
    expect(screen.queryByRole('button', { name: 'Comment' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Threads/ })).not.toBeInTheDocument();
    expect(lastRender(posted)).toMatchObject({ source: plan });
  });

  it('keeps a new comment not sent, and one the instance hasn’t answered, on the file it was written on', async () => {
    const r = reviewOf([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    const reply = [{ kind: 'text' as const, text: 'Half a reply' }];
    const review = new ScriptedReview({
      review: { ...r, files: [{ path: PLAN, version: fileVersion(4n, plan), threads: [] }] },
      drafts: { replies: { '7': reply }, comments: { d1: { anchor: { version: 4n, start: 28, end: 33, quote: 'Redis' }, text: 'Half a thought', path: PLAN } } },
      pending: [{ delivery: 'd9', comment: { kind: 'thread', review: 'r1', text: 'Sent from here', anchor: { version: 4n, start: 2, end: 6, quote: 'Plan' }, path: PLAN } }],
    });
    showScreen(review);
    frameReady();
    await settle(() => {});
    act(() => screen.getByRole('button', { name: /^Threads/ }).click());
    const list = () => screen.getByRole('complementary', { name: 'All threads' });
    expect(within(list()).queryByText('Half a thought')).not.toBeInTheDocument();
    // Still sending, it has no thread to open on its file yet.
    expect(within(list()).queryByText('Sent from here')).not.toBeInTheDocument();

    await openFile(review, '../notes/plan.md', joined('markdown', PLAN, fileVersion(4n, plan)));
    act(() => screen.getByRole('button', { name: /^Threads/ }).click());
    expect(within(list()).getByText('Half a thought')).toBeInTheDocument();
    expect(within(list()).getByText('Sent from here')).toBeInTheDocument();
    // The shared doc's reply draft stays, its thread on another file than the one shown.
    expect(review.savedDrafts.replies['7']).toEqual(reply);

    // One written on it now is kept as the file's.
    act(() => screen.getByRole('button', { name: /^Threads/ }).click());
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 8, end: 10, rect, focus: rect, handles: [] } });
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    typeInBox(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }), 'Who?');
    expect(Object.values(review.savedDrafts.comments).find((d) => d.text === 'Who?')).toMatchObject({ anchor: { version: 4n, quote: 'We' }, path: PLAN });
  });

  it('says when the file was deleted or moved, keeping its last version', async () => {
    const v4 = fileVersion(4n, plan);
    const { review } = liveScreen([], { files: [{ path: PLAN, version: v4, threads: [] }] });
    const posted = await openFile(review, '../notes/plan.md', joined('markdown', PLAN, v4));
    await settle(() => review.event({ kind: 'fileUnavailable', path: PLAN, reason: 'docs/notes/plan.md: missing' }));
    expect(screen.getByRole('status', { name: 'File unavailable' })).toHaveTextContent('This file was deleted or moved.');
    expect(lastRender(posted)).toMatchObject({ source: plan });
  });

  it('names its open thread in the address, which a reload opens again', async () => {
    const v4 = fileVersion(4n, plan, [placed(8n, 4n, 28, 33)]);
    const { review, unmount } = liveScreen([], { files: [{ path: PLAN, version: v4, threads: [{ ...commentThread(8n, 'Redis'), placement: v4.placements[0] }] }] }, { router: 'browser' });
    await openFile(review, '../notes/plan.md', joined('markdown', PLAN, v4));
    const card = () => screen.getByRole('article', { name: 'Thread on “Redis”' });
    act(() => card().click());
    expect(location()).toBe(`/r/r1?thread=8#file=${encodeURIComponent(PLAN)}`);
    expect(within(card()).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();

    unmount();
    showScreen(review, { router: 'browser', keepEntry: true });
    const reopened = await nextCall(review, 'openFile');
    expect(reopened.args).toEqual([PLAN, 'plan.md']);
    await settle(() => reopened.answer(joined('markdown', PLAN, v4)));
    frameReady();
    expect(within(card()).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
  });
});

describe('the one thread list', () => {
  const v4 = fileVersion(4n, plan, [placed(8n, 4n, 28, 33)]);
  // Thread 8 on the plan, with a reply the owner hasn't seen, beside thread 7 on the shared doc.
  const answered = { ...commentThread(8n, 'Redis'), placement: v4.placements[0] };
  answered.comments = [...answered.comments, commentOf(commentMessage(81n, Author.AGENT, 'It’s fast.', false, 8n))];
  const withPlan = (shared = threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])) =>
    liveScreen([shared], { files: [{ path: PLAN, version: v4, threads: [answered] }] }, { router: 'browser' });
  const list = () => screen.getByRole('complementary', { name: 'All threads' });
  const row = (text: RegExp) => within(list()).getByRole('button', { name: text });
  const card = (quote: string) => screen.getByRole('article', { name: `Thread on “${quote}”` });
  const back = async () => {
    const popped = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
    window.history.back();
    await act(() => popped);
  };

  it('holds the threads of every file, naming those outside the shared doc, and counts their unseen replies', async () => {
    withPlan();
    expect(screen.getByRole('button', { name: /^Threads/ })).toHaveTextContent('Threads (2)');
    act(() => screen.getByRole('button', { name: /^Threads/ }).click());
    expect(within(list()).getByRole('tab', { name: 'New (1)' })).toBeInTheDocument();
    expect(row(/About Redis|It’s fast/)).toHaveTextContent(PLAN);
    expect(row(/Why\?/)).not.toHaveTextContent('.md');
    act(() => within(list()).getByRole('tab', { name: 'New (1)' }).click());
    expect(row(/It’s fast/)).toHaveTextContent('1 new reply');
  });

  it('lists the file shown’s threads first, then the shared doc’s and the other files’', async () => {
    const { review } = withPlan();
    const rows = () => within(within(list()).getByRole('list', { name: 'Threads' })).getAllByRole('button');
    act(() => screen.getByRole('button', { name: /^Threads/ }).click());
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('Why?'), expect.stringContaining('It’s fast.')]);

    await openFile(review, '../notes/plan.md', joined('markdown', PLAN, v4));
    act(() => screen.getByRole('button', { name: /^Threads/ }).click());
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('It’s fast.'), expect.stringContaining('Why?')]);
  });

  it('lists the detached threads of every file in their order of creation', () => {
    const lost = { ...answered, placement: { thread: 8n, version: 4n, state: PlacementState.DETACHED, start: 0, end: 0 } };
    liveScreen([threadMessage(9n, [commentMessage(2n, Author.OWNER, 'Newer, here', false, 9n)], PlacementState.DETACHED, 'gone')], {
      files: [{ path: PLAN, version: v4, threads: [lost] }],
    });
    act(() => screen.getByRole('button', { name: /^Threads/ }).click());
    act(() => within(list()).getByRole('tab', { name: 'Detached (2)' }).click());
    const rows = within(within(list()).getByRole('list', { name: 'Threads' })).getAllByRole('button');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('It’s fast.'), expect.stringContaining('Newer, here')]);
  });

  it('makes the count on Threads glow when a thread on another file is resolved live', () => {
    const { review } = withPlan();
    const count = () => screen.getByRole('button', { name: /^Threads \(/ }).querySelector('.count')!;
    expect(count()).not.toHaveClass('glow');
    act(() => review.event({ kind: 'threadUpdated', thread: 8n, resolved: { by: 'agent', at: new Date() } }));
    expect(count()).toHaveClass('glow');
  });

  it('opens a thread on another file there, at its passage, and Back returns to the shared doc', async () => {
    const { review } = withPlan();
    act(() => screen.getByRole('button', { name: /^Threads/ }).click());
    act(() => row(/It’s fast/).click());
    const opened = await nextCall(review, 'openFile');
    expect(opened.args).toEqual([PLAN, 'plan.md']);
    await settle(() => opened.answer(joined('markdown', PLAN, v4)));
    const posted = frameReady();
    expect(location()).toBe(`/r/r1?thread=8#file=${encodeURIComponent(PLAN)}`);
    expect(within(card('Redis')).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
    expect(lastRender(posted)).toMatchObject({ source: plan });
    expect(screen.getByRole('link', { name: 'Back to spec.md' })).toBeInTheDocument();

    await back();
    frameReady();
    expect(location()).toBe('/r/r1');
    expect(screen.getByRole('article', { name: 'Thread on “Spec”' })).toBeInTheDocument();
  });

  it('opens a thread on the shared doc from another file’s list there', async () => {
    const { review } = withPlan();
    await openFile(review, '../notes/plan.md', joined('markdown', PLAN, v4));
    act(() => screen.getByRole('button', { name: /^Threads/ }).click());
    expect(row(/It’s fast/)).toHaveTextContent(PLAN);
    act(() => row(/Why\?/).click());
    frameReady();
    expect(location()).toBe('/r/r1?thread=7');
    expect(within(card('Spec')).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
  });

  it('follows a reference to a thread on another file there', async () => {
    const { review } = withPlan(threadMessage(7n, [commentMessage(1n, Author.AGENT, 'See [the plan’s](shit:thread/8).')]));
    const link = within(card('Spec')).getByText('the plan’s').closest('a')!;
    // A new tab opens it on its file too.
    expect(link).toHaveAttribute('href', `?thread=8#file=${encodeURIComponent(PLAN)}`);
    act(() => link.click());
    const opened = await nextCall(review, 'openFile');
    await settle(() => opened.answer(joined('markdown', PLAN, v4)));
    frameReady();
    expect(location()).toBe(`/r/r1?thread=8#file=${encodeURIComponent(PLAN)}`);
    expect(within(card('Redis')).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
  });
});

// A thread on a file's version 4, with the owner's comment the agent picked up.
function commentThread(id: bigint, quote: string): Thread {
  return { id, kind: 'comment', anchor: { version: 4n, start: 0, end: quote.length, quote }, createdAt: new Date(), comments: [commentOf(commentMessage(id * 10n, Author.OWNER, `About ${quote}`, true, id))] };
}
