// Test helpers for the review page's screen (ReviewScreen*.test.tsx): the screen of r1 rendered from a
// scripted review (scriptedReview.ts), and the review's state built from the messages the instance sends
// (reviewTesting.tsx).
import { create } from '@bufbuild/protobuf';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { Profiler, useSyncExternalStore } from 'react';
import { BrowserRouter, MemoryRouter } from 'react-router';
import { beforeAll, beforeEach, expect } from 'vitest';

import { Shell } from '../AppHeader';
import type { DocVersion } from '../api/reviews';
import { comment, thread, type Comment, type Thread, type ThreadPlacement } from '../api/threads';
import type { CachedReview } from '../cache/reviewCache';
import { Author, CommentSchema, ThreadSchema } from '../protogen/shit/app/v1/thread_pb';
import { commentMessage, frameReady, located, selectSpec, threadMessage, versionChip, type ThreadInit } from './reviewTesting';
import { ReviewScreen, type ReviewScreenProps } from './ReviewScreen';
import { ScriptedReview, type Call, type ScriptedInit } from './scriptedReview';

// eslint-disable-next-line react-refresh/only-export-components -- fast refresh never loads a test helper
export * from './reviewTesting';

beforeEach(async () => {
  // jsdom doesn't scroll.
  window.scrollTo = () => {};
  // A sheet still open when the last test ended took its history entry back with a Back, and until its
  // pop lands no sheet pushes one. The page's tests waited that long opening the review.
  if ((window.history.state as { sheet?: boolean } | null)?.sheet) await new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
});

// The first screen a file shows pays for loading and compiling its code, several times what a test's own
// steps take. Shown once before them, it leaves each test only its own work: a composer of a new comment
// and a version newer than the one shown cost the most of what is left, so they come too.
beforeAll(() => {
  window.scrollTo = () => {};
  const { review } = liveScreen([threadMessage(7n, [commentMessage(70n, Author.OWNER, 'About Spec', true)])]);
  selectSpec();
  act(() => screen.getByRole('button', { name: 'Comment' }).click());
  act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3') }));
  expect(versionChip()).toHaveClass('new');
  cleanup();
});

export const doc = (number: bigint, content: string, placements: ThreadPlacement[] = []): DocVersion => ({
  number,
  hash: `hash${number}`,
  recordedAt: new Date('2026-12-06T10:00:00Z'),
  content,
  placements,
});

// The thread the instance's message holds, as the review keeps it.
export const threadOf = (init: ThreadInit): Thread => thread(create(ThreadSchema, init));

export const commentOf = (init: ReturnType<typeof commentMessage>): Comment => comment(create(CommentSchema, init));

export type ReviewOver = Partial<Omit<CachedReview, 'threads'>>;

// Review r1 as a snapshot of the instance makes it: its doc, v2 "# Spec v2", holds threads.
export function reviewOf(threads: ThreadInit[] = [], over: ReviewOver = {}): CachedReview {
  const ts = threads.map(threadOf);
  return {
    review: 'r1',
    revision: 3n,
    docPath: 'docs/specs/spec.md',
    doc: doc(2n, '# Spec v2', ts.flatMap((t) => (t.placement ? [t.placement] : []))),
    listening: false,
    ended: false,
    staysOpen: false,
    threads: ts,
    others: [],
    openedAt: 0,
    ...over,
  };
}

// The screen of a scripted review as the app renders it: the review's own state, commands and fetches,
// and props in place of any.
// eslint-disable-next-line react-refresh/only-export-components -- fast refresh never loads a test helper
function Scripted({ review: s, props }: { review: ScriptedReview; props: Partial<ReviewScreenProps> }) {
  const { view, device, reports } = useSyncExternalStore(s.subscribe, () => s.state);
  return (
    <ReviewScreen
      review="r1"
      view={view}
      commands={s.commands}
      device={device}
      reports={reports}
      drafts={s.drafts}
      versions={s.versions}
      openFile={s.openFile}
      fileVersions={s.fileVersions}
      openLinked={s.openLinked}
      settings={s.settings}
      share={s.share}
      {...(view.review?.sharing?.guest && s.asGuest)}
      {...props}
    />
  );
}

// What the app passes while the instance can't be reached: nothing to fetch versions or files with, or to share with.
export const offline = { versions: undefined, openFile: undefined, openLinked: undefined, settings: undefined, share: undefined, connection: 'server-unreachable' } satisfies Partial<ReviewScreenProps>;

export interface ScreenOptions {
  path?: string;
  // The browser router shares the window's history, as the app's does.
  router?: 'memory' | 'browser';
  // With the browser router, render on the window's current entry rather than push path.
  keepEntry?: boolean;
  props?: Partial<ReviewScreenProps>;
  // Called each time React draws the screen again, even when nothing in it changed.
  onDrawn?: () => void;
}

// Renders the screen of r1 from review.
export function showScreen(review: ScriptedReview, { path = '/r/r1', router = 'memory', keepEntry = false, props = {}, onDrawn = () => {} }: ScreenOptions = {}) {
  const page = (p: Partial<ReviewScreenProps>) =>
    located(
      <Shell>
        <Profiler id="screen" onRender={onDrawn}>
          <Scripted review={review} props={p} />
        </Profiler>
      </Shell>,
    );
  const routed = (p: Partial<ReviewScreenProps>) =>
    router === 'browser' ? <BrowserRouter>{page(p)}</BrowserRouter> : <MemoryRouter initialEntries={[path]}>{page(p)}</MemoryRouter>;
  if (router === 'browser' && !keepEntry) window.history.pushState(null, '', path);
  const { rerender, unmount } = render(routed(props));
  return {
    unmount,
    // Renders the screen again with props in place of the review's.
    setProps: (p: Partial<ReviewScreenProps>) => rerender(routed(p)),
  };
}

export interface LiveOptions extends ScreenOptions, Omit<ScriptedInit, 'review'> {}

// The screen of r1, live with threads, its frame ready.
export function liveScreen(threads: ThreadInit[] = [], over: ReviewOver = {}, o: LiveOptions = {}) {
  const review = new ScriptedReview({ ...o, review: reviewOf(threads, over) });
  const shown = showScreen(review, o);
  return { review, ...shown, posted: frameReady() };
}

// liveScreen once the page has read its drafts, until which it edits nothing.
export async function editableScreen(...args: Parameters<typeof liveScreen>) {
  const screenOf = liveScreen(...args);
  await settle(() => {});
  return screenOf;
}

// The page's next call of method not settled yet, once it calls it.
export async function nextCall(review: ScriptedReview, method: Call['method']): Promise<Call> {
  await waitFor(() => expect(review.waiting(method)).not.toHaveLength(0));
  return review.waiting(method)[0];
}

// Settles a call, or plays an event, and lets the page take it.
export async function settle(f: () => void) {
  await act(async () => f());
}
