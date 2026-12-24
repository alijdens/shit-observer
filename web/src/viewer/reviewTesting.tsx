// Test helpers shared by the review page's tests, on the page (testing.tsx) and on its screen
// (screenTesting.tsx): the frame's side of it, the browser's media, the threads the instance sends, and
// selecting and commenting on "Spec" in the doc.
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { act, screen, waitFor, within } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { useLocation, useNavigate, type NavigateFunction } from 'react-router';
import { expect, onTestFinished, vi } from 'vitest';

import { followBreakpoints } from '../breakpoints';
import { typeInBox } from '../commentEditor/testing';
import type { FrameChange, SourceHighlight } from '../frame/messages';
import { Author, PlacementState, ThreadKind } from '../protogen/shit/app/v1/thread_pb';

export const docVersion = (number: bigint, content: string) => ({
  info: { number, hash: `hash${number}`, recordedAt: timestampFromDate(new Date('2026-12-06T10:00:00Z')) },
  content: new TextEncoder().encode(content),
});

export let navigate: NavigateFunction;

// The page's location, shown for the test to read, and navigate set to the router's.
// eslint-disable-next-line react-refresh/only-export-components -- fast refresh never loads a test helper
function Location() {
  const l = useLocation();
  const n = useNavigate();
  useEffect(() => void (navigate = n), [n]);
  return <output data-testid="location">{l.pathname + l.search + l.hash}</output>;
}

// page, with its location for the test to read.
export const located = (page: ReactNode) => (
  <>
    <Location />
    {page}
  </>
);

export const location = () => screen.getByTestId('location').textContent;

export function frame(): HTMLIFrameElement {
  return document.querySelector('iframe.doc-frame')!;
}

// The frame says it's ready, and the viewer's messages to it are recorded.
export function frameReady(): unknown[] {
  const posted: unknown[] = [];
  const win = frame().contentWindow!;
  vi.spyOn(win, 'postMessage').mockImplementation((m: unknown) => void posted.push(m));
  fromFrame({ kind: 'ready' });
  return posted;
}

// The browser's answers to the page's media queries, which jsdom has none of: a desktop or a phone,
// asking for reduced motion or not.
export function media({ wide = true, reducedMotion = false }) {
  window.matchMedia = (q: string) =>
    ({
      matches: q.startsWith('(min-width:') ? wide : q === '(prefers-reduced-motion: reduce)' && reducedMotion,
      addEventListener: () => {},
      removeEventListener: () => {},
    }) as unknown as MediaQueryList;
  followBreakpoints(document, 1);
  onTestFinished(() => void delete (window as { matchMedia?: unknown }).matchMedia);
}

// A phone, 768 tall, whose open sheet covers the window from 400 down and the bottom bar from 708.
export function phone() {
  media({ wide: false });
  const style = document.createElement('style');
  style.textContent = '.sheet, .bottom-bar { position: fixed; }';
  document.head.append(style);
  const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.matches('.sheet')) return new DOMRect(0, 400, 400, 368);
    if (this.matches('.bottom-bar')) return new DOMRect(0, 708, 400, 60);
    return new DOMRect();
  });
  // jsdom's elements have none, and a thread's sheet scrolls to its first unseen reply as it opens.
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { value: () => {}, configurable: true });
  onTestFinished(() => {
    style.remove();
    rect.mockRestore();
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  });
}

// The review bar, rather than a sheet's header.
const reviewBar = () => document.querySelector<HTMLElement>('header.app-header')!;

// The version chip in the review bar.
export const versionChip = () => within(reviewBar()).getByRole('button', { name: /^v\d/ });

// Opens the version chip's menu, and picks its item named name: "All versions", "Show the 2 changes since
// you last looked", "Changes since your last comment".
export function fromChip(name: string | RegExp) {
  act(() => versionChip().click());
  act(() => within(screen.getByRole('menu', { name: 'Version' })).getByRole('menuitem', { name }).click());
}

// Shows the changes since the version last shown, from the chip once it's marked. Online, its menu
// lists the versions as it opens.
export async function showChanges() {
  await waitFor(() => expect(versionChip()).toHaveClass('new'));
  fromChip(/since you last looked$/);
}

// What the page said to a screen reader of the last version that came.
export const versionNews = () => within(reviewBar()).getByText(/(changed|edited) the doc|The doc changed/);

export function fromFrame(data: unknown, source: MessageEventSource | null = frame().contentWindow) {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, source }));
  });
}

// Ends the smooth scrolls of the page a test started, which would otherwise end on their timer after it.
export const scrollEnds = () => act(() => void window.dispatchEvent(new Event('scrollend')));

export function rendered(posted: unknown[]): string[] {
  return posted.flatMap((m) => ((m as { kind: string }).kind === 'render' ? [(m as { source: string }).source] : []));
}

// The busy text (BusyText.tsx) whose label is the given element, or null if it isn't one.
export function busyText(label: HTMLElement): HTMLElement | null {
  return label.closest('[role="status"].busy-text');
}

// The last render the viewer sent the frame.
export function lastRender(posted: unknown[]) {
  return posted.filter((m) => (m as { kind: string }).kind === 'render').at(-1) as
    | { source: string; changes: FrameChange[]; highlights: SourceHighlight[] }
    | undefined;
}

// The changes the frame was last told to show.
export function lastChanges(posted: unknown[]): FrameChange[] | undefined {
  const m = posted.filter((m) => ['render', 'changes'].includes((m as { kind: string }).kind)).at(-1);
  return (m as { changes: FrameChange[] } | undefined)?.changes;
}

export const at = timestampFromDate(new Date('2026-12-06T10:00:00Z'));
export const commentMessage = (id: bigint, author: Author, text: string, pickedUp = false, thread = 7n) => ({ id, thread, author, text, createdAt: at, pickedUp });
export const threadMessage = (id: bigint, comments: ReturnType<typeof commentMessage>[], state = PlacementState.UNCHANGED, quote = 'Spec') => ({
  id,
  kind: ThreadKind.COMMENT as ThreadKind,
  anchor: { version: 2n, start: 2n, end: 6n, quote },
  placement: {
    thread: id,
    version: 2n,
    state,
    start: state === PlacementState.DETACHED ? 0n : 2n,
    end: state === PlacementState.DETACHED ? 0n : 6n,
    // Where a detached thread's passage was lost.
    lostAt: undefined as bigint | undefined,
  },
  createdAt: at,
  comments,
});
export type ThreadInit = ReturnType<typeof threadMessage> & { resolvedBy?: Author };

// The owner selects "Spec" in the doc, rendered seq, comments on it with text, and the page calls the
// command.
export function commentOnSpec(text: string, seq = 1) {
  fromFrame({ kind: 'selection', seq, selection: { start: 2, end: 6, rect: { top: 10, left: 5, width: 30, height: 16 }, focus: { top: 10, left: 35, width: 0, height: 16 }, handles: [] } });
  act(() => screen.getByRole('button', { name: 'Comment' }).click());
  const composer = screen.getByRole('form', { name: 'New comment' });
  expect(composer.querySelector('.quote')).toHaveTextContent('Spec');
  typeInBox(within(composer).getByRole('textbox', { name: 'Comment' }), text);
  // On a phone the button is in the bottom bar, outside the composer.
  act(() => screen.getByRole('button', { name: 'Comment' }).click());
}

export const highlights = (posted: unknown[]) => (posted.findLast((m) => (m as { highlights?: unknown }).highlights) as { highlights: unknown[] }).highlights;

export const selectSpec = () =>
  fromFrame({ kind: 'selection', seq: 1, selection: { start: 2, end: 6, rect: { top: 10, left: 5, width: 30, height: 16 }, focus: { top: 10, left: 35, width: 0, height: 16 }, handles: [] } });
