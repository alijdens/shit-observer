// What the agent did while the owner watches: its reply
// on a thread whose card is on screen makes the reply glow; its replies and resolves on threads that
// aren't, and the threads it opens, show one toast, which opens them. Only for changes that arrive live, on
// the version the threads are drawn on. What other people
// write in a shared review is noticed as what the agent writes.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import { TheAgent } from '../agentName';
import type { Comment, Thread } from '../api/threads';
import { alignDocs, mapEndForward, mapForward } from './diff';
import type { SidesAsked } from './DocFrame';
import { isNews, OWNER, whoWrote, type Named, type Reader } from './reader';
import { GLOW_MS } from './resolvedGlow';
import { commentKey, threadKey } from './threadsModel';

// A change this soon after the previous one joins its toast.
export const GROUP_MS = 2000;
// A toast stays this long after its last change.
export const TOAST_MS = 6000;

// Where a version changed the doc, in its source.
export interface ChangedAt extends SidesAsked {
  source: string;
}

// Where the agent changed the doc out of the view:
// above it, below it or both, and the changes of the latest version that did, which the
// toast goes to.
export interface DocChanged {
  above: boolean;
  below: boolean;
  at: ChangedAt;
}

// Where the changes at are in source, a later version of the doc, which may have changed them again: a range
// a later change took whole is the point where that change ends.
export function changesIn(at: ChangedAt, source: string): SidesAsked {
  const edits = alignDocs(at.source, source);
  const ranges = at.ranges.map((r) => ({ start: mapForward(edits, r.start).at, end: mapEndForward(edits, r.end) }));
  return {
    ranges: ranges.filter((r) => r.end > r.start),
    points: [...ranges.filter((r) => r.end <= r.start).map((r) => r.start), ...(at.points ?? []).map((p) => mapForward(edits, p).at)],
  };
}

// The threads a toast is about, by key: those opened, or else answered, by the agent or by someone else than the
// reader; and those the agent resolved without writing in them; and the doc, when the agent changed it out of view.
export interface AgentToast {
  opened: string[];
  answered: string[];
  resolved: string[];
  doc?: DocChanged;
  // The comments that opened and answered them, set unless the agent wrote them all.
  written?: Comment[];
}

interface Shown extends Omit<AgentToast, 'written'> {
  written: Comment[];
  // Bumped by every change, which keeps the toast up for TOAST_MS more.
  n: number;
  // Within GROUP_MS of its last change.
  grouping: boolean;
}

// The threads opened, replied in or, by the agent, resolved between before and after, with the comments that are
// news to the reader, the one that opened the thread included.
function changesBetween(before: Thread[], after: Thread[], reader: Reader): { key: string; opened: boolean; replies: Comment[]; resolved: boolean }[] {
  return after.flatMap((t) => {
    const was = before.find((b) => b.id === t.id);
    const replies = t.comments.filter((c) => isNews(c, reader) && !was?.comments.some((b) => b.id === c.id));
    const resolved = t.resolved?.by === 'agent' && !was?.resolved;
    const opened = !was && !!t.comments[0] && isNews(t.comments[0], reader);
    return replies.length || resolved ? [{ key: threadKey(t.id), opened, replies, resolved }] : [];
  });
}

function union(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b])];
}

export interface AgentNotices {
  toast?: AgentToast;
  // What glows, thread cards and comments by their keys, each with the change that set it.
  glows: ReadonlyMap<string, number>;
  // Makes these cards or comments glow.
  glow: (keys: string[]) => void;
  // A version that arrived live changed the doc out of the view only.
  changedDoc: (doc: DocChanged) => void;
  dismiss: () => void;
}

// A doc change joins the toast within GROUP_MS of its last change, as threads do, and while the toast is
// about threads at all: the agent answering and editing in one breath is one toast.
function withDoc(toast: Shown | undefined, doc: DocChanged): Shown {
  const n = (toast?.n ?? 0) + 1;
  if (!toast || !(toast.grouping || toast.opened.length || toast.answered.length || toast.resolved.length)) {
    return { opened: [], answered: [], resolved: [], written: [], doc, n, grouping: true };
  }
  const was = toast.doc;
  return { ...toast, doc: was ? { above: was.above || doc.above, below: was.below || doc.below, at: doc.at } : doc, n, grouping: true };
}

// live: the threads' latest change came live. shown: the threads are drawn (the latest version). onScreen:
// whether a thread's card is where the owner can see it. showsReply: whether a reply that comes on it now is.
export function useAgentNotices(
  threads: Thread[],
  live: boolean,
  shown: boolean,
  onScreen: (key: string) => boolean,
  showsReply: (key: string) => boolean = onScreen,
  reader: Reader = OWNER,
): AgentNotices {
  const [known, setKnown] = useState(threads);
  const [toast, setToast] = useState<Shown>();
  const [glows, setGlows] = useState<{ keys: ReadonlyMap<string, number>; n: number }>({ keys: new Map(), n: 0 });
  if (threads !== known) {
    setKnown(threads);
    const changes = live && shown ? changesBetween(known, threads, reader) : [];
    const glowing = changes.flatMap((c) => (showsReply(c.key) ? c.replies.map((r) => commentKey(r.id)) : []));
    if (glowing.length) {
      const n = glows.n + 1;
      setGlows({ keys: new Map([...glows.keys, ...glowing.map((k) => [k, n] as const)]), n });
    }
    const off = changes.filter((c) => !(c.replies.length ? showsReply(c.key) : onScreen(c.key)));
    if (off.length) {
      const opened = off.filter((c) => c.opened).map((c) => c.key);
      const answered = off.filter((c) => c.replies.length).map((c) => c.key);
      const resolved = off.filter((c) => c.resolved).map((c) => c.key);
      const written = off.flatMap((c) => c.replies);
      const n = (toast?.n ?? 0) + 1;
      setToast(
        toast?.grouping
          ? {
              ...toast,
              opened: union(toast.opened, opened),
              answered: union(toast.answered, answered),
              resolved: union(toast.resolved, resolved),
              written: [...toast.written, ...written],
              n,
              grouping: true,
            }
          : { opened, answered, resolved, written, n, grouping: true },
      );
    }
  }

  const n = toast?.n;
  const grouping = toast?.grouping;
  useEffect(() => {
    if (n === undefined) return;
    const t = setTimeout(() => setToast(undefined), TOAST_MS);
    return () => clearTimeout(t);
  }, [n]);
  useEffect(() => {
    if (!grouping) return;
    const t = setTimeout(() => setToast((cur) => cur && { ...cur, grouping: false }), GROUP_MS);
    return () => clearTimeout(t);
  }, [n, grouping]);

  useEffect(() => {
    if (!glows.n) return;
    const n = glows.n;
    const t = setTimeout(() => setGlows((g) => ({ ...g, keys: new Map([...g.keys].filter(([, at]) => at > n)) })), GLOW_MS);
    return () => clearTimeout(t);
  }, [glows.n]);
  const glow = useCallback((keys: string[]) => setGlows((g) => ({ keys: new Map([...g.keys, ...keys.map((k) => [k, g.n + 1] as const)]), n: g.n + 1 })), []);
  const changedDoc = useCallback((doc: DocChanged) => setToast((cur) => withDoc(cur, doc)), []);

  return {
    toast:
      shown && toast
        ? {
            opened: toast.opened,
            answered: toast.answered.filter((k) => !toast.opened.includes(k)),
            resolved: toast.resolved.filter((k) => !toast.written.some((c) => c.author === 'agent' && threadKey(c.thread) === k)),
            ...(toast.doc && { doc: toast.doc }),
            ...(toast.written.some((c) => c.author !== 'agent') && { written: toast.written }),
          }
        : undefined,
    glows: glows.keys,
    glow,
    changedDoc,
    dismiss: () => setToast(undefined),
  };
}

const NONE: ReadonlySet<string> = new Set();

// Reports which thread cards under root (articles with data-thread, the thread's key) are in the window,
// whenever that changes, and none once unmounted. Cards come and go with every render, so they're looked
// up after each.
export function useCardsInWindow(root: RefObject<HTMLElement | null>, onChange: (keys: ReadonlySet<string>) => void): void {
  const watch = useRef<{ observer: IntersectionObserver; cards: Map<Element, boolean>; report: () => void }>(undefined);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const cards = new Map<Element, boolean>();
    const report = () => onChange(new Set([...cards].flatMap(([el, on]) => (on ? [(el as HTMLElement).dataset.thread!] : []))));
    const observer = new IntersectionObserver((entries) => {
      for (const e of entries) if (cards.has(e.target)) cards.set(e.target, e.isIntersecting);
      report();
    });
    watch.current = { observer, cards, report };
    return () => {
      observer.disconnect();
      watch.current = undefined;
      onChange(NONE);
    };
  }, [onChange]);
  useEffect(() => {
    const w = watch.current;
    if (!w || !root.current) return;
    const now = new Set(root.current.querySelectorAll('article[data-thread]'));
    for (const el of now) {
      if (w.cards.has(el)) continue;
      w.cards.set(el, false);
      w.observer.observe(el);
    }
    let gone = false;
    for (const [el, on] of w.cards) {
      if (now.has(el)) continue;
      w.observer.unobserve(el);
      w.cards.delete(el);
      gone ||= on;
    }
    if (gone) w.report();
  });
}

// What a toast says, its names apart for them to show with what they are marked as: "Ana" and " commented on a
// passage", "Ana" and " replied in 2 threads", or "3 new comments" from several, the agent among them. What the
// agent did besides comes after: "; Claude resolved a thread".
export function toastParts(toast: AgentToast, agent?: string, reader: Reader = OWNER): (string | Named)[] {
  const { opened, answered, resolved, doc, written } = toast;
  if (!written) return [toastText(toast, agent)];
  const rest = resolved.length || doc ? [`; ${toastText({ opened: [], answered: [], resolved, doc }, agent)}`] : [];
  const by = written.map((c) => ({ author: c.author, ...whoWrote({ ...c, device: c.device?.description }, reader, agent) }));
  const [{ author, ...first }] = by;
  if (by.some((w) => w.author !== author || w.name !== first.name)) return [`${written.length} new comments`, ...rest];
  if (author === 'device') return [first, ' reported a problem', ...rest];
  const did = [
    ...(opened.length ? [`commented on ${opened.length > 1 ? `${opened.length} passages` : 'a passage'}`] : []),
    ...(answered.length ? [answered.length > 1 ? `replied in ${answered.length} threads` : 'replied'] : []),
  ];
  return [first, ` ${did.join(' and ')}`, ...rest];
}

// "Claude commented on a passage", "Claude answered 2 threads and resolved 1", or "The agent …" without
// its name (agent): threads, not events, each counted once. A thread the agent opened reads as its comment
// on a passage, never as a reply. The doc, alone, says where it changed
// ("Claude changed the doc above"), and after threads only that it did.
export function toastText({ opened, answered, resolved, doc }: AgentToast, agent?: string): string {
  const kinds = [opened, answered, resolved].filter((k) => k.length).length;
  if (!kinds && doc) return `${TheAgent(agent)} changed the doc ${doc.above && doc.below ? 'above and below' : doc.above ? 'above' : 'below'}`;
  const alone = kinds === 1 && !doc;
  const count = (n: number, noun: string) => (n > 1 ? `${n} ${noun}s` : alone ? `a ${noun}` : `1 ${noun}`);
  const did = [
    ...(opened.length ? [`commented on ${count(opened.length, 'passage')}`] : []),
    ...(answered.length ? [`answered ${count(answered.length, 'thread')}`] : []),
    // After the threads answered, the count alone says threads.
    ...(resolved.length ? [`resolved ${answered.length ? resolved.length : count(resolved.length, 'thread')}`] : []),
    ...(doc ? ['changed the doc'] : []),
  ];
  return `${TheAgent(agent)} ${did.length > 1 ? `${did.slice(0, -1).join(', ')} and ${did.at(-1)}` : did[0]}`;
}
