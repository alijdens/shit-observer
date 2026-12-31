// The review page's history of its threads: the URL
// names the open thread, or the comment a link opened it at, and opening or closing one adds an entry, so
// Back and Forward go through them and a reload opens it again. A link's URL may name a passage instead, which
// opens no thread.
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { parsePath, useLocation, useNavigate, useNavigationType } from 'react-router';

import { CHANGES_PARAM, COMMENT_PARAM, PASSAGE_PARAM, THREAD_PARAM } from '../appPages';
import type { Thread } from '../api/threads';
import { withPathsInFragment } from '../reviewAddress';
import { pushUnder } from './backCloses';
import { keptCameFrom } from './fileMove';
import { refTargets, type PassageRef, type Ref, type RefTarget } from './threadRefs';

// What the URL asks the page to open.
export interface ThreadRequest {
  // Back or Forward came to it, rather than a link or a reload.
  back: boolean;
  // None for one naming no thread, or one not in the review.
  target?: RefTarget;
  // The id of the passage a link's URL names.
  passage?: bigint;
}

// Marks the router's state of the entries made here, which a reload keeps.
const OWN_STATE = { thread: true };

// The router's state of an entry that replaced the page's (App.tsx): the query and fragment the page had.
export interface ReplacedState {
  from: string;
}

// Whether Back or Forward moved in this document: until then a traversal's location is the one it loaded.
let traversed = false;
window.addEventListener('popstate', () => (traversed = true));

const ID = /^[1-9][0-9]*$/;

// The thread place, a query and fragment, names, by its own id or one of its comments'.
function named(place: string, threads: readonly Thread[]): RefTarget | undefined {
  const params = new URLSearchParams(parsePath(place).search);
  const thread = params.get(THREAD_PARAM);
  if (thread !== null) return ID.test(thread) ? { thread: BigInt(thread) } : undefined;
  const comment = params.get(COMMENT_PARAM);
  return comment !== null && ID.test(comment) ? refTargets(threads)({ kind: 'comment', id: BigInt(comment) }) : undefined;
}

// The id of the passage place names, without a thread, which goes first.
function namedPassage(place: string): bigint | undefined {
  const params = new URLSearchParams(parsePath(place).search);
  const id = params.get(PASSAGE_PARAM);
  return id !== null && ID.test(id) && !params.has(THREAD_PARAM) && !params.has(COMMENT_PARAM) ? BigInt(id) : undefined;
}

// What the query search names, whether or not the review has it.
export function refNamed(search: string): Ref | PassageRef | undefined {
  const params = new URLSearchParams(search);
  for (const [param, kind] of [[THREAD_PARAM, 'thread'], [COMMENT_PARAM, 'comment'], [PASSAGE_PARAM, 'passage']] as const) {
    const id = params.get(param);
    if (id !== null) return ID.test(id) ? { kind, id: BigInt(id) } : undefined;
  }
  return undefined;
}

// place naming to, or no thread, and no passage.
function naming(place: string, to: RefTarget | undefined): string {
  const params = new URLSearchParams(parsePath(place).search);
  params.delete(THREAD_PARAM);
  params.delete(COMMENT_PARAM);
  params.delete(PASSAGE_PARAM);
  if (to?.comment !== undefined) params.set(COMMENT_PARAM, to.comment.toString());
  else if (to) params.set(THREAD_PARAM, to.thread.toString());
  return withQuery(place, params);
}

// place with params for its query.
function withQuery(place: string, params: URLSearchParams): string {
  const s = params.toString();
  return (s && `?${s}`) + (parsePath(place).hash ?? '');
}

// So Back and Forward leave the doc where it is, for the thread they open to scroll to its passage.
// An entry pushed takes its mode from the one it's pushed on.
const keepScroll = () => void (window.history.scrollRestoration = 'manual');

// threads: the review's, once there are any. live: they are the instance's.
export function useThreadHistory(threads: readonly Thread[] | undefined, live: boolean) {
  const location = useLocation();
  const type = useNavigationType();
  const navigate = useNavigate();
  const state = location.state as Partial<typeof OWN_STATE & ReplacedState> | null;
  const own = !!state?.thread;
  const from = state?.from === undefined ? undefined : withPathsInFragment(state.from);

  // The entry the page came to and has yet to act on: as it opened ('mount'), by a link followed on it
  // or by Back or Forward, those from another page included. None for an entry made here.
  const [arrival, setArrival] = useState<{ key: string; how?: 'mount' | 'link' | 'back' }>(() => ({
    key: location.key,
    how: !own ? 'mount' : type !== 'POP' ? undefined : traversed ? 'back' : 'mount',
  }));
  if (arrival.key !== location.key) setArrival({ key: location.key, how: type === 'POP' ? 'back' : own ? undefined : 'link' });

  // A link's thread waits for the instance's state, so the reply a notification is about is there.
  const { how } = arrival;
  const params = new URLSearchParams(location.search);
  const names = [THREAD_PARAM, COMMENT_PARAM, PASSAGE_PARAM].some((p) => params.has(p));
  const ready = how === 'back' ? !!threads : !!how && names && live;
  const target = ready ? named(location.search, threads ?? []) : undefined;
  const thread = target?.thread;
  const comment = target?.comment;
  // Back to an entry naming one leaves the doc where the owner left it.
  const passage = ready && how !== 'back' ? namedPassage(location.search) : undefined;
  const request = useMemo(
    (): ThreadRequest | undefined =>
      ready && arrival.key === location.key
        ? { back: how === 'back', target: thread === undefined ? undefined : { thread, comment }, ...(passage !== undefined && { passage }) }
        : undefined,
    [ready, how, thread, comment, passage, arrival.key, location.key],
  );

  // The URL as the entries made so far leave it, ahead of the render the router's takes.
  const place = useRef(location.search + location.hash);
  useLayoutEffect(() => {
    place.current = location.search + location.hash;
  }, [location]);
  const current = useRef(threads);
  useLayoutEffect(() => {
    current.current = threads;
  }, [threads]);

  const go = useCallback(
    (to: string, replace = false) => {
      place.current = to;
      void navigate(parsePath(to), { state: { ...OWN_STATE, ...keptCameFrom() }, replace });
    },
    [navigate],
  );

  // The owner opened to, or closed the open thread.
  const record = useCallback(
    (to?: RefTarget) =>
      pushUnder(() => {
        if (named(place.current, current.current ?? [])?.thread === to?.thread) return;
        keepScroll();
        go(naming(place.current, to));
      }),
    [go],
  );

  // Acts once on each arrival: opened says whether the request's thread or passage is in the review.
  // By arrival, not its key: Back can come to one entry again.
  const handled = useRef<typeof arrival>(undefined);
  const done = useCallback(
    (opened: boolean) => {
      if (handled.current === arrival) return;
      handled.current = arrival;
      setArrival((a) => ({ key: a.key }));
      if (arrival.how === 'back') return;
      pushUnder(() => {
        const to = place.current;
        if (!opened) return go(from ?? naming(to, undefined), true);
        // What goes under the link's entry: what it replaced, or for a link opening the page an entry with
        // the thread closed, as opening it on the page would leave. A reload's entry has one.
        const under = from ?? (arrival.how === 'mount' && !own ? naming(to, undefined) : undefined);
        const threadOf = (s: string) => named(s, current.current ?? [])?.thread;
        if (under === undefined || threadOf(under) === threadOf(to)) return go(to, true);
        keepScroll();
        go(under, true);
        go(to);
      });
    },
    [arrival, own, from, go],
  );

  // Drops a link's request for the doc's changes, so a reload doesn't show them again.
  const dropChanges = useCallback(
    () =>
      pushUnder(() => {
        const params = new URLSearchParams(parsePath(place.current).search);
        params.delete(CHANGES_PARAM);
        go(withQuery(place.current, params), true);
      }),
    [go],
  );

  return { request, done, record, dropChanges };
}
