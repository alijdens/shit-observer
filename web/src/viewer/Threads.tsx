// The pieces the viewer shows threads with: a thread, the composer, the list of all threads and the
// sheets a phone opens them in. Comment text from either side is rendered markdown, built as elements and never
// as HTML.
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  type TextareaHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';

import { knownPlacement, PlacementState } from '../api/threads';
import { isMac } from '../shortcuts';
import { CommentEditor, type CommentEditorHandle } from '../commentEditor/CommentEditor';
import { docToMarkdown, markdownToDoc } from '../commentEditor/markdown';
import { commandRefusal } from '../refusals';
import type { UndeliveredComment } from '../cache/reviewCache';
import { TheAgent, theAgent } from '../agentName';
import { useAgentName } from './agentNameContext';
import { charactersLeft, useContentBounds } from './contentBounds';
import { toastParts, type AgentToast } from './agentNotices';
import { isMine, useReader, whoWrote, type Named, type Reader } from './reader';
import { SwipeToast } from './SwipeToast';
import { useAboveCovers } from './aboveCovers';
import { bringIntoView, KEYBOARD_MIN, partlyInView, scrolledByPage, shown } from './scroll';
import { CardBar, type CardBarActions } from './CardBar';
import { CommentMarkdown, type CommentLinks } from './CommentMarkdown';
import { commentItem } from './commentItem';
import { cardBarRoom, fitHeldBox, heldBox } from './heldCard';
import { flatText, sentenceAt, shownText } from './commentText';
import { caretInCard, selectInComment, selectionInCard, type CardSelection } from './commentSelection';
import { addQuote, emptyReply, hasText, removeQuote, serialise, started, written, type Change, type Part } from './replyParts';
import { MoreLabel } from './MoreLabel';
import { useMoreBelow } from './moreBelow';
import { NewReplies } from './NewReplies';
import { useInView, type InView } from './inView';
import { PassageIcon, StatusIcon } from './StatusIcon';
import { diffPassages, markChanges } from './diff';
import type { EditNotice, Settle } from './docEditor';
import { delivery, draftLine, penLine, resolvedBy } from './statusLines';
import { PassageQuote } from './PassageQuote';
import { byAgent, docAt, DRAFT, inDocOrder, newLabel, newReplies, onItsWay, strokeSeed, type ShownComment, type ShownThread } from './threadsModel';
import type { ListedFile } from './reviewFile';
import { notSent } from './reviewInputs';

// A name on one line, cut where it doesn't fit, with what it is marked as whole beside it. dir: a name in a
// right-to-left script leaves what is around it in order.
function Name({ name, tag }: Named) {
  return (
    <span className="comment-author">
      <span className="author-name" dir="auto">
        {name}
      </span>
      {tag && (
        <>
          {' '}
          <span className="author-tag">{tag}</span>
        </>
      )}
    </span>
  );
}

// The name that starts a comment, wherever one is shown.
export function CommentAuthor({ comment }: { comment: ShownComment }) {
  const agent = useAgentName();
  const reader = useReader();
  return <Name {...whoWrote(comment, reader, agent)} />;
}

function threadLabel(t: ShownThread): string {
  const what =
    t.kind === 'render_problem'
      ? 'Render problem'
      : t.kind === 'edit_conflict'
        ? 'Edit conflict'
        : t.kind === 'unknown'
          ? 'Unknown thread'
          : t.draft === 'comment'
            ? 'New comment'
            : 'Thread';
  return `${what} on “${t.quote.slice(0, 60)}”`;
}

// A thread's id, which comments link it by, read as "thread 9" rather than
// "number sign 9".
export function ThreadNumber({ id }: { id: bigint }) {
  const n = id.toString();
  return (
    <span className="thread-number" role="img" aria-label={`Thread ${n}`}>
      #{n}
    </span>
  );
}

// On a phone the passage is behind the sheet, often under it, so the sheet shows the start of its quote, and
// all of it once tapped.
function CutQuote({ quote, seed }: { quote: string; seed: string }) {
  const [whole, setWhole] = useState(false);
  return (
    <PassageQuote
      quote={quote}
      seed={seed}
      className={`cut-quote${whole ? ' whole' : ''}`}
      role="button"
      tabIndex={0}
      aria-expanded={whole}
      onClick={() => setWhole(!whole)}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        setWhole(!whole);
      }}
    />
  );
}

// The passage as the comment was made on it, then, and as it reads in the version shown, now, while it's
// there: Then strikes the words that are gone and Now tints the new ones, as "Show changes" does. With
// onShowInDoc it ends with a button for the change in the doc itself, with the text around it.
function ComparePanel({ thread, onShowInDoc }: { thread: ShownThread; onShowInDoc?: () => void }) {
  const { now } = thread;
  const diff = now ? diffPassages(thread.quote, now.text) : { older: [{ text: thread.quote, changed: false }], newer: [] };
  return (
    <div className="passage-compare">
      <p className="compare-label">Then · v{thread.version.toString()}</p>
      <p className="compare-text then">{diff.older.map((r, i) => (r.changed ? <del key={i}>{r.text}</del> : r.text))}</p>
      {now && (
        <>
          <p className="compare-label">Now · v{now.version.toString()}</p>
          <p className="compare-text now">{diff.newer.map((r, i) => (r.changed ? <ins key={i}>{r.text}</ins> : r.text))}</p>
        </>
      )}
      {onShowInDoc && (
        <button
          type="button"
          className="small show-in-doc"
          onClick={(e) => {
            e.stopPropagation();
            onShowInDoc();
          }}
        >
          <PassageIcon state="changed" />
          Show in doc
        </button>
      )}
    </div>
  );
}

// What happened to the thread's passage in the version shown: one line when it changed or is gone, with a
// toggle for what it said then and says now (only then when it's gone), or nothing when it's where the comment was made, moved or not.
// With cut, as in a phone's sheet, the passage is behind the sheet: an unchanged or moved one's quote shows,
// cut. preview: a preview's toggle opens the thread, with the panel open, by onOpen. onShowInDoc: the
// panel's "Show in doc", for a thread somewhere in the version shown: a detached one with no point has none.
function PassageNote({
  thread,
  cut,
  preview,
  onOpen,
  onShowInDoc,
}: {
  thread: ShownThread;
  cut: boolean;
  preview: boolean;
  onOpen?: () => void;
  onShowInDoc?: (thread: ShownThread) => void;
}) {
  const [open, setOpen] = useState(false);
  const agent = useAgentName();
  const reader = useReader();
  // A column's card stays one element from preview to open, so the panel starts closed each time it changes,
  // but as the thread opens from the preview's toggle.
  const [shownAs, setShownAs] = useState(preview);
  if (shownAs !== preview) {
    setShownAs(preview);
    setOpen(open && shownAs);
  }
  const w = thread.where;
  const quote = cut ? <CutQuote quote={thread.quote} seed={strokeSeed(thread)} /> : <blockquote className="quote">{thread.quote}</blockquote>;
  if (w.kind === 'placing' && thread.draft === 'comment') {
    return (
      <div className="passage-note">
        <p>The doc changed since you selected this; it is placed once sent. You selected:</p>
        {quote}
      </div>
    );
  }
  if (w.kind === 'placing') {
    return (
      <>
        <p className="passage-note placing">Placing…</p>
        {cut && quote}
      </>
    );
  }
  if (w.kind === 'placed' && !knownPlacement(w.state)) {
    return (
      <div className="passage-note">
        <p className="passage-flag">
          <PassageIcon state="changed" />
          <span className="passage-flag-text">Placed in a way only a newer app shows: reload the page</span>
        </p>
        {cut && quote}
      </div>
    );
  }
  const changed = w.kind === 'placed' && (w.state === PlacementState.EDITED || w.state === PlacementState.REWRITTEN);
  if (w.kind !== 'detached' && !changed) return cut ? quote : null;
  const since =
    thread.kind === 'render_problem'
      ? 'since it was reported'
      : thread.kind === 'unknown'
        ? 'since the thread was made'
        : byAgent(thread)
          ? `since ${theAgent(agent)}’s comment`
          : !thread.comments[0] || isMine(thread.comments[0], reader)
            ? 'since your comment'
            : 'since the first comment';
  const shows = open && !preview;
  return (
    <div className="passage-note">
      <p className="passage-flag">
        <PassageIcon state={changed ? 'changed' : 'detached'} />
        <span className="passage-flag-text">
          {changed ? 'Changed' : 'Text removed'} {since}
        </span>
        <button
          type="button"
          className="compare-toggle"
          aria-expanded={shows}
          onClick={(e) => {
            e.stopPropagation();
            if (!preview) return setOpen(!open);
            setOpen(true);
            onOpen?.();
          }}
        >
          {changed ? 'Compare' : 'View original quote'}
        </button>
      </p>
      {shows && <ComparePanel thread={thread} onShowInDoc={onShowInDoc && docAt(thread) !== undefined ? () => onShowInDoc(thread) : undefined} />}
    </div>
  );
}

// glow: what set its glow, when it glows; another plays it again from the start. cut: whether its text is cut
// to the start of it, as in a preview. scrolls: whether a long text stops at a height and scrolls inside it.
// number: the thread's, shown on its line, on the thread's first comment. onSendToAgent: sends one that waits for the
// owner.
function Comment({
  comment,
  glow,
  links,
  cut,
  scrolls,
  number,
  onSendToAgent,
}: {
  comment: ShownComment;
  glow: unknown;
  links?: CommentLinks;
  cut: boolean;
  scrolls: boolean;
  number?: bigint;
  onSendToAgent?: (comment: bigint) => void;
}) {
  const li = useRef<HTMLLIElement>(null);
  const author = useId();
  const text = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const more = useMoreBelow(text, cut || scrolls);
  const agent = useAgentName();
  const reader = useReader();
  const report = comment.author === 'device';
  useLayoutEffect(() => {
    const el = li.current;
    if (glow === undefined || !el) return;
    el.classList.remove('glow');
    void el.offsetWidth;
    el.classList.add('glow');
  }, [glow]);
  // Clear of the text's scrollbar, where the browser draws one.
  useLayoutEffect(() => {
    if (label.current && text.current) label.current.style.right = `${text.current.offsetWidth - text.current.clientWidth}px`;
  }, [more, scrolls]);
  return (
    <li ref={li} className={`comment ${comment.author}${glow !== undefined ? ' glow' : ''}`} data-key={comment.key}>
      <p id={author} className="comment-meta">
        <CommentAuthor comment={comment} />
        {report && <span className="device-tag">Device report</span>}
        {comment.isNew && <span className="new-badge">New</span>}
        {number !== undefined && <ThreadNumber id={number} />}
      </p>
      <div className={`comment-body${report ? ' report' : ''}`}>
        {/* A report is what the browser and the renderer said, plain text, which isn't markdown. */}
        {report ? (
          <div ref={text} className="report-text" data-more={more || undefined}>
            {comment.text}
          </div>
        ) : (
          <div ref={text} className="comment-text" data-comment={comment.key} data-more={more || undefined}>
            <CommentMarkdown text={comment.text} links={links} />
          </div>
        )}
        {more && <MoreLabel ref={label} />}
      </div>
      {/* A picked-up comment has no line of its own: the card's pen line says it. */}
      {comment.delivery && comment.delivery !== 'pickedUp' && (
        <p className={`delivery ${comment.delivery === 'held' ? '' : 'status-line '}${comment.delivery}`}>
          {comment.delivery !== 'held' && <StatusIcon state={comment.delivery} />}
          {delivery(comment.delivery, agent, reader)}
          {comment.delivery === 'held' && comment.id !== undefined && onSendToAgent && (
            <button
              type="button"
              className="small"
              aria-describedby={author}
              onClick={(e) => {
                // Not opening a preview's thread too.
                e.stopPropagation();
                // The button goes: its comment keeps the reader's place, and says it is on its way.
                li.current!.tabIndex = -1;
                li.current!.focus({ preventScroll: true });
                onSendToAgent(comment.id!);
              }}
            >
              Send to {theAgent(agent)}
            </button>
          )}
        </p>
      )}
    </li>
  );
}

function DraftLine({ children }: { children: ReactNode }) {
  return (
    <p className="draft-line status-line">
      <StatusIcon state="draft" />
      {children}
    </p>
  );
}

type Glows = ReadonlyMap<string, unknown>;

function moreReplies(hidden: ShownComment[]): string {
  const n = hidden.length;
  const fresh = hidden.filter((c) => c.isNew).length;
  return `${n} more ${n === 1 ? 'reply' : 'replies'}${fresh > 0 ? `, ${fresh} new` : ''}`;
}

function otherReplies(n: number): string {
  return `${n} other ${n === 1 ? 'reply' : 'replies'}`;
}

interface CommentsProps {
  thread: ShownThread;
  preview: boolean;
  // The comments folded behind a divider, which onUnfold shows.
  folded?: ReadonlySet<string>;
  onUnfold?: () => void;
  // Clicking the line for the comments a preview hides, which opens the thread with all of them shown.
  onMore?: () => void;
  scrolls: boolean;
  glows?: Glows;
  links?: CommentLinks;
  // Whether the thread's number shows, as it doesn't where the sheet's header shows it.
  numbered: boolean;
  onSendToAgent?: (comment: bigint) => void;
}

// In a preview, only the first and the last comment show, with a line for those between; an open card may
// fold some, with a divider for them that shows them. Every comment keeps its key, so each stays the same element whether
// it shows or not. A glowing comment the preview hides makes the last one glow.
function Comments({ thread, preview, folded, onUnfold, onMore, scrolls, glows, links, numbered, onSendToAgent }: CommentsProps) {
  const all = thread.comments;
  const hides = (c: ShownComment, i: number) => (preview ? i > 0 && i < all.length - 1 : !!folded?.has(c.key));
  const hidden = all.filter(hides);
  const hiddenGlow = preview ? hidden.map((c) => glows?.get(c.key)).findLast((g) => g !== undefined) : undefined;
  const items = all.map((c, i) => (
    <Comment
      key={c.key}
      comment={c}
      glow={glows?.get(c.key) ?? (i === all.length - 1 ? hiddenGlow : undefined)}
      links={links}
      cut={preview}
      scrolls={scrolls}
      number={numbered && i === 0 ? thread.id : undefined}
      onSendToAgent={onSendToAgent}
    />
  ));
  const line = preview ? (
    <li
      key="more"
      className="more-replies"
      onClick={(e) => {
        e.stopPropagation();
        onMore?.();
      }}
    >
      {moreReplies(hidden)}
    </li>
  ) : (
    <li key="other" className="other-replies">
      <button type="button" onClick={onUnfold}>
        {otherReplies(hidden.length)}
      </button>
    </li>
  );
  // By key: a folded comment may sit after one added while the card is open, as a sending reply does.
  return <ol className="comments">{hidden.length > 0 ? [items[0], line, ...items.filter((_, i) => i > 0 && !hides(all[i], i))] : items}</ol>;
}

function SendHint() {
  return <span className="send-hint">{isMac() ? '⌘↵' : 'Ctrl+↵'} to send</span>;
}

// A box's text counts down once fewer characters than this are left under the review's bound.
const COUNTDOWN_FROM = 500;

// Of a box's characters left (contentBounds.ts): whether it counts them down, and whether it's past the
// bound, which takes sending away, shortcut and hint included.
const counts = (left: number | undefined): left is number => left !== undefined && left < COUNTDOWN_FROM;
const tooLong = (left: number | undefined) => left !== undefined && left < 0;

// What a box says on the left of its actions: the send hint, and how many characters are left once few
// are, or how many there are past the bound. id names the count, for its box.
function SendNotes({ left, id }: { left: number | undefined; id: string }) {
  const count = Math.abs(left ?? 0);
  const characters = `${count.toLocaleString('en-US')} ${count === 1 ? 'character' : 'characters'}`;
  return (
    <span className="send-notes">
      {counts(left) && (
        <span id={id} className={`characters-left${left < 0 ? ' over' : ''}`}>
          {left < 0 ? `${characters} too many` : `${characters} left`}
        </span>
      )}
      {!tooLong(left) && <SendHint />}
    </span>
  );
}

function sendShortcut(): string {
  return isMac() ? 'Meta+Enter' : 'Control+Enter';
}

// The replies being written, kept as drafts: a card's reply box starts with its thread's, and hands it
// every change. Another ReplyDrafts, as once they're loaded, puts its draft in a box still empty.
export interface ReplyDrafts {
  get: (thread: ShownThread) => Part[] | undefined;
  set: (thread: ShownThread, parts: Part[]) => void;
}

// What an edit conflict's card shows of it: the owner's text, the passage as it is now, in version, with
// the text it is marked against (the passage as the owner started it), and the field's text while the owner
// merges it by hand, and whether the owner's settling edit conflicted again.
export interface ConflictShown {
  mine: string;
  started: string;
  now: { version: bigint; text: string };
  merging?: string;
  again?: boolean;
}

// Settling an edit conflict by hand from its card.
export interface ConflictActions {
  shown: (t: ShownThread) => ConflictShown | undefined;
  // Whether Keep mine and Merge by hand can save on t's passage now: it is in the version shown, and no other
  // edit is open in the doc or being saved.
  canSettle: (t: ShownThread) => boolean;
  settle: (t: ShownThread, how: Settle) => void;
  // Merge by hand's field.
  onType: (text: string) => void;
  onSave: (text: string) => void;
  onBack: () => void;
}

export interface ThreadActions {
  // Without it, an edit conflict's card offers no way to settle it but by resolving it.
  conflicts?: ConflictActions;
  // Rejects when the reply wasn't kept to be sent.
  onReply: (thread: ShownThread, text: string) => Promise<void>;
  // Without them, a reply being written lasts as long as its card.
  drafts?: ReplyDrafts;
  // Without them, a thread offers neither.
  onResolve?: (thread: ShownThread) => void;
  onReopen?: (thread: ShownThread) => void;
  // Sends a guest's comment that waits for the owner to the agent; without it, none offers it.
  onSendToAgent?: (comment: bigint) => void;
  // Without them, no link in a comment is followed.
  links?: CommentLinks;
  // Shows, in the doc, what changed since the thread was made, at its passage or where that was.
  onShowInDoc?: (thread: ShownThread) => void;
}

interface ThreadCardProps extends ThreadActions {
  thread: ShownThread;
  active: boolean;
  readOnly: boolean;
  // The cards and comments glowing, by key (agentNotices.ts): this card's, or some of its comments.
  glows?: Glows;
  // Shows a preview of the thread rather than all of it; the column passes it for the cards that aren't
  // active.
  collapsed?: boolean;
  // The mouse is on the card in the column, or on its thread's passage.
  stepped?: boolean;
  // Puts the caret in the reply box once the card is active and drawn it, each time it's a new object.
  // card: the card itself takes the focus when it has no reply box. show: the card, or the sheet, scrolls to the
  // box, which otherwise takes the focus as it is.
  focusReply?: { card?: boolean; show?: boolean };
  // Called once the card has acted on focusReply, so that drawing the card again doesn't act on it again.
  onReplyFocusTaken?: () => void;
  // The card is out of an exploded circle, where the column moves the focus to it and Tab stops on it, though
  // it isn't active.
  focusable?: boolean;
  // whole: the click was on a preview's line for the replies it hides, which asks for all of them. keyboard:
  // Enter or Space on the preview, which holds the focus, opened it.
  onActivate?: (whole?: boolean, keyboard?: boolean) => void;
  // A message was clicked, by its key: at once in the active card, and in a preview after onActivate.
  onMessage?: (key: string) => void;
  // The reply box was clicked, typed in or quoted into, or its reply sent; not when it only takes the focus.
  onReplyBox?: () => void;
  // In the desktop column, where open, it folds the comments in folded behind a button that calls onUnfold,
  // and a long comment scrolls inside itself, so its reply box stays near its passage.
  inColumn?: boolean;
  folded?: ReadonlySet<string>;
  onUnfold?: () => void;
  // The box the card scrolls in, a phone's sheet; the open card's own in the column (heldCard.ts) without one.
  scroller?: RefObject<HTMLElement | null>;
  // Plays the glow of these comments again.
  glowAgain?: (keys: string[]) => void;
  // Whether a comment that comes in the active card is scrolled into view, as the owner has its end in view.
  follows?: boolean;
  // What is in view of the active card, whenever that may have changed.
  onInView?: (now: InView | undefined) => void;
  // How many replies came in the active card further down than it was read, and going to them.
  newBelow?: number;
  onNewBelow?: () => void;
  // Shows the start of the thread's quote above its comments, as a phone's sheet does, and leaves the thread's
  // number to the sheet's header.
  cutQuote?: boolean;
  // Whether a reply is being written in it, whenever that changes.
  onWriting?: (writing: boolean) => void;
  // The open card in the desktop column: its Close, first among its last row's buttons.
  onClose?: () => void;
  // The open card in the desktop column: what its bar's buttons do.
  bar?: CardBarActions;
  // The card a Close or Escape closed, which the column focuses as a preview.
  takesFocus?: boolean;
  // In a phone's sheet: where its actions go, in the bottom bar, or null while the bar doesn't take them, as
  // for a minimized sheet's. Without it they are in the card.
  actionsIn?: HTMLElement | null;
}

// A comment added to the active card, and the reply box below, are scrolled into view once drawn: the owner's own,
// sent from it, wherever the card was, and any other only while it follows, so the lines read further up stay.
// Those that glow play it again once they are, so it's seen.
//
// sentRef: the replies sent from the card and not drawn yet, by their text, as one the instance confirms at once is
// never drawn sending.
function useNewCommentsInView(card: RefObject<HTMLElement | null>, sentRef: RefObject<string[]>, { thread, active, glows, scroller, glowAgain, follows }: ThreadCardProps) {
  const drawn = useRef(thread.comments);
  const reader = useReader();
  useLayoutEffect(() => {
    const before = drawn.current;
    drawn.current = thread.comments;
    if (!active || thread.comments.length <= before.length || !card.current) return;
    fitHeldBox(card.current);
    const isNew = (c: ShownComment) => !before.some((b) => b.key === c.key);
    const own = thread.comments.find((c) => isMine(c, reader) && isNew(c) && sentRef.current.includes(c.text));
    if (own) sentRef.current = sentRef.current.filter((text) => text !== own.text);
    if (!own && !follows) return;
    const box = scroller?.current ?? heldBox(card.current);
    if (!box || (own ? card.current.getBoundingClientRect().height === 0 : !partlyInView(card.current, box))) return;
    const added = thread.comments.findIndex(isNew);
    const first = commentItem(card.current, thread.comments[added]?.key);
    if (!first) return;
    const glowing = thread.comments.slice(added).flatMap((c) => (glows?.has(c.key) ? [c.key] : []));
    const then = glowing.length && glowAgain ? () => glowAgain(glowing) : undefined;
    bringIntoView(first.getBoundingClientRect().top - cardBarRoom(card.current), card.current.getBoundingClientRect().bottom, box, then);
  }, [card, sentRef, thread.comments, active, glows, scroller, glowAgain, follows, reader]);
}

// The selection in card's comments, while enabled, and a way to clear it.
function useCommentSelection(card: RefObject<HTMLElement | null>, enabled: boolean): [CardSelection | undefined, () => void] {
  const [selected, setSelected] = useState<CardSelection>();
  useEffect(() => {
    if (!enabled) return;
    const read = () => {
      const s = document.getSelection();
      setSelected(s && card.current ? selectionInCard(s, card.current) : undefined);
    };
    document.addEventListener('selectionchange', read);
    // A collapsed card that opens moves the comments in it, and the selection with them, as a comment
    // scrolling inside itself does.
    const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(read);
    const node = card.current;
    if (node) resized?.observe(node);
    node?.addEventListener('scroll', read, { capture: true, passive: true });
    return () => {
      document.removeEventListener('selectionchange', read);
      node?.removeEventListener('scroll', read, { capture: true });
      resized?.disconnect();
      setSelected(undefined);
    };
  }, [card, enabled]);
  // Captured, so the page's other uses of Escape, such as closing the versions, see it was taken. Not
  // while the card is hidden, as under the versions on a desktop, where the selection doesn't show.
  const any = enabled && selected !== undefined;
  useEffect(() => {
    if (!any) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || card.current?.closest('[hidden]')) return;
      e.preventDefault();
      document.getSelection()?.removeAllRanges();
      setSelected(undefined);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [any, card]);
  const clear = () => {
    document.getSelection()?.removeAllRanges();
    setSelected(undefined);
  };
  return [enabled ? selected : undefined, clear];
}

// On a touch screen, a tap on a comment's text selects the sentence under it, which shows the Quote button.
// A long press and a drag fire no click, so they stay the
// platform's; a tap that ends a selection is told apart at pointer down, before the platform clears it.
function useTapToSelectSentence(card: RefObject<HTMLElement | null>, comments: ShownComment[], enabled: boolean) {
  const endsSelection = useRef(false);
  const onPointerDown = () => {
    endsSelection.current = !(document.getSelection()?.isCollapsed ?? true);
  };
  const onTap = (e: MouseEvent) => {
    if (!enabled || endsSelection.current || !card.current || !window.matchMedia?.('(pointer: coarse)').matches) return;
    if (!(e.target instanceof Element) || !e.target.closest('[data-comment]')) return;
    const at = caretInCard(card.current, e.clientX, e.clientY);
    const text = at && comments.find((c) => c.key === at.comment.getAttribute('data-comment'))?.text;
    const sentence = at && text !== undefined ? sentenceAt(text, at.offset) : undefined;
    if (at && sentence) selectInComment(at.comment, sentence.start, sentence.end);
  };
  return { onPointerDown, onTap };
}

const QUOTE_GAP = 4;

// Always below the selection: on a phone the platform's selection menu sits above it. Pressing it keeps the
// selection and the focus where they are.
function QuoteButton({ at, onQuote }: { at: CardSelection; onQuote: () => void }) {
  return (
    <button
      type="button"
      className="comment quote-button"
      style={{ top: at.top + QUOTE_GAP, left: at.left }}
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => e.preventDefault()}
      onClick={onQuote}
    >
      Quote
    </button>
  );
}

// A text field as tall as its text, up to 15 lines and scrolling past that: the copy after it, hidden, sizes
// the cell they share. Its `rows` are the least it shows. It scrolls only once full: until then, the moment
// its text has a new line the copy doesn't yet would show a scrollbar.
function GrowingField({ fieldRef, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & { value: string; fieldRef?: (f: HTMLTextAreaElement | null) => void }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [full, setFull] = useState(false);
  const measure = useEffectEvent(() => {
    const f = field.current;
    if (f) setFull(f.scrollHeight > f.clientHeight);
  });
  useLayoutEffect(() => measure(), [props.value]);
  // A narrower box wraps the same text over more lines.
  useEffect(() => {
    if (!field.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(field.current);
    return () => observer.disconnect();
  }, []);
  return (
    <div className={full ? 'reply-part full' : 'reply-part'} data-value={props.value}>
      <textarea
        ref={(f) => {
          field.current = f;
          fieldRef?.(f);
        }}
        {...props}
      />
    </div>
  );
}

// What an edit conflict's card shows of it: the page's, while it's being settled by hand, or else its own
// texts, the passage now being its text in the version shown, or when it conflicted while it isn't there.
function conflictShown(t: ShownThread, conflicts?: ConflictActions): ConflictShown | undefined {
  const page = conflicts?.shown(t);
  if (page || !t.conflict) return page;
  return { mine: t.conflict.mine, started: t.conflict.base, now: t.now ?? { version: t.version, text: t.conflict.theirs } };
}

// The passage as it is now, marked with the changes since the owner started as Show changes marks them.
function ConflictNow({ shown }: { shown: ConflictShown }) {
  const runs = useMemo(() => markChanges(shown.started, shown.now.text), [shown.started, shown.now.text]);
  const version = shown.now.version.toString();
  return (
    <div className="conflict-text now">
      <p className="conflict-label">Now · v{version}</p>
      <p className="conflict-body" aria-label={`The passage now, v${version}, with the changes since you started`}>
        {runs.map((r, i) => (r.mark === 'removed' ? <del key={i}>{r.text}</del> : r.mark === 'added' ? <ins key={i}>{r.text}</ins> : r.text))}
      </p>
    </div>
  );
}

const CONFLICTED_AGAIN = 'The passage changed again, so your edit wasn’t saved.';

// An edit conflict's texts in its open card, the owner's and the passage now, and the three ways to settle it
// by hand, or Merge by hand's field with the passage now above it.
// actions: unset where the page takes no edits, which leaves resolving it. close: the card's Close, before
// the buttons settling it, where they are its last row.
function ConflictPanel({ thread, shown, actions, close }: { thread: ShownThread; shown: ConflictShown; actions?: ConflictActions; close?: ReactNode }) {
  // Not opening or closing the card the panel is in.
  const act = (f: () => void) => (e: MouseEvent) => {
    e.stopPropagation();
    f();
  };
  const merging = shown.merging;
  const again = shown.again && (
    <p className="conflict-note" role="alert">
      {CONFLICTED_AGAIN}
    </p>
  );
  // No Close: a merge by hand ends with its Back or Save, not put away by accident.
  if (actions && merging !== undefined) {
    return (
      <div className="conflict merging" onClick={(e) => e.stopPropagation()}>
        {again}
        <ConflictNow shown={shown} />
        <GrowingField
          className="conflict-merge"
          aria-label="Your merge, Markdown source"
          aria-keyshortcuts={sendShortcut()}
          value={merging}
          rows={3}
          autoFocus
          spellCheck={false}
          onChange={(e) => actions.onType(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing) return;
            e.preventDefault();
            actions.onSave(merging);
          }}
        />
        <div className="actions">
          <button type="button" className="small" onClick={act(actions.onBack)}>
            Back
          </button>
          <button type="button" className="primary" onClick={act(() => actions.onSave(merging))}>
            Save and resolve
          </button>
        </div>
      </div>
    );
  }
  const can = !!actions?.canSettle(thread);
  return (
    <div className="conflict">
      {again}
      <div className="conflict-text mine">
        <p className="conflict-label">Yours</p>
        <p className="conflict-body">{shown.mine}</p>
      </div>
      <ConflictNow shown={shown} />
      {actions && (
        <>
          <div className="conflict-actions">
            {close}
            <button type="button" className="primary" disabled={!can} onClick={act(() => actions.settle(thread, 'keepMine'))}>
              Keep mine
            </button>
            <button type="button" className="small" onClick={act(() => actions.settle(thread, 'takeTheirs'))}>
              Take theirs
            </button>
            <button type="button" className="small" disabled={!can} onClick={act(() => actions.settle(thread, 'mergeByHand'))}>
              Merge by hand
            </button>
          </div>
          {!can && (
            <p className="conflict-note">
              {thread.where.kind === 'placed'
                ? 'Save or cancel the edit open in the doc to keep yours or merge here.'
                : 'Its passage isn’t in the doc any more: Take theirs settles it.'}
            </p>
          )}
        </>
      )}
    </div>
  );
}

export function ThreadCard(props: ThreadCardProps) {
  const {
    thread,
    active,
    readOnly,
    glows,
    collapsed,
    stepped,
    focusReply,
    onReplyFocusTaken,
    focusable,
    onActivate,
    onMessage,
    onReplyBox,
    inColumn,
    folded,
    onUnfold,
    onReply,
    onResolve,
    onReopen,
    onSendToAgent,
    links,
    cutQuote,
    drafts,
    onWriting,
    onShowInDoc,
    conflicts,
    onClose,
    bar,
    takesFocus,
    actionsIn,
    scroller,
  } = props;
  const inSheet = actionsIn !== undefined;
  const replyId = useId();
  // The parts, and how many times parts were put in the box other than by typing, which its editors then take.
  const [box, setBox] = useState(() => ({ parts: written(drafts?.get(thread) ?? emptyReply()), put: 0 }));
  const parts = box.parts;
  const setParts = (p: Part[]) => setBox((now) => ({ parts: p, put: now.put + 1 }));
  const [draftsFrom, setDraftsFrom] = useState(drafts);
  if (drafts !== draftsFrom) {
    setDraftsFrom(drafts);
    const draft = drafts?.get(thread);
    if (draft && !started(parts)) setParts(written(draft));
  }
  const writing = started(parts);
  const tellWriting = useEffectEvent((w: boolean) => onWriting?.(w));
  useEffect(() => tellWriting(writing), [writing]);
  const [notKept, setNotKept] = useState<string>();
  // What a thread of a kind this app doesn't know takes is unknown too, so it offers nothing to do.
  const canAct = !readOnly && thread.id !== undefined && thread.kind !== 'unknown';
  const kept = useRef(parts);
  const keepDraft = useEffectEvent((p: Part[]) => drafts?.set(thread, p));
  useEffect(() => {
    if (kept.current === parts) return;
    kept.current = parts;
    keepDraft(parts);
  }, [parts]);
  const preview = !!collapsed;
  const scrolls = !!inColumn && active;
  const card = useRef<HTMLElement>(null);
  const undrawn = useRef<string[]>([]);
  useNewCommentsInView(card, undrawn, props);
  // After what scrolls to a comment added.
  useInView(card, { comments: thread.comments, active, scroller, onInView: props.onInView });
  const [selection, clearSelected] = useCommentSelection(card, canAct && !thread.resolved);
  const tap = useTapToSelectSentence(card, thread.comments, canAct && !thread.resolved);
  const comment = selection && thread.comments.find((c) => c.key === selection.comment);
  // One over blank lines alone would quote nothing.
  const selected = comment && shownText(comment.text, selection.start, selection.end).trim() ? selection : undefined;
  const editors = useRef<(CommentEditorHandle | null)[]>([]);
  // The text part the box last had the caret in, as selecting in a comment takes the focus off it. Its editor
  // keeps where the caret was, as it ignores a selection outside it.
  const caretPart = useRef<number>(undefined);
  // Into the editors there already, which keep the focus, as a sent reply's box does; new ones start with it.
  const taken = useRef(box.put);
  useLayoutEffect(() => {
    if (taken.current === box.put) return;
    taken.current = box.put;
    box.parts.forEach((p, i) => {
      if (p.kind === 'text') editors.current[i]?.replace(p.text);
    });
  });
  // Where to put the caret once its editor is there: the box opens only once the card is active.
  const focusNext = useRef<Change['focus']>(undefined);
  useLayoutEffect(() => {
    const next = focusNext.current;
    const editor = next && editors.current[next.part];
    if (!next || !editor) return;
    editor.focus(next.at);
    caretPart.current = next.part;
    focusNext.current = undefined;
  });
  useEffect(() => {
    if (!active) caretPart.current = undefined;
  }, [active]);
  // Without scrolling, as a card taller than the window opens at its start, but when asked to show it.
  const replyFocusTaken = useEffectEvent(() => onReplyFocusTaken?.());
  useLayoutEffect(() => {
    if (!focusReply || !active) return;
    const first = editors.current[0];
    if (first) {
      first.focus();
      const box = scroller?.current ?? (card.current && heldBox(card.current));
      const reply = focusReply.show && card.current?.querySelector('.reply')?.getBoundingClientRect();
      if (reply && box) bringIntoView(reply.top, reply.bottom, box);
    } else if (focusReply.card) card.current?.focus({ preventScroll: true });
    replyFocusTaken();
  }, [focusReply, active, scroller]);
  const change = ({ parts, focus }: Change) => {
    setParts(parts);
    focusNext.current = focus;
  };
  const label = threadLabel(thread);
  const agent = useAgentName();
  const reader = useReader();
  const newCount = newReplies(thread);
  const draft = draftLine(thread);
  const glowing = glows?.has(thread.key) ? ' glow' : '';
  const kind = thread.kind === 'render_problem' ? ' render-problem' : thread.kind === 'edit_conflict' ? ' edit-conflict' : '';
  const conflict = thread.kind === 'edit_conflict' ? conflictShown(thread, conflicts) : undefined;
  const merging = !!conflict && !thread.resolved && !thread.comments.some((c) => c.author === 'agent');
  // A conflict the agent is merging says so in its own line.
  const pen = merging ? undefined : penLine(thread, agent);
  // Settled from the conflict's own buttons, which a Resolve beside them would only repeat.
  const settles = !!conflict && !!conflicts;
  const byHand = settles && conflict.merging !== undefined;
  // While the agent merges, or the owner does by hand, the conflict's buttons are what the card offers.
  const takesReply = canAct && !thread.resolved && !(settles && (merging || byHand));
  const replies = active && takesReply;
  // A reply being written as the card closes stays in its box, out of sight, so opening it again finds the
  // caret and the undo there too.
  const [opened, setOpened] = useState(active);
  if (active && !opened) setOpened(true);
  const keepsReply = !active && opened && writing && takesReply;
  // The bar holds the thread's number, which then shows nowhere else on the card.
  const barred = !!bar && (thread.id !== undefined || !!bar.onGoToPassage || replies);
  const close = active && onClose && (
    <button
      type="button"
      className="small"
      onClick={(e) => {
        // Not acting on the card it closes too.
        e.stopPropagation();
        onClose();
      }}
    >
      Close
    </button>
  );
  // In the last row of buttons: the reply's, the resolved line's, or the conflict's, which a merge by hand
  // replaces; or a row of its own.
  const closeAlone = close && !replies && !thread.resolved && !(conflict && canAct && conflicts);
  const bounds = useContentBounds();
  // What is sent, quotes included.
  const left = charactersLeft(serialise(parts), bounds?.comment);
  const sendable = hasText(parts) && !tooLong(left);
  const countId = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!sendable) return;
    onReplyBox?.();
    const sent = parts;
    const text = serialise(sent);
    undrawn.current = [...undrawn.current, text];
    onReply(thread, text).catch((err: unknown) => {
      undrawn.current = undrawn.current.filter((t) => t !== text);
      setBox((now) => (started(now.parts) ? now : { parts: sent, put: now.put + 1 }));
      setNotKept(notSent(err));
    });
    setParts(emptyReply());
    caretPart.current = undefined;
    setNotKept(undefined);
  };
  const quote = () => {
    onReplyBox?.();
    const at = caretPart.current;
    const editor = at === undefined ? undefined : editors.current[at];
    if (comment && selected) change(addQuote(parts, selected, comment.text, editor ? { part: at!, ...editor.caret() } : undefined));
    clearSelected();
  };
  const reopen = canAct && onReopen && (
    <button
      type="button"
      className="small"
      onMouseDown={inSheet ? keepFocus : undefined}
      onClick={(e) => {
        // Not opening a preview's thread too.
        e.stopPropagation();
        onReopen(thread);
      }}
    >
      Reopen
    </button>
  );
  const resolve = !settles && onResolve && (
    <button type="button" className="small" onMouseDown={inSheet ? keepFocus : undefined} onClick={() => onResolve(thread)}>
      Resolve
    </button>
  );
  const messageClicked = (e: MouseEvent) => {
    const key = e.target instanceof Element && e.target.closest<HTMLElement>('.comments > li.comment')?.dataset.key;
    if (key) onMessage?.(key);
  };
  return (
    <article
      ref={card}
      className={`thread${kind}${active ? ' active' : ''}${thread.resolved ? ' resolved' : ''}${preview ? ' preview' : ''}${stepped ? ' stepped' : ''}${scrolls ? ' scrolls-long' : ''}${glowing}`}
      aria-label={label}
      data-thread={thread.key}
      // For focusReply's card, and kept while it's open, since an element that can't take the focus loses it.
      tabIndex={focusable ? 0 : active || takesFocus ? -1 : undefined}
      onKeyDown={(e) => {
        // A key on a button inside the card is the button's.
        if (!preview || e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        onActivate?.(false, true);
      }}
      onPointerDown={tap.onPointerDown}
      // Captured, as a link in a message keeps its click, and may go on to another message.
      onClickCapture={(e) => active && messageClicked(e)}
      onClick={(e) => {
        onActivate?.();
        if (!active) messageClicked(e);
        tap.onTap(e);
      }}
    >
      {!cutQuote && newCount > 0 && (
        <span className="new-count" role="img" aria-label={newLabel(thread)}>
          {newCount}
        </span>
      )}
      {bar && barred && (
        <CardBar
          card={card}
          number={thread.id !== undefined && <ThreadNumber id={thread.id} />}
          onGoToPassage={bar.onGoToPassage}
          lost={bar.lost}
          onReply={replies ? bar.onReply : undefined}
          onFirstMessage={bar.onFirstMessage}
        />
      )}
      {thread.kind === 'render_problem' && <p className="thread-kind">Render problem · a device couldn’t draw this block</p>}
      {thread.kind === 'unknown' && (
        <p className="thread-kind unknown">A kind of thread only a newer app shows in full: reload the page to get it</p>
      )}
      {conflict && (
        <p className="thread-kind conflict-kind">
          <span className="conflict-pill">Edit conflict</span>
          {!cutQuote && !barred && thread.id !== undefined && <ThreadNumber id={thread.id} />}
        </p>
      )}
      {merging && (
        <p className="conflict-status status-line">
          <StatusIcon state="agentOnIt" />
          Your edit conflicted with {theAgent(agent)}’s; {theAgent(agent)} is merging it
        </p>
      )}
      {/* The conflict's own texts show what changed in its passage. */}
      {!conflict && <PassageNote thread={thread} cut={!!cutQuote} preview={preview} onOpen={() => onActivate?.()} onShowInDoc={onShowInDoc} />}
      <Comments
        thread={thread}
        preview={preview}
        folded={active && inColumn ? folded : undefined}
        onUnfold={onUnfold}
        onMore={() => onActivate?.(true)}
        scrolls={scrolls}
        glows={glows}
        links={links}
        numbered={!cutQuote && !conflict && !barred}
        onSendToAgent={canAct ? onSendToAgent : undefined}
      />
      {active && props.onNewBelow && <NewReplies count={props.newBelow ?? 0} card={card} onGo={props.onNewBelow} />}
      {conflict && !preview && !thread.resolved && <ConflictPanel thread={thread} shown={conflict} actions={canAct ? conflicts : undefined} close={replies ? undefined : close} />}
      {selected && <QuoteButton at={selected} onQuote={quote} />}
      {/* A reply's where its reply box doesn't show it. */}
      {draft && (thread.draft === 'comment' || !active) && <DraftLine>{draft}</DraftLine>}
      {pen && (
        <p className="agent-working status-line">
          <StatusIcon state="agentOnIt" />
          {pen}
        </p>
      )}
      {thread.resolved && (
        <p className="resolved-by">
          {resolvedBy(thread, thread.resolved.by, agent, reader)}
          {!inSheet && (close || reopen) && (
            <span className="resolved-actions">
              {close}
              {reopen}
            </span>
          )}
        </p>
      )}
      {thread.resolved && actionsIn && createPortal(reopen, actionsIn)}
      {closeAlone && <div className="actions">{close}</div>}
      {(replies || keepsReply) && (
        <form className="reply" id={replyId} hidden={!replies} onSubmit={submit}>
          <div className="reply-box rich-box" onClick={onReplyBox}>
            {parts.map((p, i) =>
              p.kind === 'quote' ? (
                <div key={i} className="reply-quote">
                  <blockquote className="quote whole" onClick={() => editors.current[i + 1]?.focus(0)}>
                    {p.text}
                  </blockquote>
                  <button type="button" className="remove-quote" aria-label="Remove quote" onClick={() => change(removeQuote(parts, i))}>
                    ×
                  </button>
                </div>
              ) : (
                <div key={i} className={parts.length === 1 ? 'reply-text alone' : 'reply-text'} 
                  onFocus={() => {
                    caretPart.current = i;
                  }}
                >
                  <CommentEditor
                    ref={(e) => {
                      editors.current[i] = e;
                    }}
                    initial={p.text}
                    onChange={(text) => {
                      onReplyBox?.();
                      setBox((now) => ({ ...now, parts: now.parts.map((q, j) => (j === i ? { kind: 'text', text } : q)) }));
                    }}
                    label={i === 0 ? 'Reply' : `Reply under quote ${i / 2}`}
                    placeholder={i === 0 ? 'Reply…' : 'Answer this part…'}
                    shortcut={sendShortcut()}
                    describedBy={counts(left) ? countId : undefined}
                  />
                </div>
              ),
            )}
          </div>
          {notKept && (
            <p className="not-kept" role="alert">
              {notKept}
            </p>
          )}
          {inSheet ? (
            <SendNotes left={left} id={countId} />
          ) : (
            <div className="actions">
              <SendNotes left={left} id={countId} />
              {close}
              {resolve}
              <button type="submit" className="comment" disabled={!sendable}>
                Reply
              </button>
            </div>
          )}
        </form>
      )}
      {replies &&
        actionsIn &&
        createPortal(
          <>
            {resolve}
            <button type="submit" form={replyId} className="comment small" disabled={!sendable} onMouseDown={keepFocus}>
              Reply
            </button>
          </>,
          actionsIn,
        )}
    </article>
  );
}

interface ComposerProps {
  quote: string;
  // The text it starts with: a draft's, or a comment's this browser couldn't keep.
  text?: string;
  // The text is a comment's that wasn't sent, put back, and why.
  notKept?: string;
  // Whether its box takes the focus as it opens, as it does unless told otherwise.
  focus?: boolean;
  onPost: (text: string) => void;
  // Escape: closes it, leaving its text a draft.
  onClose: () => void;
  // Drops the comment, draft and all.
  onDiscard: () => void;
  // Its text whenever it changes.
  onText?: (text: string) => void;
  // In a phone's sheet: where Discard and Comment go, as a card's actions do (ThreadCardProps).
  actionsIn?: HTMLElement | null;
}

// A tap on an action in the bottom bar leaves the focus in the sheet's field, which keeps the keyboard open
// under the bar.
const keepFocus = (e: MouseEvent) => e.preventDefault();

export function Composer({ quote, text: initial, notKept, focus = true, onPost, onClose, onDiscard, onText, actionsIn }: ComposerProps) {
  const inSheet = actionsIn !== undefined;
  const formId = useId();
  // As the box writes it, which may not be how a kept draft was written.
  const [text, setText] = useState(() => docToMarkdown(markdownToDoc(initial ?? '')));
  const told = useRef(text);
  const tell = useEffectEvent((t: string) => onText?.(t));
  useEffect(() => {
    if (told.current === text) return;
    told.current = text;
    tell(text);
  }, [text]);
  const left = charactersLeft(text, useContentBounds()?.comment);
  const sendable = !!text.trim() && !tooLong(left);
  const countId = useId();
  return (
    <form
      id={formId}
      className="composer"
      aria-label="New comment"
      onSubmit={(e) => {
        e.preventDefault();
        if (sendable) onPost(text);
      }}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      {inSheet ? <PassageQuote quote={quote} seed={DRAFT} /> : <blockquote className="quote">{quote}</blockquote>}
      <div className="reply-box rich-box">
        <CommentEditor
          initial={initial ?? ''}
          onChange={setText}
          label="Comment"
          placeholder="Comment…"
          shortcut={sendShortcut()}
          describedBy={counts(left) ? countId : undefined}
          autoFocus={focus}
        />
      </div>
      {notKept && (
        <p className="not-kept" role="alert">
          {notKept}
        </p>
      )}
      {inSheet ? (
        <SendNotes left={left} id={countId} />
      ) : (
        <div className="actions">
          <SendNotes left={left} id={countId} />
          <button type="button" className="small" onClick={onDiscard}>
            Discard
          </button>
          <button type="submit" className="comment" disabled={!sendable}>
            Comment
          </button>
        </div>
      )}
      {actionsIn &&
        createPortal(
          <>
            <button type="button" className="quiet small" onMouseDown={keepFocus} onClick={onDiscard}>
              Discard
            </button>
            <button type="submit" form={formId} className="comment small" disabled={!sendable} onMouseDown={keepFocus}>
              Comment
            </button>
          </>,
          actionsIn,
        )}
    </form>
  );
}

// A thread's state in a word or two, for the list.
function stateOf(t: ShownThread, reader: Reader, agent?: string): string {
  if (t.draft === 'comment') return 'Your comment is a draft';
  if (t.resolved) return resolvedBy(t, t.resolved.by, agent, reader);
  if (newReplies(t) > 0) return newLabel(t);
  if (t.draft === 'reply') return 'Your reply is a draft';
  const last = t.comments.at(-1);
  if (t.agentWorking) return `${TheAgent(agent)} is working on this`;
  const way = last?.delivery ?? onItsWay(t);
  if (way) return delivery(way, agent, reader);
  if (last?.author === 'agent') return `${TheAgent(agent)} ${t.comments.length === 1 ? 'commented' : 'replied'}`;
  if (t.kind === 'edit_conflict') return `${TheAgent(agent)} is merging it`;
  return '';
}

// file: the path of a thread's file outside the shared doc.
function ListItem({ thread, file, onOpen }: { thread: ShownThread; file?: string; onOpen: () => void }) {
  const agent = useAgentName();
  const reader = useReader();
  const last = thread.comments.at(-1);
  const state = `${thread.where.kind === 'detached' ? 'Detached · ' : ''}${thread.where.kind === 'placing' && thread.draft !== 'comment' ? 'Placing… · ' : ''}${stateOf(thread, reader, agent)}`;
  return (
    <li>
      <button type="button" className={`list-item${thread.kind === 'render_problem' ? ' render-problem' : ''}`} onClick={onOpen}>
        {file !== undefined && (
          <span className="list-file" title={file}>
            {file}
          </span>
        )}
        {thread.kind === 'render_problem' && <span className="thread-kind">Render problem</span>}
        {thread.kind === 'edit_conflict' && <span className="thread-kind conflict-kind">Edit conflict</span>}
        {thread.kind === 'unknown' && <span className="thread-kind unknown">Needs a newer app</span>}
        <span className="quote">{thread.quote}</span>
        {last && (
          <span className="latest">
            <CommentAuthor comment={last} />
            <span>:</span> {flatText(last.text)}
          </span>
        )}
        <span className="state-line">
          {thread.id !== undefined && (
            <>
              <ThreadNumber id={thread.id} />
              {state && ' · '}
            </>
          )}
          <span className="state">{state}</span>
        </span>
      </button>
    </li>
  );
}

// A count that glows while glow is set (tokens.css); a new glow restarts it, as the element is a new one.
export function Count({ n, glow }: { n: number; glow?: number }) {
  return (
    <span key={glow} className={glow ? 'count glow' : 'count'}>
      ({n})
    </span>
  );
}

export type ListTab = 'new' | 'open' | 'resolved' | 'detached';

const EMPTY: Record<ListTab, string> = {
  new: 'No new replies.',
  open: 'No open threads.',
  resolved: 'No resolved threads.',
  detached: 'No detached threads.',
};

interface ThreadListProps {
  // The threads of the file shown, whose path is file, unset for the shared doc.
  threads: ShownThread[];
  file?: string;
  // Those of the file shown on the New tab; without them, there's no New tab.
  newThreads?: ShownThread[];
  // The review's other files, with their threads.
  elsewhere?: ListedFile[];
  // A thread of the file shown opened.
  onOpen: (t: ShownThread) => void;
  // A thread of another file opened, the file's path unset for the shared doc.
  onOpenElsewhere?: (t: ShownThread, file: string | undefined) => void;
  // The Resolved count's glow.
  resolvedGlow?: number;
  // The tab it opens on.
  initialTab?: ListTab;
}

interface ListRow {
  thread: ShownThread;
  file: ListedFile;
}

// A thread sent has its id, in the order of creation; one sending or a draft has none yet, and comes after.
const byCreation = (a: ListRow, b: ListRow) => {
  const x = a.thread.id ?? Infinity;
  const y = b.thread.id ?? Infinity;
  return x === y ? 0 : x < y ? -1 : 1;
};

// Every thread of the review, open or resolved, the open ones whose passage is lost on a tab of their own;
// opening one shows it at its passage, on its file.
// The file shown's come first, then the shared doc's and the other files' in the review's order, each
// in its doc's order, and those outside the shared doc name their file.
export function ThreadList({ threads, file, newThreads, elsewhere = [], onOpen, onOpenElsewhere, resolvedGlow, initialTab = 'open' }: ThreadListProps) {
  const [chosen, setTab] = useState<ListTab>(initialTab);
  const here: ListedFile = { ...(file !== undefined && { path: file }), threads };
  const files = [here, ...elsewhere];
  const rows = (pick: (f: ListedFile) => ShownThread[]) => files.flatMap((f) => inDocOrder(pick(f)).map((thread) => ({ thread, file: f })));
  const open = rows((f) => f.threads.filter((t) => !t.resolved && t.where.kind !== 'detached'));
  const resolved = rows((f) => f.threads.filter((t) => t.resolved));
  const detached = rows((f) => f.threads.filter((t) => !t.resolved && t.where.kind === 'detached')).sort(byCreation);
  const fresh = newThreads && rows((f) => (f === here ? newThreads : f.threads.filter((t) => newReplies(t) > 0)));
  const tab = (chosen === 'new' && !fresh) || (chosen === 'detached' && !detached.length) ? 'open' : chosen;
  const shown = tab === 'detached' ? detached : tab === 'new' ? fresh! : tab === 'open' ? open : resolved;
  const opened = ({ thread, file: f }: ListRow) => (f === here ? onOpen(thread) : onOpenElsewhere?.(thread, f.path));
  return (
    <div className="thread-list">
      <div role="tablist" className="tabs">
        {fresh && (
          <button type="button" role="tab" aria-selected={tab === 'new'} onClick={() => setTab('new')}>
            New ({fresh.length})
          </button>
        )}
        <button type="button" role="tab" aria-selected={tab === 'open'} onClick={() => setTab('open')}>
          Open ({open.length})
        </button>
        <button type="button" role="tab" aria-selected={tab === 'resolved'} onClick={() => setTab('resolved')}>
          Resolved <Count n={resolved.length} glow={resolvedGlow} />
        </button>
        {detached.length > 0 && (
          <button type="button" role="tab" aria-selected={tab === 'detached'} onClick={() => setTab('detached')}>
            Detached ({detached.length})
          </button>
        )}
      </div>
      <div role="tabpanel">
        {shown.length === 0 && <p className="empty">{EMPTY[tab]}</p>}
        {shown.length > 0 && (
          <ul aria-label="Threads">
            {shown.map((row) => (
              <ListItem key={row.thread.key} thread={row.thread} file={row.file.path} onOpen={() => opened(row)} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// How far a finger on a sheet's header moves before it drags the sheet rather than taps it.
const DRAG_SLOP = 8;
// In pixels per millisecond: a drag let go of faster than this is a flick.
const FLICK_SPEED = 0.5;

interface HeaderDrag {
  pointer: number;
  // How far it must move for letting go to minimize, close or open the sheet: a third of its height when
  // the drag started.
  far: number;
  startY: number;
  y: number;
  at: number;
  speed: number;
  dragging: boolean;
}

// Moves the sheet from where it's drawn, offset by from, to where it sits, smoothly but for reduced motion
// (styles.css, .settling).
function settle(node: HTMLElement, from: number) {
  node.classList.remove('settling');
  node.style.transform = `translateY(${from}px)`;
  void node.offsetHeight;
  node.classList.add('settling');
  node.style.removeProperty('transform');
}

// The heights a sheet rests at, by how much of it shows: its header, open, or the whole window.
const MINIMIZED = 0;
const OPEN = 1;
const FULL = 2;
type SheetLevel = typeof MINIMIZED | typeof OPEN | typeof FULL;

// The sheet's header dragging it, while onMinimize is set: down past a third of its height, or a flick down,
// takes it a step down (from full screen to open, from open to minimized, and from minimized closes it); up
// the same way, or a tap on a minimized one, a step up (to full screen only while onFull is set). A minimized
// sheet comes back as it was, full screen or open. Short of that, it springs back. Slid up, a sheet is laid out
// a step up, its content coming up with the finger. drawnRef: the sheet's height as last drawn, kept by whoever
// measures it. level: how the sheet is laid out (open: its content shown).
function useHeaderDrag(
  boxRef: RefObject<HTMLElement | null>,
  drawnRef: RefObject<number>,
  minimized: boolean,
  full: boolean,
  onMinimize: ((minimized: boolean) => void) | undefined,
  onFull: ((full: boolean) => void) | undefined,
  onClose: () => void,
  shows: unknown,
) {
  // How far a drag moved the sheet from where it sits as laid out, which a change of size starts from.
  const offset = useRef(0);
  const drag = useRef<HeaderDrag>(undefined);
  // A drag ended, whose click, if a pointer makes one, isn't a tap.
  const dragged = useRef(false);
  const expanded: SheetLevel = full ? FULL : OPEN;
  const rests: SheetLevel = minimized ? MINIMIZED : expanded;
  const top: SheetLevel = onFull ? FULL : OPEN;
  // A sheet slid up, laid out a step up and drawn lower by lift, how much taller it is there, so it rises
  // from where its header was.
  const [rising, setRising] = useState(false);
  const lift = useRef(0);
  const level: SheetLevel = rising ? (rests === MINIMIZED ? expanded : top) : rests;
  const was = useRef(level);
  // Where its content was scrolled while open: minimized, the sheet is too short to keep it.
  const scrolled = useRef(0);
  useEffect(() => {
    const node = boxRef.current!;
    const keep = () => {
      if (was.current !== MINIMIZED) scrolled.current = node.scrollTop;
    };
    node.addEventListener('scroll', keep);
    return () => node.removeEventListener('scroll', keep);
  }, [boxRef]);
  // Before the change of minimized it may come with, which puts the kept position back.
  useLayoutEffect(() => {
    scrolled.current = 0;
  }, [shows]);
  useLayoutEffect(() => {
    if (was.current === level) return;
    const expands = was.current === MINIMIZED;
    was.current = level;
    const node = boxRef.current!;
    const field = document.activeElement;
    // Its keyboard would stay over the doc.
    if (level === MINIMIZED && field instanceof HTMLElement && node.contains(field)) field.blur();
    // Between open and full screen the content stays where it is scrolled.
    else if (expands) node.scrollTop = scrolled.current;
    const height = node.getBoundingClientRect().height;
    const from = height - drawnRef.current + offset.current;
    if (rising && level > rests) {
      // Under the finger still: it stays where the drag has it.
      lift.current = height - drawnRef.current;
      offset.current = Math.max(0, from);
      node.style.transform = `translateY(${offset.current}px)`;
    } else {
      settle(node, from);
      lift.current = 0;
      offset.current = 0;
    }
    drawnRef.current = height;
  }, [boxRef, drawnRef, level, rising, rests]);
  if (!onMinimize) return { level, handlers: undefined };

  // A step from where it rests: a minimized sheet comes back as it was.
  const rest = (to: SheetLevel) => {
    if (to === MINIMIZED) onMinimize(true);
    else if (rests === MINIMIZED) onMinimize(false);
    else onFull?.(to === FULL);
  };
  const release = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (d?.pointer !== e.pointerId) return;
    drag.current = undefined;
    if (!d.dragging) return;
    dragged.current = true;
    const moved = d.y - d.startY;
    const far = Math.abs(moved) > d.far;
    const down = e.type === 'pointerup' && moved > 0 && (far || d.speed > FLICK_SPEED);
    const up = e.type === 'pointerup' && moved < 0 && (far || d.speed < -FLICK_SPEED);
    setRising(false);
    if (down && rests === MINIMIZED) return onClose();
    const to: SheetLevel = down ? (rests === FULL ? OPEN : MINIMIZED) : up && rests < top ? (rests === MINIMIZED ? expanded : FULL) : rests;
    if (to !== rests) rest(to);
    // A change of how it's laid out settles it from where it is.
    if (to !== was.current) return;
    settle(boxRef.current!, offset.current);
    lift.current = 0;
    offset.current = 0;
  };
  const handlers = {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      dragged.current = false;
      if (!e.isPrimary || e.button !== 0) return;
      drag.current = { pointer: e.pointerId, far: drawnRef.current / 3, startY: e.clientY, y: e.clientY, at: e.timeStamp, speed: 0, dragging: false };
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const d = drag.current;
      if (d?.pointer !== e.pointerId) return;
      const moved = e.clientY - d.startY;
      if (!d.dragging) {
        if (Math.abs(moved) < DRAG_SLOP) return;
        d.dragging = true;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        boxRef.current!.classList.remove('settling');
      }
      if (e.timeStamp > d.at) d.speed = (e.clientY - d.y) / (e.timeStamp - d.at);
      d.y = e.clientY;
      d.at = e.timeStamp;
      if (rests < top && moved < 0) setRising(true);
      // Laid out a step up, or at its highest step, it goes no higher than where it sits there: one slide
      // moves one step.
      offset.current = Math.max(was.current !== rests || rests === top ? 0 : -Infinity, lift.current + moved);
      boxRef.current!.style.transform = `translateY(${offset.current}px)`;
    },
    onPointerUp: release,
    onPointerCancel: release,
    onClickCapture: (e: MouseEvent) => {
      // A touch that dragged may make no click, and a click from a key or assistive technology (detail 0)
      // is never the drag's.
      if (!dragged.current || e.detail === 0) return;
      dragged.current = false;
      e.stopPropagation();
    },
    onClick: (e: MouseEvent) => {
      if (minimized && !(e.target instanceof Element && e.target.closest('button'))) onMinimize(false);
    },
  };
  return { level, handlers };
}

// Where a sheet's content starts: at the range at gives, from the window's top, brought into view as
// bringIntoView brings one, or at its top without one. A new object asks for it again.
export interface SheetStart {
  at?: () => { top: number; bottom: number } | undefined;
}

// Scrolls the sheet's content to start once it's laid out open (open) with start not yet applied. A
// minimized sheet's content is hidden, so nothing in it can be measured until it's expanded; then it's
// scrolled at once, as the content shows.
function useSheetStart(boxRef: RefObject<HTMLElement | null>, start: SheetStart | undefined, open: boolean) {
  const applied = useRef<SheetStart>(undefined);
  const waited = useRef<SheetStart>(undefined);
  useLayoutEffect(() => {
    if (!start || applied.current === start) return;
    if (!open) {
      waited.current = start;
      return;
    }
    applied.current = start;
    const node = boxRef.current!;
    if (node.scrollTop !== 0) {
      scrolledByPage(node);
      node.scrollTop = 0;
    }
    const range = start.at?.();
    if (range) bringIntoView(range.top, range.bottom, node, undefined, waited.current === start);
  }, [boxRef, start, open]);
}

// A panel over the bottom of the screen on a phone, leaving the passage visible above it, and above the
// on-screen keyboard while one is open.
// box: the sheet, which scrolls its content. onHeight: how much of the window's bottom the sheet covers
// (its height, and the keyboard's under it) whenever that changes, undefined once it closes.
// onMinimize: makes the sheet minimizable to its header by dragging that (useHeaderDrag) or its grabber
// button; the content stays while minimized, hidden. onFull, with onMinimize: lets it go to full screen too,
// by a drag or its expand button; full: that it's at full screen when not minimized, so it comes back there
// once expanded. shows: what the content is, such as a thread's key; other content opens again at its top
// rather than where the last was scrolled. start: where the content starts, applied once it's laid out.
// bar: the height of the bottom bar the sheet sits on, leaving it showing, which onHeight counts in.
// number: the thread's, which its header then has in place of the label.
export function Sheet(props: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  nav?: ReactNode;
  box?: RefObject<HTMLElement | null>;
  onHeight?: (height: number | undefined) => void;
  minimized?: boolean;
  onMinimize?: (minimized: boolean) => void;
  full?: boolean;
  onFull?: (full: boolean) => void;
  shows?: unknown;
  start?: SheetStart;
  bar?: number;
  number?: bigint;
}) {
  const { label, onClose, children, nav, onHeight, onMinimize, start, bar, number } = props;
  const onFull = onMinimize && props.onFull;
  const minimized = !!onMinimize && !!props.minimized;
  const full = !!onFull && !!props.full;
  const own = useRef<HTMLElement>(null);
  const box = props.box ?? own;
  const drawn = useRef(0);
  // On the header alone, so a drag in the content stays a scroll of it.
  const { level, handlers: header } = useHeaderDrag(box, drawn, minimized, full, onMinimize, onFull, onClose, props.shows);
  const open = level !== MINIMIZED;
  // After useHeaderDrag puts back where an expanded sheet's content was, which a start not yet applied
  // replaces.
  useSheetStart(box, start, open);
  const under = useRef(bar ?? 0);
  const remeasure = useRef<() => void>(undefined);
  // The field being typed in was scrolled into view before the sheet moved or shrank. What its form says
  // below it, such as the send notes, comes along.
  const keepFieldInView = useEffectEvent(() => {
    const node = box.current!;
    const field = document.activeElement;
    if (!(field instanceof HTMLElement) || !node.contains(field)) return;
    const r = field.getBoundingClientRect();
    const end = field.closest('form')?.getBoundingClientRect().bottom ?? r.bottom;
    bringIntoView(r.top, Math.max(r.bottom, end), node);
  });
  useLayoutEffect(() => {
    const node = box.current!;
    let lift = 0;
    let room: number | undefined;
    let height = window.innerHeight;
    const measure = () => {
      drawn.current = node.getBoundingClientRect().height;
      onHeight?.(drawn.current + lift + under.current);
    };
    remeasure.current = measure;
    // The one place the sheet's position is set: with a keyboard open over the window, its bottom at the
    // bottom of what the browser shows, and no taller than that, so its header stays on screen. Only
    // where the browser leaves the window its size under the keyboard, as Safari does. Chrome on Android
    // shrinks the window instead (index.html's interactive-widget=resizes-content), which leaves no gap
    // to lift over: the sheet is on the keyboard already, and stays there through a scroll, which a
    // lift from script only catches up with.
    const place = () => {
      const view = shown();
      const keyboard = window.innerHeight - (view.bottom - view.top) > KEYBOARD_MIN;
      const nextLift = keyboard ? Math.round(window.innerHeight - view.bottom) : 0;
      const nextRoom = keyboard ? Math.floor(view.bottom - view.top) : undefined;
      if (nextLift === lift && nextRoom === room && window.innerHeight === height) return;
      lift = nextLift;
      room = nextRoom;
      height = window.innerHeight;
      if (room === undefined) {
        node.style.removeProperty('--sheet-lift');
        node.style.removeProperty('--sheet-room');
      } else {
        node.style.setProperty('--sheet-lift', `${lift}px`);
        node.style.setProperty('--sheet-room', `${room}px`);
      }
      measure();
      keepFieldInView();
    };
    place();
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(node);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', place);
    vv?.addEventListener('scroll', place);
    window.addEventListener('resize', place);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', place);
      vv?.removeEventListener('resize', place);
      vv?.removeEventListener('scroll', place);
      onHeight?.(undefined);
    };
  }, [box, onHeight]);
  useLayoutEffect(() => {
    if (under.current === (bar ?? 0)) return;
    under.current = bar ?? 0;
    remeasure.current?.();
    // The bar came onto the keyboard under the sheet, or grew.
    keepFieldInView();
  }, [bar]);
  const atFull = full && !minimized;
  return (
    // Full screen, it covers the doc, so what keeps clear of the window's bottom, such as the agent's toast,
    // goes over it, above the bottom bar when it sits on that.
    <section
      ref={box}
      role="dialog"
      aria-label={label}
      className={`sheet${open ? '' : ' minimized'}${level === FULL ? ' full' : ''}${bar === undefined ? '' : ' on-bar'}`}
      style={bar === undefined ? undefined : ({ '--sheet-bar': `${bar}px` } as CSSProperties)}
      data-covers={atFull ? undefined : 'bottom'}
    >
      <header className={`sheet-header${header ? ' grabbable' : ''}`} {...header}>
        {onMinimize &&
          (atFull ? (
            // The expand button beside it does the same, for a key or assistive technology.
            <button type="button" className="sheet-grabber" aria-hidden="true" tabIndex={-1} onClick={() => onFull?.(false)} />
          ) : (
            <button type="button" className="sheet-grabber" aria-label={minimized ? 'Expand' : 'Minimize'} aria-expanded={!minimized} onClick={() => onMinimize(!minimized)} />
          ))}
        <h2>{number === undefined ? label : <ThreadNumber id={number} />}</h2>
        {nav}
        {onFull && !minimized && (
          <button type="button" className="sheet-icon sheet-full" aria-label={full ? 'Exit full screen' : 'Full screen'} aria-expanded={full} onClick={() => onFull(!full)}>
            <FullScreenIcon exit={full} />
          </button>
        )}
        <button type="button" className="sheet-icon sheet-close" aria-label="Close" onClick={onClose}>
          <span aria-hidden="true">×</span>
        </button>
      </header>
      <div className="sheet-body" hidden={!open}>
        {children}
      </div>
    </section>
  );
}

// A chevron pointing up, to go to full screen, or down, to leave it.
function FullScreenIcon({ exit }: { exit: boolean }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={exit ? 'M5 9l7 7 7-7' : 'M5 15l7-7 7 7'} />
    </svg>
  );
}

// What the agent did to threads not on screen, at the bottom of the window above the bars and sheets that
// cover it there. The region stays while empty, so what is put in it is announced. over: the doc's area,
// whose width it keeps to on a desktop, clear of the threads column.
// The agent's toast, or edit: that the owner's kept edit couldn't be opened.
export function Toast({
  toast,
  edit,
  over,
  onOpen,
  onDismiss,
}: {
  toast?: AgentToast;
  edit?: EditNotice;
  over?: RefObject<HTMLElement | null>;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const region = useAboveCovers(over);
  const agent = useAgentName();
  const reader = useReader();
  const parts = edit ? ['Your unsaved edit couldn’t be opened. Try again'] : toast && toastParts(toast, agent, reader);
  return (
    <div ref={region} role="status" className="toast-region">
      <SwipeToast
        text={parts?.map((p) => (typeof p === 'string' ? p : `${p.name} ${p.tag ?? ''}`)).join('')}
        shown={parts?.map((p, i) => (typeof p === 'string' ? p : <Name key={i} {...p} />))}
        onAct={onOpen}
        onDismiss={onDismiss}
      />
    </div>
  );
}

// The owner's comments the instance refused, with their text and why, until dismissed.
// ended: the review ended read-only (readOnly in api/reviews.ts).
export function Undelivered({ items, ended, onDismiss }: { items: UndeliveredComment[]; ended: boolean; onDismiss: (u: UndeliveredComment) => void }) {
  if (items.length === 0) return null;
  return (
    <section className="notice undelivered" aria-label="Comments not delivered">
      {items.map((u) => (
        <div key={u.delivery} className="undelivered-comment">
          <p>Not delivered: {commandRefusal(u, ended, u.comment.kind === 'reply' ? 'its thread' : 'the review')} Your comment:</p>
          {u.comment.kind === 'thread' && <blockquote className="quote">{u.comment.anchor.quote}</blockquote>}
          <p className="comment-text">{flatText(u.comment.text)}</p>
          <button type="button" className="small" onClick={() => onDismiss(u)}>
            Dismiss
          </button>
        </div>
      ))}
    </section>
  );
}
