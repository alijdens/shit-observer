// What the viewer shows of a review's threads: those the instance sent, with the reader's comments this
// device sent merged in, each drawn only where the instance placed it in the version shown.
import { PlacementState, type Author, type Comment, type EditConflictTexts, type Thread, type ThreadKind } from '../api/threads';
import type { CachedReview, Drafts, SeenComments } from '../cache/reviewCache';
import type { Rect } from '../frame/messages';
import type { AnsweredComment, PendingComment } from '../cache/sentComments';
import { isMine, isNews, OWNER, type Reader } from './reader';

// sending: the instance hasn't acknowledged it, or a guest's that the owner sent to the agent, until the review says
// so. held: a guest's, which waits for the owner to send it to the agent. waiting: acknowledged, not picked up by the agent yet. pickedUp: the agent read it.
export type Delivery = 'sending' | 'held' | 'waiting' | 'pickedUp';

export interface ShownComment {
  key: string;
  // Unset while the instance doesn't have it.
  id?: bigint;
  author: Author;
  // Shown as text, never as HTML.
  text: string;
  // A device report's device, as it describes itself ("Chrome on Android").
  device?: string;
  // A guest's: the name it came with, and whether this browser's guest wrote it (../api/threads.ts, Comment).
  guestName?: string;
  own?: boolean;
  // Set on the comments that go to the agent, but to a guest on its own alone, as it isn't told of others'.
  delivery?: Delivery;
  // A guest's, sent to the agent after the agent's last comment, though that one follows it.
  sentLate?: boolean;
  // One the reader hasn't seen yet of those that are news to them (reader.ts, isNews).
  isNew: boolean;
}

// Where a thread is in the version shown: on a range of its source, waiting for the instance to place
// it, or detached.
export type Where =
  | { kind: 'placed'; start: number; end: number; state: PlacementState }
  | { kind: 'placing' }
  // at: the source offset where its passage was lost, unset for a thread detached since its creation.
  | { kind: 'detached'; at?: number };

export interface ShownThread {
  // Stable while shown: 't' and the thread's id, or 's' and the delivery id while the thread is sending.
  key: string;
  // Unset while sending.
  id?: bigint;
  kind: ThreadKind;
  // The delivery id of the comment that made it: set while sending, and on the instance's thread that
  // took a sending one's place while this device knows which it took.
  delivery?: string;
  // The source text the thread was made on, and the version it was made on.
  quote: string;
  version: bigint;
  where: Where;
  // Its passage's source text in the version shown, and that version, when the instance placed it there.
  now?: { version: bigint; text: string };
  resolved?: { by: Author };
  // A render problem's: the description of the device whose report opened it.
  reporter?: string;
  // An edit conflict's: the passage as the owner started it, their text, and the passage when it conflicted.
  conflict?: EditConflictTexts;
  comments: ShownComment[];
  // The agent picked up the latest comment sent to it and hasn't replied since, and isn't listening.
  agentWorking: boolean;
  // The id of its latest comment that is news to the reader, recorded as seen once they opened the thread.
  latestNews?: bigint;
  // The owner's reply to it is a draft, or it is a new comment the owner hasn't sent, whose one comment is
  // the draft's text.
  draft?: 'reply' | 'comment';
}

// The key of a thread the instance sent.
export const threadKey = (id: bigint) => `t${id}`;

// The key of a comment the instance sent.
export const commentKey = (id: bigint) => `c${id}`;

// The key of a thread while its comment is sending.
export const sendingKey = (delivery: string) => `s${delivery}`;

// The key of a new comment the owner hasn't sent, by its draft's id.
export const unsentKey = (draft: string) => `u${draft}`;

// What names the new comment being written among the column's boxes and the doc's highlights, and seeds its
// marker strokes.
export const DRAFT = 'draft';

// What a thread's marker strokes are generated from. One still sending has no id yet: its strokes change
// once, when it's confirmed.
export const strokeSeed = (t: ShownThread) => (t.id !== undefined ? String(t.id) : (t.delivery ?? t.key));

export interface ThreadsInput {
  review: CachedReview;
  pending: PendingComment[];
  answered: AnsweredComment[];
  // The guests' comments this device sent to the agent.
  guestsSent?: ReadonlySet<bigint>;
  seen: SeenComments;
}

function where(t: Thread, review: CachedReview): Where {
  const doc = review.doc;
  const p = doc?.placements.find((p) => p.thread === t.id) ?? t.placement;
  if (!doc || !p || p.version !== doc.number) return { kind: 'placing' };
  if (p.state === PlacementState.DETACHED) return p.at === undefined ? { kind: 'detached' } : { kind: 'detached', at: p.at };
  return { kind: 'placed', start: p.start, end: p.end, state: p.state };
}

// The agent picks up the owner's and the guests' comments and the devices' reports, which wait for it until then.
const forAgent = (c: Comment) => c.author === 'owner' || c.author === 'device' || c.author === 'guest';

function delivered(c: Comment, reader: Reader, guestsSent?: ReadonlySet<bigint>): Delivery | undefined {
  if (reader.guest ? !isMine(c, reader) : !forAgent(c)) return undefined;
  if (c.waiting) return guestsSent?.has(c.id) ? 'sending' : 'held';
  return c.pickedUp ? 'pickedUp' : 'waiting';
}

// Whether the owner sent this guest's comment, delivered so, to the agent after latestAgent, the thread's last comment
// of the agent's, which then doesn't answer it though it is newer.
const sentLate = (c: Comment, delivery: Delivery | undefined, latestAgent: bigint): boolean =>
  c.author === 'guest' && delivery !== 'held' && (!c.pickedUp || (c.sentAfter !== undefined && latestAgent <= c.sentAfter));

// The comment the agent has to answer: the latest one sent to it, sending included, that its last comment
// doesn't answer. One the owner holds isn't, but what came before it still is.
function forAgentToAnswer(comments: ShownComment[]): ShownComment | undefined {
  const answer = comments.findLastIndex((c) => c.author === 'agent');
  return comments.findLast((c, i) => c.delivery !== undefined && c.delivery !== 'held' && (i > answer || c.sentLate));
}

// The reader's comment as this device shows it before the instance has it.
const mine = ({ guest }: Reader): Pick<ShownComment, 'author' | 'own'> => (guest ? { author: 'guest', own: true } : { author: 'owner' });

// The threads to show, oldest first. Their content is the review's only: a comment this device sent shows
// as sending until the review holds it.
export function shownThreads({ review, pending: sent, answered, guestsSent, seen }: ThreadsInput): ShownThread[] {
  const reader = review.sharing ?? OWNER;
  const held = new Set(review.threads.flatMap((t) => t.comments.map((c) => c.id)));
  // The instance's event for a comment can come before its acknowledgement: a sent comment the review
  // already holds, as a comment of the reader's with its text that came after it was sent and that no answer
  // claims, is shown as that one.
  const claimed = new Set(answered.map((a) => a.id));
  const arrived = (c: Comment | undefined) => {
    if (c) claimed.add(c.id);
    return c !== undefined;
  };
  // The sending thread each of the instance's took the place of, by id, whichever came first.
  const tookPlaceOf = new Map(answered.flatMap((a) => (a.comment.kind === 'thread' ? [[a.thread, a.delivery] as const] : [])));
  const unanswered = sent.filter(({ delivery, comment: s, after }) => {
    const theirs = (c: Comment | undefined): c is Comment =>
      c !== undefined && after !== undefined && c.id > after && isMine(c, reader) && c.text === s.text && !claimed.has(c.id);
    if (s.kind === 'reply') {
      const t = review.threads.find((t) => t.id === s.thread);
      return !arrived(t?.comments.findLast(theirs));
    }
    const t = review.threads.find((t) => t.anchor.version === s.anchor.version && t.anchor.quote === s.anchor.quote && theirs(t.comments[0]));
    if (t) tookPlaceOf.set(t.id, delivery);
    return !arrived(t?.comments[0]);
  });
  // Acknowledged ones first, as they were sent first.
  const pending = [...answered.filter((a) => !held.has(a.id)), ...unanswered];
  const byId = (a: { id: bigint }, b: { id: bigint }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const out: ShownThread[] = [...review.threads].sort(byId).map((t) => {
    const comments = [...t.comments].sort(byId);
    const lastSeen = seen[t.id.toString()] ?? 0n;
    const latestAgent = comments.findLast((c) => c.author === 'agent')?.id ?? 0n;
    const shown = comments.map((c): ShownComment => {
      const delivery = delivered(c, reader, guestsSent);
      return {
        key: commentKey(c.id),
        id: c.id,
        author: c.author,
        text: c.text,
        ...(c.author === 'device' && { device: c.device?.description ?? '' }),
        ...(c.author === 'guest' && { guestName: c.guestName, own: c.own, sentLate: sentLate(c, delivery, latestAgent) }),
        delivery,
        isNew: isNews(c, reader) && c.id > lastSeen,
      };
    });
    for (const p of pending) {
      if (p.comment.kind === 'reply' && p.comment.thread === t.id) {
        shown.push({ key: sendingKey(p.delivery), ...mine(reader), text: p.comment.text, delivery: 'sending', isNew: false });
      }
    }
    const agentWorking = !t.resolved && !review.listening && !review.ended && forAgentToAnswer(shown)?.delivery === 'pickedUp';
    const w = where(t, review);
    return {
      key: threadKey(t.id),
      id: t.id,
      kind: t.kind,
      delivery: tookPlaceOf.get(t.id),
      quote: t.anchor.quote,
      version: t.anchor.version,
      where: w,
      ...(w.kind === 'placed' && review.doc && { now: { version: review.doc.number, text: review.doc.content.slice(w.start, w.end) } }),
      resolved: t.resolved && { by: t.resolved.by },
      ...(t.kind === 'render_problem' && { reporter: t.reporter?.description ?? '' }),
      ...(t.conflict && { conflict: t.conflict }),
      comments: shown,
      agentWorking,
      latestNews: comments.findLast((c) => isNews(c, reader))?.id,
    };
  });
  for (const p of pending) {
    if (p.comment.kind !== 'thread') continue;
    const { anchor, text } = p.comment;
    // Drawn on its selection only on the version it was made on, until the instance places it.
    const w: Where =
      review.doc?.number === anchor.version
        ? { kind: 'placed', start: anchor.start, end: anchor.end, state: PlacementState.UNCHANGED }
        : { kind: 'placing' };
    out.push({
      key: sendingKey(p.delivery),
      kind: 'comment',
      delivery: p.delivery,
      quote: anchor.quote,
      version: anchor.version,
      where: w,
      comments: [{ key: sendingKey(p.delivery), ...mine(reader), text, delivery: 'sending', isNew: false }],
      agentWorking: false,
    });
  }
  return out;
}

// The threads with the reader's drafts: an open one with a reply
// draft is marked, and each new comment not sent but the one being written, writing, follows as a thread,
// drawn on its selection only on the version it was made on.
export function withDrafts(threads: ShownThread[], drafts: Drafts, version: bigint | undefined, writing?: string, reader: Reader = OWNER): ShownThread[] {
  const out = threads.map((t): ShownThread => (t.id !== undefined && !t.resolved && t.id.toString() in drafts.replies ? { ...t, draft: 'reply' } : t));
  for (const [id, { anchor, text }] of Object.entries(drafts.comments)) {
    if (id === writing) continue;
    const key = unsentKey(id);
    out.push({
      key,
      kind: 'comment',
      quote: anchor.quote,
      version: anchor.version,
      where: version === anchor.version ? { kind: 'placed', start: anchor.start, end: anchor.end, state: PlacementState.UNCHANGED } : { kind: 'placing' },
      comments: [{ key, ...mine(reader), text, isNew: false }],
      agentWorking: false,
      draft: 'comment',
    });
  }
  return out;
}

// Where a thread is in the source of the version shown: its passage's start, or the point where a detached
// one's passage was lost; undefined for one waiting to be placed or detached with no point.
export function docAt(t: ShownThread): number | undefined {
  return t.where.kind === 'placed' ? t.where.start : t.where.kind === 'detached' ? t.where.at : undefined;
}

// Threads in the order of where they are in the doc (docAt), then those that aren't anywhere in it.
export function inDocOrder(threads: ShownThread[]): ShownThread[] {
  const at = (t: ShownThread) => docAt(t) ?? Infinity;
  return [...threads].sort((a, b) => at(a) - at(b));
}

export interface Steps {
  order: ShownThread[];
  // Where the open one is in order; -1 for none.
  at: number;
}

// The threads Previous and Next step through, new comments not sent among them, and where the one open is
// in them: the new comment being written, at its passage, or else the active thread. New comments on one
// start come after its sent threads, by their ends and then their keys, so that their order doesn't change
// with which one is being written.
export function stepOrder(threads: ShownThread[], writing: ShownThread | undefined, active: string | undefined): Steps {
  const end = (t: ShownThread) => (t.where.kind === 'placed' ? t.where.end : Infinity);
  const unsent = [...threads.filter((t) => t.draft === 'comment'), ...(writing ? [writing] : [])].sort(
    (a, b) => end(a) - end(b) || a.key.localeCompare(b.key),
  );
  const order = inDocOrder([...threads.filter((t) => t.draft !== 'comment'), ...unsent]);
  const open = writing?.key ?? active;
  return { order, at: open === undefined ? -1 : order.findIndex((t) => t.key === open) };
}

export interface UnreadSteps {
  // The threads left to read: those with unseen replies but the open one.
  count: number;
  next?: ShownThread;
  previous?: ShownThread;
}

// The Unread stepper's steps: those of Previous and Next with unseen replies among the threads beside the
// doc, held so the count doesn't jump while a reply is read, but for the open one; the next and previous of
// them around the open one, wrapping around from the last to the first and back, or with none open the
// first and the last.
export function unreadSteps({ order, at }: Steps, beside: ReadonlySet<string>): UnreadSteps {
  const unread = order.flatMap((t, i) => (i !== at && beside.has(t.key) && newReplies(t) > 0 ? [{ t, i }] : []));
  return {
    count: unread.length,
    next: (unread.find(({ i }) => i > at) ?? unread[0])?.t,
    previous: (unread.findLast(({ i }) => i < at) ?? unread.at(-1))?.t,
  };
}

// The positions the frame reported of the threads' passages, by key, with a thread the instance took a
// sending one's place with at the sending one's until the frame reports it under its own key, a message
// away: its marker or card stays put meanwhile instead of leaving and coming back.
export function keptAcrossTaking(positions: Map<string, Rect[]>, threads: ShownThread[]): Map<string, Rect[]> {
  let kept = positions;
  for (const t of threads) {
    if (t.id === undefined || t.delivery === undefined || positions.has(t.key)) continue;
    const rects = positions.get(sendingKey(t.delivery));
    if (!rects) continue;
    if (kept === positions) kept = new Map(positions);
    kept.set(t.key, rects);
  }
  return kept;
}

// A detached thread whose passage left no point to sit at, which goes at the top.
export const atTop = (t: ShownThread): boolean => t.where.kind === 'detached' && t.where.at === undefined;

// The threads somewhere in the version shown (docAt), by the line each starts on, in the doc's order, after
// those at the top, whose positions are the doc's first block's (ThreadsView.tsx, highlights).
export function markerLines(threads: ShownThread[], positions: Map<string, Rect[]>): Map<number, ShownThread[]> {
  const byTop = new Map<number, ShownThread[]>();
  for (const t of [...threads.filter(atTop), ...inDocOrder(threads.filter((t) => !atTop(t)))]) {
    const top = positions.get(t.key)?.[0]?.top;
    if ((docAt(t) === undefined && !atTop(t)) || top === undefined) continue;
    const at = Math.round(top);
    byTop.set(at, [...(byTop.get(at) ?? []), t]);
  }
  return byTop;
}

export function newReplies(t: ShownThread): number {
  return t.comments.filter((c) => c.isNew).length;
}

// Whether the agent opened the thread, which then reads as the agent's, never the owner's.
export const byAgent = (t: ShownThread): boolean => t.comments[0]?.author === 'agent';

// What an unseen comment is called: a comment while the one that opened the thread is unseen, since
// that one replies to nothing, or else a reply.
export const newNoun = (t: ShownThread): 'comment' | 'reply' => (t.comments[0]?.isNew ? 'comment' : 'reply');

// "1 new reply", "3 new replies", or "1 new comment" for a thread another opened that the reader hasn't.
export function newLabel(t: ShownThread): string {
  const n = newReplies(t);
  const noun = newNoun(t);
  return `${n} new ${n === 1 ? noun : noun === 'reply' ? 'replies' : 'comments'}`;
}

// Whether the thread is beside the doc (the desktop column, a phone's markers): an unresolved one, detached
// or not, the open thread, and any with a reply the owner hasn't seen; the rest are in the thread list.
// seenKept: whether the browser keeps which replies were seen, without which no reply counts as unseen.
export function besideDoc(t: ShownThread, active: string | undefined, seenKept = true): boolean {
  return !t.resolved || t.key === active || (seenKept && newReplies(t) > 0);
}

// The keys of the comments a card opened in the desktop column folds: those between the first and the one before
// the latest, which it often answers, or before the oldest new reply when that comes before the latest, as folding a
// new reply would hide what the owner should notice. at: the comment
// a reference led to, which isn't folded either, nor the one before it and those after it.
export function foldedComments(comments: ShownComment[], at?: string): ReadonlySet<string> {
  const latest = comments.length - 1;
  const after = (i: number) => (i > 0 ? i : Infinity);
  const shownFrom = Math.min(latest, after(comments.findIndex((c, i) => i > 0 && c.isNew)), after(comments.findIndex((c) => c.key === at)));
  return new Set(comments.slice(1, Math.max(1, shownFrom - 1)).map((c) => c.key));
}

// What an open card keeps folded of folded once a reference shows at: those before the one before it, all when at
// isn't folded.
export function foldedBefore(folded: ReadonlySet<string>, comments: ShownComment[], at: string): ReadonlySet<string> {
  if (!folded.has(at)) return folded;
  return new Set(comments.slice(0, comments.findIndex((c) => c.key === at) - 1).flatMap((c) => (folded.has(c.key) ? [c.key] : [])));
}

// Where a thread's back-and-forth stands, as a phone's marker shows it: whose turn it is, or that a reply
// waits to be read, or that it is a new comment not sent. A device's report waits on the agent as the owner's
// comments do, and a guest's comment once the owner sent it.
export type ThreadState = 'draft' | 'sending' | 'waiting' | 'agentOnIt' | 'newReply' | 'quiet';

export function threadState(t: ShownThread): ThreadState {
  if (t.draft === 'comment') return 'draft';
  // Ahead of what the agent has, as a guest may write while it is at work.
  if (t.comments.at(-1)?.isNew) return 'newReply';
  return onItsWay(t) ?? (agentHasIt(t) ? 'agentOnIt' : newReplies(t) > 0 ? 'newReply' : 'quiet');
}

// Whether the agent picked up what it has to answer in the thread. An edit conflict starts with no comment, the
// agent merging it.
export function agentHasIt(t: ShownThread): boolean {
  if (t.kind === 'edit_conflict' && !t.comments.length) return !t.resolved;
  return forAgentToAnswer(t.comments)?.delivery === 'pickedUp';
}

// The delivery of what the agent has to answer in the thread, until it picks it up.
export function onItsWay(t: ShownThread): 'sending' | 'waiting' | undefined {
  const delivery = forAgentToAnswer(t.comments)?.delivery;
  return delivery === 'sending' || delivery === 'waiting' ? delivery : undefined;
}

// Most pressing first: a reply to read, then what's on its way to the agent, then what the agent has, then
// what the owner hasn't sent.
const PRESSING: ThreadState[] = ['newReply', 'sending', 'waiting', 'agentOnIt', 'draft', 'quiet'];

// Threads in doc order from the most pressing, keeping that order among equals.
export function byPressing<T>(threads: T[], state: (t: T) => ThreadState): T[] {
  const rank = (t: T) => PRESSING.indexOf(state(t));
  return [...threads].sort((a, b) => rank(a) - rank(b));
}

// The most pressing of threads in doc order, the first of them among equals.
export function mostPressing<T>(threads: T[], state: (t: T) => ThreadState): T {
  return byPressing(threads, state)[0];
}

export interface Box {
  key: string;
  // Where it would sit, level with its passage.
  top: number;
  height: number;
}

export const STACK_GAP = 8;

// Stacks the boxes of a column so none overlaps, each as close below its passage as the ones above
// allow; the active one sits level with its passage, and those above it move up to make room. None sits
// above start, where the column's cards do.
export function stack(boxes: Box[], active?: string, gap = STACK_GAP, start = 0): Map<string, number> {
  const sorted = [...boxes].sort((a, b) => a.top - b.top);
  const tops = sorted.map((b) => Math.max(start, b.top));
  const down = (from: number) => {
    for (let i = Math.max(from, 1); i < sorted.length; i++) {
      tops[i] = Math.max(tops[i], tops[i - 1] + sorted[i - 1].height + gap);
    }
  };
  const a = sorted.findIndex((b) => b.key === active);
  if (a < 0) down(1);
  else {
    tops[a] = Math.max(start, sorted[a].top);
    down(a + 1);
    for (let i = a - 1; i >= 0; i--) tops[i] = Math.min(tops[i], tops[i + 1] - gap - sorted[i].height);
    if (tops[0] < start) {
      tops[0] = start;
      down(1);
    }
  }
  return new Map(sorted.map((b, i) => [b.key, tops[i]]));
}

// How far a card may land from its passage before the column is crowded there: more than a preview's
// height (about 90 to 140), so two threads in one sentence, or three a few lines apart, stay cards.
export const CROWDED = 200;

export interface Card extends Box {
  // Never collapses: the active thread, a reply or new comment being written, an exploded circle's card.
  keep?: boolean;
  // A collapsed line's circle, which takes its room in the column but never counts as crowded.
  circle?: boolean;
  // It has a reply the owner hasn't seen.
  unread?: boolean;
}

// A collapsed card's circle in the column: a phone's marker, at its size.
export const CIRCLE = 44;

export const circleKey = (line: number) => `circle@${line}`;

const PANEL_MARGIN = 8;

// Whether a circle's panel of its threads (CirclePreview.tsx) opens upward from the circle's bottom rather than
// down from its top, and the height it may take, to stay inside area (the column's part in the window): upward
// only when it doesn't fit below and there is more room above. height: what its content takes.
export function panelFit(circle: { top: number; bottom: number }, area: { top: number; bottom: number }, height: number): { up: boolean; max: number } {
  const below = area.bottom - PANEL_MARGIN - circle.top;
  const above = circle.bottom - (area.top + PANEL_MARGIN);
  const up = height > below && above > below;
  return { up, max: Math.max(up ? above : below, CIRCLE) };
}

// The hiding of each circle's panel shown, for an Escape pressed in the doc, whose frame keeps its keys from
// the page's window and passes the viewer only a message.
export type ShownPanels = Set<() => void>;

// Whether there was a panel to hide, which then takes the Escape.
export function hidePanels(panels: ShownPanels): boolean {
  const any = panels.size > 0;
  for (const hide of [...panels]) hide();
  return any;
}

// The column's boxes once the cards in `out` have collapsed: the others, and one circle per line, by the
// line their passages start on, in place of that line's first collapsed card.
export function withCircles(cards: Card[], out: ReadonlySet<string>): Card[] {
  const lines = new Set<number>();
  return cards.flatMap((c) => {
    if (!out.has(c.key)) return [c];
    const line = Math.round(c.top);
    if (lines.has(line)) return [];
    lines.add(line);
    return [{ key: circleKey(line), top: c.top, height: CIRCLE, keep: true, circle: true }];
  });
}

// The column's cards with those of an exploded circle out (CirclePreview.tsx): in the order of out, the most
// pressing first, where the first of them was among cards, all level with its line, so the stack keeps
// them together in that order. None of them collapses while out, as the active card never does, so
// collapsing makes room for them among the cards around.
export function exploding(cards: Card[], out: string[]): Card[] {
  const first = cards.find((c) => out.includes(c.key));
  if (!first) return cards;
  const group = out.flatMap((key) => cards.find((c) => c.key === key) ?? []).map((c) => ({ ...c, top: first.top, keep: true }));
  return cards.flatMap((c) => (c === first ? group : out.includes(c.key) ? [] : [c]));
}

// How much further from the point of interest one card's passage has to be than another's to matter less: about a
// preview's height. Within it they count as near, which leaves a cluster's cards to collapse by how far they land
// from their own passages, the choice that keeps the most of them.
export const NEARNESS = 120;

export interface Collapsing {
  // Where the owner is looking or heading to (pointOfInterest.ts), as far down the column as the cards' tops are.
  point: number;
  active?: string;
  limit?: number;
  gap?: number;
  // As stack takes it.
  start?: number;
}

// The cards that collapse into circles, each in the column where its card would have been. The cards are
// stacked first; while one lands more than `limit` from its passage, or the active one off its own, one of those
// stacked against it collapses, and the rest are stacked again with its circle: the one whose passage is furthest
// from the point, an unread one counting as half as far, or among those as near, the one furthest from its own
// passage. Those that turn out to fit come back then, the nearest to the point first. Cards with room around them
// stay.
export function collapsing(cards: Card[], { point, active, limit = CROWDED, gap = STACK_GAP, start = 0 }: Collapsing): Set<string> {
  const far = (c: Card) => Math.abs(c.top - point) * (c.unread ? 0.5 : 1);
  const laid = (out: ReadonlySet<string>) => {
    const left = withCircles(cards, out).sort((a, b) => a.top - b.top);
    const tops = stack(left, active, gap, start);
    const off = (c: Card) => Math.abs(tops.get(c.key)! - Math.max(start, c.top));
    const crowded = (c: Card) => !c.circle && off(c) > (c.key === active ? 1 : limit);
    return { left, tops, off, crowded };
  };
  const out = new Set<string>();
  for (;;) {
    const { left, tops, off, crowded } = laid(out);
    // Cards stacked against each other: each starts where the one above it leaves off.
    const runs: Card[][] = [];
    left.forEach((c, i) => {
      const above = left[i - 1];
      if (above && tops.get(c.key)! - (tops.get(above.key)! + above.height) <= gap + 1) runs.at(-1)!.push(c);
      else runs.push([c]);
    });
    const candidates = runs.filter((r) => r.some(crowded)).flatMap((r) => r.filter((c) => !c.keep && c.key !== active));
    if (candidates.length === 0) break;
    const furthest = Math.max(...candidates.map(far));
    out.add(candidates.filter((c) => far(c) > furthest - NEARNESS).reduce((most, c) => (off(c) > off(most) ? c : most)).key);
  }
  const crowds = (out: ReadonlySet<string>) => {
    const { left, crowded } = laid(out);
    return left.filter(crowded).length;
  };
  let most = crowds(out);
  for (const { key } of cards.filter((c) => out.has(c.key)).sort((a, b) => far(a) - far(b))) {
    const without = new Set(out);
    without.delete(key);
    const now = crowds(without);
    if (now > most) continue;
    most = now;
    out.delete(key);
  }
  return out;
}
