// A file of the review with its threads, the shared doc or another the owner opened, through the same code:
// commenting on a selection, the threads beside their passages on a
// desktop or as sheets over the doc on a phone, and the list of all threads. Threads are drawn where the
// instance placed them in the version shown, never placed here. The
// frame also shows the doc's history (History.tsx); an older version shows only its passages.
import { Fragment, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';

import { theAgent } from '../agentName';
import { HeaderNavigator, HeaderThreads } from '../AppHeader';
import { RequestError } from '../api/client';
import { readOnly as reviewReadOnly, type DocVersion } from '../api/reviews';
import { PlacementState } from '../api/threads';
import type { CachedReview } from '../cache/reviewCache';
import { blockAt, selectionStart, type BlockKind } from '../editor/blockAt';
import type { ShownField } from '../editor/field';
import type { HighlightPosition, Rect, RenderFailure, SourceHighlight } from '../frame/messages';
import { commentShortcut, isEditShortcut, isPassageShortcut, isReplyShortcut, stepShortcut, type Step } from '../shortcuts';
import { Switch } from '../Switch';
import { useAgentName } from './agentNameContext';
import { changesIn, useAgentNotices, useCardsInWindow, type ChangedAt } from './agentNotices';
import { useBackCloses } from './backCloses';
import type { CardBarActions } from './CardBar';
import { pastBound, useContentBounds } from './contentBounds';
import { DocFrame, type Anchor, type BoundsAsked, type Collapse, type DocFrameProps, type DocSelection, type DrawnBlocks, type Flash, type Pulse, type Reveal, type Select, type Sides, type SidesAsked } from './DocFrame';
import type { DocImages } from './docImages';
import { GuestPreview, GuestStrip, OverList } from './GuestComments';
import { areWaiting, guestComments, useGuestSends, waitingThreads } from './guestSends';
import { useDocEditor, type ConflictOpen, type EditAt } from './docEditor';
import { useEditPreview } from './editPreview';
import { MarginButtons } from './MarginButtons';
import { cardBarRoom, heldBox, heldToStart, jump, newOpening, passageRevealed, showHidden, useCardsUnderHeld, useHeldBox, type Opening } from './heldCard';
import type { Side } from './heldPlace';
import { useHeldSet } from './heldSet';
import { STEP_DELAY, useCardUnderMouse, useRested } from './hovered';
import { useKeptLength } from './keptLength';
import { usePointOfInterest, type PointOfInterest } from './pointOfInterest';
import type { ShownFrame } from './History';
import { CirclePreview, HOVER_DELAY } from './CirclePreview';
import { useClickOutside } from './clickOutside';
import { goToLabel, lostPassage, useLost, type Lost } from './lost';
import { LostMark } from './LostMark';
import { Markers } from './Markers';
import { PassageLabel } from './PassageLabel';
import { useResolvedGlow } from './resolvedGlow';
import { anchorKey, blockProblems, drawnProblems, resolvedReports, type ProblemsInput } from './renderProblems';
import { notSent, type DeviceComments, type DeviceReports, type DraftStore, type ReviewCommands } from './reviewInputs';
import type { ThreadRequest } from './threadHistory';
import { bringIntoView, KEYBOARD_MIN, scrollPageTo, scrollToPassage, shown, uncovered } from './scroll';
import { typing, useKeyboardOpen } from './keyboard';
import { commentItem } from './commentItem';
import type { InView } from './inView';
import { isNews, OWNER } from './reader';
import { Composer, Count, Sheet, ThreadCard, ThreadList, Toast, Undelivered, type ConflictActions, type ListTab, type SheetStart, type ThreadActions } from './Threads';
import { useDrafts } from './drafts';
import { SheetJumps } from './SheetJumps';
import { GoToIcon, StatusIcon } from './StatusIcon';
import { useTellAgent } from './tellAgent';
import {
  besideDoc,
  circleKey,
  collapsing,
  commentKey,
  docAt,
  exploding,
  foldedBefore,
  foldedComments,
  hidePanels,
  inDocOrder,
  keptAcrossTaking,
  markerLines,
  newReplies,
  sendingKey,
  shownThreads,
  stack,
  STACK_GAP,
  stepOrder,
  strokeSeed,
  unreadSteps,
  unsentKey,
  withCircles,
  withDrafts,
  DRAFT,
  type Card,
  type ShownPanels,
  type ShownThread,
  type Steps,
  type UnreadSteps,
} from './threadsModel';
import { passageTargets, refTargets, type PassageRef, type PassageTarget, type Ref, type RefTarget } from './threadRefs';
import { commandsOn, deviceOn, otherFiles, reviewOn, type ShownFile } from './reviewFile';
import { UnsavedEdit } from './UnsavedEdit';
import { useMarginButtons } from './useMarginButtons';
import { useWide } from './wide';

const NO_DEVICE: Omit<DeviceComments, 'markSeen' | 'dismissUndelivered'> = {
  pending: [],
  answered: [],
  undelivered: [],
  guestsSent: new Set(),
  seen: {},
};

const NO_REPORTS: DeviceReports = { pending: [], threads: {} };

// Where in the doc the owner goes with the open thread left where it is: its passage, a passage of the file shown
// that a comment links, by its id, or the heading a fragment names.
type Place = 'thread' | { passage: bigint } | { fragment: string };

// A linked passage's highlight, beside the threads' keys (threadsModel.ts).
const passageKey = (id: bigint) => `p${id}`;

// The new comment being written, on a selection or a draft not sent.
interface Draft {
  // Its draft's.
  id: string;
  version: bigint;
  start: number;
  end: number;
  quote: string;
  // None for a draft whose passage isn't drawn, as on an older version.
  rect?: Rect;
  // The text it starts with.
  text?: string;
  // The text is a comment's that wasn't sent, and why.
  notKept?: string;
  // Previous or Next opened it: its box leaves the focus where it was, for the keys to go on stepping and
  // a phone's keyboard to stay closed.
  stepped?: boolean;
}

// Whether a comment failed before it was kept to be sent, such as when the browser's storage is full or a guest has no
// name yet, rather than being refused by the instance, which the device keeps (DeviceComments).
function notKept(err: unknown): boolean {
  if (err instanceof RequestError) return false;
  console.error('keeping a comment failed', err);
  return true;
}

export interface ThreadsViewProps {
  state: CachedReview;
  // Another file of the review than the shared doc, shown with its own threads, read-only.
  file?: ShownFile;
  // The threads' latest change came live (ReviewView).
  threadsLive: boolean;
  // The threads are the instance's latest: the review is live, whether they came in a snapshot or live.
  threadsLatest: boolean;
  // Without them, the threads are read-only.
  commands?: ReviewCommands;
  device?: DeviceComments;
  reports?: DeviceReports;
  drafts?: DraftStore;
  onLink: (href: string) => void;
  // A reference in a comment clicked, or a link to a passage, whose target isn't in the review.
  onRefMissing: (ref: Ref | PassageRef) => void;
  // Asks the frame to select a passage of the latest version.
  select?: Select;
  // Asks the frame where a passage of the version it shows is drawn.
  bounds?: BoundsAsked;
  onBounds?: DocFrameProps['onBounds'];
  // What the doc's history shows: threads are drawn and made only on the latest version, and an older
  // one comes with its own highlights.
  frame: ShownFrame;
  // Shows what changed in the doc since version from, starting at the change that holds the passage at of
  // the latest version (docHistory.ts, HistoryMode). Without it, threads have no "Show in doc".
  onShowInDoc?: (from: bigint, at: { start: number; end: number }) => void;
  // The doc's versions while their list is open (History.tsx): in the column's place on a desktop, as
  // "All threads" is, and a sheet on a phone.
  versions?: { list: (sidebar: boolean) => ReactNode; close: () => void };
  // The controls for going through the doc's versions while the owner does (History.tsx), which take the
  // place of the controls they aren't using then: the review bar's line with the column beside the doc,
  // the bottom bar without.
  navigator?: ReactNode;
  // The column beside the doc whatever the viewport.
  wide?: boolean;
  // What the page's URL asks to open (threadHistory.ts); onRequestDone is called once it's done, saying
  // whether its thread or passage is there.
  request?: ThreadRequest;
  onRequestDone?: (opened: boolean) => void;
  // The owner opened to, or closed the open thread.
  onThread?: (to?: RefTarget) => void;
  // Opens the review's file other than the one shown, the shared doc for none, at the thread or passage to when
  // given: a thread there opened from the list or a reference, or a passage a comment links. Without it, such a
  // link leads nowhere.
  onOtherFile?: (file: string | undefined, to?: RefTarget | PassageTarget) => void;
  // Set while the page's link asks for the doc's changes, which close the thread that was open: the link is
  // about them, not about what the owner had open.
  closeThread?: boolean;
  editAt?: EditAt;
  // Fetches a version of the doc, set while versions can be fetched.
  getVersion?: (n: bigint) => Promise<DocVersion>;
  // What the doc's images are opened with.
  images?: DocImages;
}

export function ThreadsView({
  state: review,
  file,
  threadsLive,
  threadsLatest,
  commands: reviewCommands,
  device: givenDevice,
  reports,
  drafts: draftStore,
  onLink,
  onRefMissing,
  select,
  bounds,
  onBounds,
  frame,
  onShowInDoc,
  versions,
  navigator,
  wide: forceWide,
  request,
  onRequestDone,
  onThread,
  onOtherFile,
  closeThread,
  editAt,
  getVersion,
  images,
}: ThreadsViewProps) {
  const path = file?.path;
  const state = useMemo(() => reviewOn(review, file), [review, file]);
  const commands = useMemo(() => commandsOn(reviewCommands, path), [reviewCommands, path]);
  const { device: reviewDevice, send: sendGuests } = useGuestSends(givenDevice, commands);
  const device = useMemo(() => deviceOn(reviewDevice, path), [reviewDevice, path]);
  const wide = useWide() || !!forceWide;
  const { pending, answered, undelivered, guestsSent, seen } = device ?? NO_DEVICE;
  const reader = state.sharing ?? OWNER;
  // What the reader has read of the open thread, by the ids of the others' comments: up to shown they have shown,
  // those that came by quiet have no button any more (NewReplies.tsx), and those by coming have none while the
  // page scrolls to them. Kept here, not in the column, which the list replaces while the thread stays open.
  const [read, setRead] = useState<{ key?: string; shown: bigint; quiet: bigint; coming: bigint }>({ shown: 0n, quiet: 0n, coming: 0n });
  // The replies in the open thread that haven't shown stay unread.
  const markSeen = (t: ShownThread | undefined, all = false) => {
    const upTo = t?.key === read.key && !all ? read.shown : t?.latestNews;
    if (device && t?.id !== undefined && upTo) device.markSeen(t.id, upTo);
  };
  const ended = reviewReadOnly(state);
  const readOnly = ended || !commands;
  const doc = state.doc!;
  const [draft, setDraft] = useState<Draft>();
  const drafts = useDrafts(draftStore, path);
  const sent = useMemo(() => shownThreads({ review: state, pending, answered, guestsSent, seen }), [state, pending, answered, guestsSent, seen]);
  const threads = useMemo(
    () => (readOnly ? sent : withDrafts(sent, drafts.shown, doc.number, draft?.id, reader)),
    [readOnly, sent, drafts.shown, doc.number, draft?.id, reader],
  );
  // A resolved thread's reply draft goes with it, and a thread's the instance no longer has once the threads
  // are known to be its latest, whichever file of the review it's on.
  const { dropReplies } = drafts;
  useEffect(() => {
    const all = [...review.threads, ...(review.files ?? []).flatMap((f) => f.threads)];
    const gone = Object.keys(drafts.shown.replies).filter((id) => {
      const t = all.find((t) => t.id.toString() === id);
      return t ? !!t.resolved : threadsLatest;
    });
    if (gone.length > 0) dropReplies(gone);
  }, [review, threadsLatest, drafts.shown, dropReplies]);
  // One list holds every thread of the review, and references lead to any of them, on their files.
  const elsewhere = useMemo(() => otherFiles(review, path, reviewDevice), [review, path, reviewDevice]);
  const everywhere = [...threads, ...elsewhere.flatMap((f) => f.threads)];
  const resolvedGlow = useResolvedGlow(everywhere, threadsLive);
  const refTarget = useMemo(() => refTargets(review.threads, review.files), [review.threads, review.files]);
  const passageTarget = useMemo(() => passageTargets(review.passages), [review.passages]);
  const [selection, setSelection] = useState<DocSelection | null>(null);
  // A selection too long to comment on, and how many times in a row the shortcut asked to comment on it.
  const [refused, setRefused] = useState<{ selection: DocSelection; times: number }>();
  const quoteBound = useContentBounds()?.quote;
  const [collapse, setCollapse] = useState<Collapse>();
  const [activeKey, setActive] = useState<string>();
  const [listOpen, setListOpen] = useState(false);
  // On a phone, the thread's sheet is minimized to its header, and at full screen when not minimized: one
  // minimized from full screen comes back there.
  const [minimized, setMinimized] = useState(false);
  // What minimized an open sheet, when the owner didn't ask. An edit of the doc's, typed in or opened from
  // the selection's Edit, comes back once the edit closes.
  const [minimizedBy, setMinimizedBy] = useState<'selection' | 'edit'>();
  // As the owner asks, which the edit closing leaves be.
  const rest = useCallback((minimize: boolean) => {
    setMinimizedBy(undefined);
    setMinimized(minimize);
  }, []);
  const [full, setFull] = useState(false);
  // The bottom bar hides while the keyboard is open, which a bar left showing would sit on, unless it holds
  // the sheet's actions, or an open edit's, and rides on it.
  const keyboard = useKeyboardOpen();
  // How much of the window's bottom the open sheet covers on a phone, with the keyboard under it: the room
  // below the doc, for its end to scroll clear of the sheet.
  const [sheetHeight, setSheetHeight] = useState<number>();
  // The height last measured, ahead of the render that makes it the room.
  const measured = useRef<number>(undefined);
  // The room the window showed when the sheet last closed or changed height, which stays so the doc
  // doesn't jump, and shrinks as the doc scrolls back up.
  const [kept, setKept] = useState(0);
  const body = useRef<HTMLDivElement>(null);
  useKeptLength(body, wide);
  const onSheetHeight = useCallback((height: number | undefined) => {
    measured.current = height;
    setKept(body.current ? roomShown(body.current) : 0);
    setSheetHeight(height);
  }, []);
  const keeping = kept > 0;
  useEffect(() => {
    if (!keeping) return;
    const scrolled = () => setKept((k) => (body.current ? Math.min(k, roomShown(body.current)) : 0));
    window.addEventListener('scroll', scrolled, { passive: true });
    return () => window.removeEventListener('scroll', scrolled);
  }, [keeping]);
  // The tab the list opens on, and a count of its openings, which opens it anew on that tab.
  const [listTab, setListTab] = useState<{ tab: ListTab; n: number }>({ tab: 'open', n: 0 });
  const [inWindow, setInWindow] = useState<ReadonlySet<string>>(new Set());
  const [reported, setPositions] = useState<Map<string, Rect[]>>(new Map());
  const positions = useMemo(() => keptAcrossTaking(reported, threads), [reported, threads]);
  const { latest, area: frameArea } = frame;
  const area = useRef<HTMLDivElement>(null);
  const setArea = useCallback(
    (el: HTMLDivElement | null) => {
      area.current = el;
      frameArea(el);
    },
    [frameArea],
  );
  const { problems, onBlocks, sendProblem } = useRenderProblems(state, frame.source, latest, readOnly ? undefined : commands, reports ?? NO_REPORTS);

  // None once the active thread is gone. A sending one stays active once the instance's takes its place,
  // under the instance's key.
  const activeThread = threads.find((t) => t.key === activeKey || (t.delivery !== undefined && sendingKey(t.delivery) === activeKey));
  const active = activeThread?.key;
  // The passage the mouse is on, and its line there, as the frame says.
  const [pointed, setPointed] = useState<{ id: string; line: Rect }>();
  const pointedThread = pointed && threads.find((t) => named(t, pointed.id));
  // The threads with agent replies this browser hasn't opened, but for the open one, which the owner is
  // reading. None without a device, which records what was seen.
  const newThreads = device && threads.filter((t) => t.key !== active && newReplies(t) > 0);
  // The threads beside the doc, held until a thread opens or closes, a comment is added or the passages
  // move, so a thread the agent resolves without replying stays until then. The lead is the new comment
  // being written or else the open thread, as in the column. Replies the owner saw count too: opening a
  // thread records them as seen a moment later. So does the owner's resolve, which closes the thread before
  // the instance has it.
  const lead = draft ? DRAFT : active;
  // How the open card opened, and on a desktop where it stays on screen from then on (heldCard.ts). A window
  // too narrow for the column lets go of it, and one wide again places it anew, without scrolling the doc.
  const [opening, setOpening] = useState<Opening>(newOpening);
  const [wasWide, setWasWide] = useState(wide);
  if (wide !== wasWide) {
    setWasWide(wide);
    setOpening(newOpening());
  }
  // The card is placed once its passage has a position, which the frame reports only later as the page opens. The
  // thread the frame last revealed has none if it couldn't find its passage.
  const [revealed, setRevealed] = useState<string>();
  const placeable = !!draft || (!!activeThread && (docAt(activeThread) === undefined || positions.has(activeThread.key) || revealed === activeThread.key));
  const [placing, setPlacing] = useState<Opening>();
  if (placeable && placing !== opening) setPlacing(opening);
  const reason = [
    lead,
    ...threads.map((t) => `${t.key}@${Math.round(positions.get(t.key)?.[0]?.top ?? -1)}:${t.comments.length}:${newReplies(t)}${t.resolved?.by === 'owner' ? ':r' : ''}`),
  ].join(' ');
  const beside = useHeldSet(() => new Set(threads.filter((t) => besideDoc(t, active, !!device)).map((t) => t.key)), reason);
  const leadAt = draft ? (positions.get(DRAFT)?.[0] ?? draft.rect) : activeThread && docAt(activeThread) !== undefined ? positions.get(activeThread.key)?.[0] : undefined;
  const besideThreads = threads.filter((t) => beside.has(t.key));
  // The comments the open card folds in the desktop column, fixed as it opens, so those added while it's
  // open show and the one answered stays. Taken on the first render with it open, before opening it marks
  // its replies seen, and kept here, not in the column, which the list replaces while the thread stays
  // open. A click on a preview's line for the replies it hides opens it with none folded (whole).
  const [fold, setFold] = useState<{ key?: string; folded: ReadonlySet<string> }>({ folded: NONE });
  const [whole, setWhole] = useState<string>();
  // The comment a reference opened its thread at, which the card shows from.
  const [foldAt, setFoldAt] = useState<{ key: string; comment: string }>();
  if (fold.key !== active) {
    const at = foldAt?.key === active ? foldAt?.comment : undefined;
    setFold({ key: active, folded: activeThread && active !== whole ? foldedComments(activeThread.comments, at) : NONE });
    if (whole !== undefined) setWhole(undefined);
    if (foldAt !== undefined) setFoldAt(undefined);
  }
  // Which messages stay in place as the folded ones show, those the owner is taken to be reading: a guess from the
  // last thing they went to or clicked in the open thread. Kept here,
  // as the thread stays open while the list replaces the column.
  const reading = useRef<Side>('first');
  const wentTo = (t: ShownThread, comment: string | undefined) => {
    reading.current = comment === undefined || comment === t.comments[0]?.key ? 'first' : 'below';
  };
  const unfold = () => {
    const show = () => setFold({ key: active, folded: NONE });
    const card = active === undefined ? null : columnCard(active);
    if (card) showHidden(card, reading.current, show);
    else show();
  };

  // What is in view of the open thread, whose card or sheet tells it (inView.ts); none while it is out of sight.
  const [inView, setInView] = useState<{ key: string; end: boolean }>();
  const inViewTold = useRef(inView);
  const latestNews = activeThread?.latestNews ?? 0n;
  const atEnd = active !== undefined && inView?.key === active && inView.end;
  if (read.key !== active) {
    // Opening a thread shows all it holds, but for what came with the thread that took a sending one's place.
    const shown = active === activeKey ? latestNews : 0n;
    setRead({ key: active, shown, quiet: shown, coming: shown });
  } else if (threadsLive && atEnd && read.coming < latestNews) setRead({ ...read, coming: latestNews });
  const newBelow = (state.threads.find((t) => t.id === activeThread?.id)?.comments ?? [])
    .filter((c) => isNews(c, reader) && c.id > read.shown)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const newBelowShown = inView?.key === active && read.quiet < latestNews && read.coming < latestNews ? newBelow.length : 0;

  // On a phone, a thread is on screen while its sheet is open, and not minimized, which hides its comments.
  const onScreen = (key: string) => (wide ? inWindow.has(key) : !draft && !minimized && key === active);
  const notices = useAgentNotices(state.threads, threadsLive, latest, onScreen, (key) => (key === active ? atEnd : onScreen(key)), reader);
  // The open thread's replies have shown up to id: the button goes, and with it the toast about them alone.
  const readTo = (id: bigint) => {
    if (id <= read.shown) return;
    setRead((r) => (r.key === active && r.shown < id ? { ...r, shown: id, quiet: latestNews } : r));
    const about = notices.toast;
    if (about && !about.doc && [...about.opened, ...about.answered, ...about.resolved].every((k) => k === active)) notices.dismiss();
  };
  const onInView = (key: string, now: InView | undefined) => {
    const was = inViewTold.current;
    // Nothing when it's the same, as the card tells it after every render: React may render again for an update that
    // changes nothing, and threads arriving one right after another would never let the page settle (Column).
    if (now ? was?.key !== key || was.end !== now.end : was?.key === key) {
      inViewTold.current = now && { key, end: now.end };
      setInView(inViewTold.current);
    }
    if (key !== active || !now) return;
    // The owner cut the scroll to them short.
    if (!now.end && !now.scrolling && read.coming > read.shown) setRead((r) => (r.key === active ? { ...r, coming: r.shown } : r));
    const shown = newBelow.findLast((c) => commentKey(c.id) === now.shown);
    if (shown) readTo(shown.id);
  };

  const highlights = useMemo(() => {
    const hs: SourceHighlight[] = [];
    for (const t of threads) {
      const seed = strokeSeed(t);
      // Where a detached thread's passage was, for its card or marker to sit at; with no such point, the
      // doc's start, for a phone's marker (the column has its top box).
      if (t.where.kind === 'detached') hs.push({ id: t.key, seed, kind: 'point', start: t.where.at ?? 0, end: t.where.at ?? 0 });
      if (t.where.kind !== 'placed') continue;
      const kind = t.key === active ? 'open' : t.resolved ? 'resolved' : 'thread';
      // Not those still sending, which have no thread to open yet.
      hs.push({ id: t.key, seed, kind, start: t.where.start, end: t.where.end, opens: opens(t), ...(t.kind === 'edit_conflict' && !t.resolved && { conflict: true }) });
    }
    // On a phone, a tap on it expands its minimized sheet.
    if (draft && draft.version === doc.number) hs.push({ id: DRAFT, seed: DRAFT, kind: 'draft', start: draft.start, end: draft.end, ...(!wide && { opens: true }) });
    return hs;
  }, [threads, active, draft, doc.number, wide]);

  // The thread opened at its passage, or the passage a link went to, which the frame reveals within its table's
  // or diagram's box. It takes the place of the change stepped to until another one is or the thread is closed,
  // for good: a later render doesn't scroll the box back to it. A passage may be opened by the page's address
  // with no thread open: it goes once a thread or a new comment opens.
  const [opened, setOpened] = useState<{ reveal: Reveal; over?: Reveal; passage?: bigint }>();
  const [lastLead, setLastLead] = useState(lead);
  if (lead !== lastLead) setLastLead(lead);
  if (active !== undefined && active !== activeKey) {
    setActive(active);
    if (opened?.reveal.id === activeKey) setOpened({ ...opened, reveal: { id: active } });
  } else if (opened && (opened.over !== frame.reveal || (opened.passage === undefined ? opened.reveal.id !== active : lead !== lastLead))) setOpened(undefined);
  // The linked passage, where the version shown has it, or the point where it was: until then, as while a file's
  // latest version is fetched, the frame isn't asked for it.
  const linkedId = opened?.passage;
  const linked = useMemo((): SourceHighlight | undefined => {
    const p = linkedId === undefined ? undefined : review.passages?.find((p) => p.id === linkedId && p.path === path);
    if (!p || p.version !== doc.number) return undefined;
    const at = { id: passageKey(p.id), seed: '' };
    if (p.state !== PlacementState.DETACHED) return { ...at, kind: 'passage', start: p.start, end: p.end };
    return p.at === undefined ? undefined : { ...at, kind: 'point', start: p.at, end: p.at };
  }, [linkedId, review.passages, path, doc.number]);
  const allHighlights = useMemo(() => (linked ? [...highlights, linked] : highlights), [highlights, linked]);
  const reveal = opened && (linkedId === undefined || linked) ? opened.reveal : frame.reveal;
  // As it is once the page scrolled to it, for a version that comes meanwhile.
  const linkedNow = useRef(linked);
  useLayoutEffect(() => {
    linkedNow.current = linked;
  }, [linked]);
  // The thread or linked passage the page scrolls to once the frame revealed it: before, one scrolled out of
  // its box is reported on the box's edge.
  const scrolling = useRef<{ key: string; passage?: boolean }>(undefined);

  // The glows sent to the frame: the history's, or a toast's thread's passage, whichever came last, so a
  // new object of one doesn't replay the other's.
  const [flash, setFlash] = useState<{ history?: Flash; sent?: Flash }>({ history: frame.flash, sent: frame.flash });
  if (frame.flash !== flash.history) setFlash({ history: frame.flash, sent: frame.flash });
  // What the frame is asked about where changes are from the view: a live version's, for the toast to say
  // where they are when none is in it, or, as the toast is tapped, those it's about, for the nearest to be
  // gone to. Not one the view had
  // before it mounted.
  const [sides, setSides] = useState<{ changed?: ChangedAt; asked?: SidesAsked }>({ changed: frame.changed });
  if (frame.changed !== sides.changed) setSides({ changed: frame.changed, asked: frame.changed });
  const goingTo = useRef<SidesAsked>(undefined);
  // The thread opened from a toast, whose passage (or, detached, the point where it was) glows once the page
  // has scrolled to it, and its new replies (or card) with it.
  // A reference to a comment sets it too, without a flash: the
  // comment glows, not the passage. Any other opening drops it.
  const noticed = useRef<{ key: string; flash?: Flash; glows: string[] }>(undefined);
  // The thread Previous or Next opened, whose passage's strokes pulse once the page has
  // scrolled to it, so the eye lands on them. Any other opening drops it. lost: the doc goes to where the
  // passage was, which is marked instead.
  const stepped = useRef<{ key: string; lost?: boolean }>(undefined);
  const [pulse, setPulse] = useState<Pulse>();
  const [lost, markLost] = useLost();
  const { glow } = notices;
  // The place last asked for: a passage whose scroll ends after another was does nothing.
  const lastPlace = useRef<Place>(undefined);
  const scrolledTo = useCallback(
    (key: string, passage = false) => {
      if (passage) {
        const to = lastPlace.current;
        if (typeof to !== 'object' || !('passage' in to) || passageKey(to.passage) !== key) return;
        const now = linkedNow.current;
        if (now?.kind === 'point') markLost(key);
        else if (now) setPulse({ id: key });
        return;
      }
      if (stepped.current?.key === key) {
        if (stepped.current.lost) markLost(key);
        else setPulse({ id: key });
        stepped.current = undefined;
      }
      const n = noticed.current;
      if (n?.key !== key) return;
      noticed.current = undefined;
      if (n.flash) setFlash((f) => ({ ...f, sent: n.flash }));
      glow(n.glows);
    },
    [glow, markLost],
  );

  // On a desktop, the comment the thread already open opened at again, brought into view by scrolling the card once
  // it is drawn with it: it may have been folded, or the card under the list. A new object per opening.
  const [shownAgain, setShownAgain] = useState<{ key: string; comment: string }>();
  const showAgain = useEffectEvent(({ key, comment }: { key: string; comment: string }) => {
    const card = columnCard(key);
    const item = card && commentItem(card, comment);
    const then = () => scrolledTo(key);
    if (item) bringIntoView(item.getBoundingClientRect().top - cardBarRoom(card), card.getBoundingClientRect().bottom, heldBox(card), then);
    else then();
  });
  useEffect(() => {
    if (shownAgain) showAgain(shownAgain);
  }, [shownAgain]);

  const framePositions = frame.onPositions;
  const onPositions = useCallback(
    (ps: HighlightPosition[], revealed?: string) => {
      // At once, for the card to be placed before the page scrolls.
      flushSync(() => {
        // An older version's are another doc's, and would move the hidden cards.
        if (latest) setPositions(new Map(ps.map((p) => [p.id, p.rects])));
        if (revealed !== undefined) setRevealed(revealed);
      });
      if (revealed !== undefined && revealed === scrolling.current?.key) {
        const { passage } = scrolling.current;
        scrolling.current = undefined;
        const rects = ps.find((p) => p.id === revealed)?.rects;
        const then = () => scrolledTo(revealed, passage);
        const card = passage ? null : columnCard(revealed);
        const to = card && rects ? passageRevealed(opening, card, rects) : undefined;
        if (to !== undefined) scrollPageTo(to, then);
        else if (rects && area.current) scrollToPassage(area.current, rects, then);
        else then();
      }
      framePositions(ps, revealed);
    },
    [framePositions, latest, scrolledTo, opening, setRevealed],
  );

  const { changedDoc } = notices;
  const onSides = useCallback(
    (asked: SidesAsked, s: Sides) => {
      const points = asked.points ?? [];
      if (asked === sides.changed) {
        // A version with a change in the view brings no toast: the change's glow shows it.
        const all = [...s.ranges, ...s.points];
        if (!all.includes('in')) changedDoc({ above: all.includes('above'), below: all.includes('below'), at: sides.changed });
        return;
      }
      if (asked !== goingTo.current) return;
      goingTo.current = undefined;
      const el = area.current;
      if (!el) return;
      // The change nearest the view, glowed once the page has scrolled to it.
      const origin = el.getBoundingClientRect().top;
      const view = uncovered();
      const away = (b: Rect) => Math.max(0, view.top - (origin + b.top + b.height), origin + b.top - view.bottom);
      // The changed words glow, as they did on arriving, and the block where text was only removed.
      const targets = [...asked.ranges.map((r) => ({ ranges: [], words: [r] })), ...points.map((p) => ({ ranges: [], points: [p] }))].flatMap((glow: Flash, i) => {
        const box = s.boxes[i];
        return box ? [{ glow, box }] : [];
      });
      const nearest = targets.reduce<(typeof targets)[number] | undefined>((a, t) => (!a || away(t.box) < away(a.box) ? t : a), undefined);
      if (nearest) scrollToPassage(el, [nearest.box], () => setFlash((f) => ({ ...f, sent: nearest.glow })));
    },
    [changedDoc, sides.changed],
  );

  // The thread a click on its passage opened on a desktop, whose reply box takes the focus. A new object per
  // click, so a click on the thread already open focuses it again. Dropped once its card takes it, so that
  // no other opening, nor the column drawn anew, focuses the box.
  const [replyFocus, setReplyFocus] = useState<{ key: string; card?: boolean; show?: boolean }>();
  // The card a desktop's Close or Escape closed, which then takes the focus, as a preview, so the keyboard
  // keeps its place. A new object per close; dropped as a thread opens.
  const [closedFocus, setClosedFocus] = useState<{ key: string }>();
  const [panels] = useState<ShownPanels>(() => new Set());

  // Closes the new comment being written, whose text stays a draft.
  const closeDraft = () => {
    setDraft(undefined);
    drafts.redraw();
  };

  // On a phone, where the thread's sheet starts: at the comment a reference led to, at the first reply the
  // owner hadn't seen as it opened, or at its top. A new object per opening, so the same thread opened again
  // starts anew.
  const [sheetStart, setSheetStart] = useState<{ comment?: string }>({});

  // Whether opening t at a comment only scrolls its card.
  const showsAgain = (t: ShownThread) => wide && t.key === active;

  // Opens the thread, and brings its passage into view, or a new comment not sent in its composer. On a
  // phone, its sheet opens minimized when asked, and where it was when kept, as for a tap on the open
  // thread's own marker. It opens at the open height, but from Previous or Next on a sheet, which keep
  // full screen, and when kept. A step with no sheet, as after a Resolve, doesn't.
  // at: the comment a reference or a toast led to, where the card or the sheet starts, kept or not; a desktop's thread
  // already open scrolls its card to it, the doc left where it is. record: false where the history has the opening already, or takes
  // it from the caller.
  const open = (t: ShownThread | undefined, minimize = false, stepping = false, keepSheet = false, at?: string, record = true) => {
    if (!keepSheet && !(stepping && (activeThread || draft))) setFull(false);
    // A step keeps how the sheet rests, the edit's minimizing included.
    if (!stepping) setMinimizedBy(undefined);
    setClosedFocus(undefined);
    noticed.current = undefined;
    stepped.current = undefined;
    scrolling.current = undefined;
    goesOnceClosed.current = undefined;
    if (t?.draft === 'comment') {
      setMinimized(minimize);
      return reopenDraft(t, stepping);
    }
    // Taken before opening it marks them seen.
    const start = at ?? t?.comments.find((c) => c.isNew)?.key;
    if (!keepSheet || at) setSheetStart({ comment: start });
    if (t && t.key !== active) setOpening(newOpening({ goes: docAt(t) !== undefined, comment: start }));
    if (t && (at !== undefined || t.key !== active)) wentTo(t, start);
    markSeen(activeThread);
    markSeen(t);
    setActive(t?.key);
    setMinimized(minimize);
    closeDraft();
    if (record) onThread?.(t?.id === undefined ? undefined : { thread: t.id });
    if (!t) return;
    if (at !== undefined && showsAgain(t)) return setShownAgain({ key: t.key, comment: at });
    if (docAt(t) === undefined) return;
    scrolling.current = { key: t.key };
    setOpened({ reveal: { id: t.key }, over: frame.reveal });
  };

  // The heading a comment's link went to, until a link in the doc or to it by its name goes elsewhere.
  const [linkedTo, setLinkedTo] = useState<{ anchor: Anchor; over?: Anchor }>();
  const anchor = linkedTo && linkedTo.over === frame.anchor ? linkedTo.anchor : frame.anchor;
  const showPlace = (to: Place) => {
    if (to !== 'thread') {
      if ('fragment' in to) return setLinkedTo({ anchor: to, over: frame.anchor });
      const key = passageKey(to.passage);
      scrolling.current = { key, passage: true };
      return setOpened({ reveal: { id: key }, over: frame.reveal, passage: to.passage });
    }
    if (!activeThread || docAt(activeThread) === undefined) return;
    stepped.current = { key: activeThread.key, lost: activeThread.where.kind === 'detached' };
    scrolling.current = { key: activeThread.key };
    setOpened({ reveal: { id: activeThread.key }, over: frame.reveal });
  };
  // Takes the doc to a place in it, with a phone's sheet left as it is, but for one at full screen, which goes to its
  // open height to show the doc.
  const goToPlace = (to: Place) => {
    lastPlace.current = to;
    if (!wide) {
      if (!minimized) setFull(false);
      const field = document.activeElement;
      if (field instanceof HTMLElement && field.closest('.sheet') && typing(field)) field.blur();
      if (keyboard === 'page') {
        goesOnceClosed.current = to;
        return;
      }
    }
    showPlace(to);
  };
  // To the open thread's passage, which pulses, or to where a detached one's was, which is marked. Nothing for a
  // thread nowhere in the version shown.
  const goToPassage = () => {
    // On a phone, a thread's sheet takes the place of the list's.
    if (!latest || (wide && listOpen) || versions || !activeThread || docAt(activeThread) === undefined) return;
    goToPlace('thread');
  };
  // The on-screen keyboard leaves the open sheet nearly all that Safari shows of the window, with no room above it
  // for the place, so the doc goes there once it closed.
  const goesOnceClosed = useRef<Place>(undefined);
  const keyboardClosed = useEffectEvent(() => {
    const to = goesOnceClosed.current;
    goesOnceClosed.current = undefined;
    if (to) showPlace(to);
  });
  useEffect(() => {
    if (keyboard !== 'page') keyboardClosed();
  }, [keyboard]);

  // Puts the caret in the open thread's reply box and scrolls its card to it. Returns whether the thread has one.
  const replyInCard = () => {
    if (!wide || !latest || listOpen || versions || active === undefined) return false;
    if (!columnCard(active)?.querySelector('.reply:not([hidden])')) return false;
    setReplyFocus({ key: active, show: true });
    reading.current = 'below';
    return true;
  };

  // Scrolls the open thread's card to its first comment.
  const toFirstComment = () => {
    const card = active === undefined ? null : columnCard(active);
    const box = card && heldBox(card);
    if (box) heldToStart(box);
    reading.current = 'first';
  };

  // Scrolls the open thread to the first reply that hasn't shown, which glows then, out from what covers it, a sheet
  // at the height it has. Returns whether there is one.
  const toNewReplies = () => {
    const first = newBelow[0] && commentKey(newBelow[0].id);
    if (active === undefined || !first) return false;
    flushSync(() => {
      setListOpen(false);
      versions?.close();
      rest(false);
    });
    const card = document.querySelector<HTMLElement>(`:is(.threads-column, .sheet) article[data-thread="${CSS.escape(active)}"]`);
    const item = card && commentItem(card, first);
    if (!card || !item) return false;
    if (activeThread) wentTo(activeThread, first);
    const box = card.closest<HTMLElement>('.sheet') ?? heldBox(card);
    bringIntoView(item.getBoundingClientRect().top - cardBarRoom(card), card.getBoundingClientRect().bottom, box, () => glow([first]));
    return true;
  };

  // Previous and Next, and their keys, which pulse the passage. On a phone they keep the sheet
  // minimized, or at full screen.
  const step = (t: ShownThread, minimize = minimized && !!(activeThread || draft)) => {
    open(t, minimize, true);
    if (t.where.kind === 'placed' && t.draft !== 'comment') stepped.current = { key: t.key };
  };

  const highlightClicked = (id: string) => {
    if (!latest) return;
    if (id === DRAFT) {
      if (!draft) return;
      versions?.close();
      rest(false);
      return;
    }
    const t = threads.find((t) => named(t, id));
    if (!t) return;
    setListOpen(false);
    versions?.close();
    const again = t.key === active;
    open(t, false, false, again);
    // Opened from its passage, a thread is read from its start, whatever is new in it.
    if (!again) reading.current = 'first';
    // Not on a phone, where the keyboard would open over the sheet. A card as it opens shows from its start.
    if (!wide) return;
    if (again) reading.current = 'below';
    setReplyFocus({ key: t.key, show: again });
  };

  // The selection commented on, scrolled to on a phone once the draft's sheet is drawn over the doc and the
  // room below the doc is its height: before that, a scroll to the doc's end stops short of it. A draft
  // Previous or Next opened is scrolled to on a desktop too, and pulses once scrolled to, as a thread's
  // passage does.
  const draftScroll = useRef<{ rect: Rect; pulse: boolean }>(undefined);
  useLayoutEffect(() => {
    const s = draftScroll.current;
    if (!s || sheetHeight !== measured.current) return;
    draftScroll.current = undefined;
    if (area.current) scrollToPassage(area.current, [s.rect], s.pulse ? () => setPulse({ id: DRAFT }) : undefined);
  }, [draft, sheetHeight]);

  // Keys a phone's new comment sheet, a fresh one for each but a step's, which keeps how it rests: a
  // minimized one reused would slide up, and the scroll to the passage would measure it on its way.
  const [composed, setComposed] = useState(0);

  // Writes the new comment in the composer, in the place of the one being written, which stays a draft.
  const compose = (d: Draft) => {
    if (!d.stepped) setComposed((n) => n + 1);
    setDraft(d);
    setOpening(newOpening({ goes: d.stepped && !!d.rect }));
    drafts.redraw();
    markSeen(activeThread);
    setActive(undefined);
    onThread?.();
    setListOpen(false);
    versions?.close();
    if (!d.rect) return;
    if (!wide || d.stepped) draftScroll.current = { rect: d.rect, pulse: !!d.stepped };
  };
  // A new comment names the latest version, so it takes a selection made in its source only: one made
  // before a version arrived is a range of the version gone.
  const onDoc = (selection: DocSelection) => selection.source === doc.content;
  const commentOn = (selection: DocSelection) => {
    if (!onDoc(selection)) return;
    if (pastBound(selection.quote, quoteBound)) {
      setRefused((r) => ({ selection, times: r && sameRange(r.selection, selection) ? r.times + 1 : 1 }));
      return;
    }
    compose({ id: crypto.randomUUID(), version: doc.number, start: selection.start, end: selection.end, quote: selection.quote, rect: selection.rect });
    rest(false);
    setFull(false);
    setSelection(null);
    // The draft's highlight replaces the selection's strokes rather than drawing over them.
    setCollapse({});
  };
  const startComment = () => {
    if (selection) commentOn(selection);
  };
  // The thread of a new comment not sent, whose key is its draft's id after a letter (unsentKey).
  const reopenDraft = (t: ShownThread, stepped: boolean) => {
    const id = t.key.slice(1);
    const d = drafts.comment(id);
    if (!d) return;
    compose({ id, ...d.anchor, rect: positions.get(t.key)?.[0], text: d.text, stepped });
  };

  const anchorOf = ({ version, start, end, quote }: Draft) => ({ version, start, end, quote });
  const post = (text: string) => {
    if (!commands || !draft) return;
    const d = draft;
    commands.createThread(anchorOf(d), text).catch((err: unknown) => {
      if (!notKept(err)) return;
      drafts.setComment(d.id, anchorOf(d), text);
      setDraft((cur) => cur ?? { ...d, text, notKept: notSent(err) });
      drafts.redraw();
    });
    drafts.removeComment(d.id);
    setDraft(undefined);
  };
  const discard = () => {
    if (draft) drafts.removeComment(draft.id);
    setDraft(undefined);
  };
  const onDraftText = (text: string) => {
    if (draft) drafts.setComment(draft.id, anchorOf(draft), text);
  };

  // Opens the thread of the preview link is in, with link where it is on screen, and without going to its passage, as
  // the doc goes where the link leads.
  const openAtLink = (t: ShownThread, link: Element) =>
    flushSync(() => {
      open(t);
      wentTo(t, link.closest<HTMLElement>('li.comment')?.dataset.key);
      setOpening(newOpening({ link: { el: link, top: link.getBoundingClientRect().top } }));
      scrolling.current = undefined;
      setOpened(undefined);
    });
  // Follows a comment's link to a place in a doc: in the file shown, with the link's thread in place, or on
  // another, which the page moves to.
  const followToPlace = (to: PassageTarget | { fragment: string }, link: Element) => {
    if ('passage' in to && to.file !== path) {
      onOtherFile?.(to.file, to);
      return;
    }
    const key = link.closest<HTMLElement>('.threads-column article[data-thread]')?.dataset.thread;
    const t = key === active ? undefined : threads.find((t) => t.key === key);
    if (t) openAtLink(t, link);
    // A passage gone with no point has nowhere to go, nor will it once its text is back.
    if ('passage' in to && !hasPlace(review, to.passage)) return;
    goToPlace(to);
  };

  const resolve = commands?.resolve;
  const reopen = commands?.reopen;
  const actions: ThreadActions = {
    onReply: (t, text) => {
      markSeen(t, true);
      if (t.key === active) readTo(latestNews);
      if (!commands || t.id === undefined) return Promise.resolve();
      return commands.reply(t.id, text).catch((err: unknown) => {
        if (notKept(err)) throw err;
      });
    },
    onResolve:
      resolve &&
      ((t) => {
        if (t.id !== undefined) resolve(t.id).catch((err: unknown) => console.error('resolving failed', err));
        markSeen(t);
        setActive(undefined);
        onThread?.();
      }),
    onReopen:
      reopen &&
      ((t) => {
        if (t.id !== undefined) reopen(t.id).catch((err: unknown) => console.error('reopening failed', err));
      }),
    links: {
      docPath: state.docPath,
      file: path,
      onLink,
      target: refTarget,
      passage: passageTarget,
      onRef: (to) => (to.file === path ? openTarget(to, true) : onOtherFile?.(to.file, to)),
      onMissing: onRefMissing,
      onPlace: followToPlace,
    },
    drafts: readOnly ? undefined : drafts.replies,
    onShowInDoc:
      onShowInDoc &&
      ((t) => {
        const at = docAt(t);
        if (at === undefined) return;
        onShowInDoc(t.version, { start: at, end: t.where.kind === 'placed' ? t.where.end : at });
        // On a phone the doc is behind the sheet, which stays at hand.
        if (!wide) rest(true);
      }),
  };

  const openList = (tab: ListTab) => {
    // On a phone its sheet takes the place of the thread's or the new comment's, which leave the bottom bar's
    // Threads showing.
    if (!wide && (activeThread || draft)) open(undefined);
    setListTab((l) => ({ tab, n: l.n + 1 }));
    setListOpen(true);
  };

  // The thread the toast is about, or the list of them on the tab they are in; a toast about the doc alone
  // goes to the change nearest the view.
  const openNoticed = () => {
    const toast = notices.toast;
    if (!toast) return;
    notices.dismiss();
    const commented = toast.opened.length + toast.answered.length > 0;
    const keys = [...new Set([...toast.opened, ...toast.answered, ...toast.resolved])];
    if (keys.length === 0) {
      if (!toast.doc) return;
      // Versions that came after the toast's, without joining it, may have moved its changes.
      const ask = changesIn(toast.doc.at, frame.source);
      goingTo.current = ask;
      setSides((s) => ({ ...s, asked: ask }));
      return;
    }
    if (keys.length === 1 && commented && keys[0] === active && toNewReplies()) return;
    versions?.close();
    if (keys.length === 1) {
      setListOpen(false);
      const t = threads.find((t) => t.key === keys[0]);
      // Taken before opening it marks them seen. A resolve with no new reply glows the card.
      const fresh = t?.key === active ? newBelow.map((c) => commentKey(c.id)) : (t?.comments.filter((c) => c.isNew).map((c) => c.key) ?? []);
      const replies = commented ? fresh : [];
      const glows = replies.length ? replies : t ? [t.key] : [];
      open(t, false, false, false, replies[0]);
      const passage = t && passageGlow(t);
      if (t && (passage || (replies.length > 0 && showsAgain(t)))) noticed.current = { key: t.key, flash: passage, glows };
      // Nowhere in the version shown: no scroll to wait for.
      else glow(glows);
      return;
    }
    open(undefined);
    openList(!commented ? 'resolved' : newThreads ? 'new' : 'open');
  };

  // The thread the page's link or a reference in a comment leads to, opened as the list opens one; a new
  // comment being written stays a draft, as for a toast. keep: a reference to the thread already open
  // leaves it where it is, as a tap on its own marker does. A comment's thread opens at the comment, which
  // shows unfolded, is brought into view once the passage is, and glows as a new reply does. record: false
  // for the page's own URL, whose entry is there.
  const openTarget = (to: RefTarget, keep = false, record = true) => {
    const t = threads.find((t) => t.id === to.thread);
    if (!t) return false;
    setListOpen(false);
    versions?.close();
    const kept = keep && t.key === active;
    const at = to.comment === undefined ? -1 : t.comments.findIndex((c) => c.key === commentKey(to.comment!));
    const comment = t.comments[at]?.key;
    if (comment !== undefined && kept) setFold((f) => ({ ...f, folded: foldedBefore(f.folded, t.comments, comment) }));
    else if (comment !== undefined) setFoldAt({ key: t.key, comment });
    open(t, false, false, kept, comment, false);
    if (record) onThread?.({ thread: to.thread, comment: comment === undefined ? undefined : to.comment });
    if (comment === undefined) return true;
    // Nowhere in the version shown: no scroll to wait for.
    if (docAt(t) === undefined && !showsAgain(t)) glow([comment]);
    else noticed.current = { key: t.key, glows: [comment] };
    return true;
  };
  // A link's thread opens as a reference does, and its passage as a comment's link to it. Back and Forward open
  // their thread as its card does, and only one still shown: a thread resolved and read opens nothing.
  const openRequested = useEffectEvent(({ back, target, passage }: ThreadRequest) => {
    if (!back && passage !== undefined) {
      const to = passageTarget(passage);
      if (!to || to.file !== path) return false;
      if (hasPlace(review, passage)) goToPlace(to);
      return true;
    }
    if (!back) return !!target && openTarget(target, false, false);
    const t = threads.find((t) => t.id === target?.thread);
    if (t && besideDoc(t, undefined, !!device)) {
      setListOpen(false);
      versions?.close();
      open(t, false, false, t.key === active, undefined, false);
    } else if (activeThread) open(undefined, false, false, false, undefined, false);
    return true;
  });
  // The URL asks once, as an event would, and onRequestDone tells it it's done. Closing needs no version.
  useEffect(() => {
    if (!request || (!latest && (request.target || request.passage !== undefined))) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    onRequestDone?.(openRequested(request));
  }, [request, latest, onRequestDone]);

  const closeRequested = useEffectEvent(() => {
    if (activeThread) open(undefined);
  });
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (closeThread) closeRequested();
  }, [closeThread]);

  // The owner edits a block of the latest version, rendered or as its source, where the instance takes edits.
  const editable = latest && !readOnly && !!commands?.editDoc && !!state.takesEdits;
  // The edit draft is the shared doc's.
  const editor = useDocEditor({ doc, view: frame.view, on: editable, commands: readOnly ? undefined : commands, ended, getVersion, kept: file ? undefined : drafts.edit });
  const openEdit = useEffectEvent((offset: number) => editor.open(offset));
  // Blocks open on the doc alone: not over its changes, whose controls the navigator is.
  const opensBlocks = editable && !navigator && editor.opens;
  const margin = useMarginButtons(opensBlocks, doc.content, editor.field?.key);
  const openBlock = (offset: number) => {
    if (opensBlocks) editor.open(offset);
  };
  const addAt = (offset: number) => {
    if (opensBlocks) editor.add(offset, 'before');
  };
  // Save pressed in a phone's edit bar, for the frame, which holds the text; each new object asks once.
  const [saveAsked, setSaveAsked] = useState<object>();
  const [preview, setPreview] = useEditPreview();
  // A phone's tap options beside Comment: the block holding the tapped sentence opens, or new text after it.
  const tapOptions = (s: DocSelection): TapOptions => {
    const block = blockAt(doc.content, s.start);
    // The sheet the tap minimized, to offer these, is the edit's to bring back.
    const opening = () => {
      setMinimizedBy((by) => by && 'edit');
      setSelection(null);
    };
    return {
      block: 'kind' in block ? block.kind : undefined,
      onEdit: () => {
        editor.open(s.start);
        opening();
      },
      onAddAfter: () => {
        editor.add(s.start, 'after');
        opening();
      },
    };
  };
  const editAsked = useRef<EditAt>(undefined);
  useEffect(() => {
    if (!editAt || editAsked.current === editAt) return;
    editAsked.current = editAt;
    openEdit(editAt.offset);
  }, [editAt]);
  // A save sent to the agent as a conflict thread shows that thread once it's there.
  const conflictShown = useRef<bigint>(undefined);
  const showConflict = useEffectEvent((id: bigint) => {
    const t = threads.find((t) => t.id === id);
    if (!t) return;
    conflictShown.current = id;
    setListOpen(false);
    versions?.close();
    open(t);
  });
  const sentTo = editor.sentTo;
  useEffect(() => {
    if (sentTo !== undefined && conflictShown.current !== sentTo) showConflict(sentTo);
  }, [sentTo, threads]);
  // Settling a conflict thread by hand from its card, on its passage in the latest version; each way closes
  // the card, as Resolve does.
  // The texts the page settles t with: those it settles it with already, or t's own over its passage now.
  const { settling } = editor;
  // A settling edit that conflicted again goes back to the owner: its card or sheet opens again, closed as
  // it was by the settle. Undefined while saving, so each one opens it.
  const againOn = settling?.again ? settling.thread : undefined;
  const againShown = useRef<bigint>(undefined);
  useEffect(() => {
    if (againOn !== undefined && againShown.current !== againOn) showConflict(againOn);
    againShown.current = againOn;
  }, [againOn]);
  const conflictOpen = (t: ShownThread): ConflictOpen | undefined => {
    if (t.id === undefined) return undefined;
    if (settling?.thread === t.id) return settling;
    if (!t.conflict || t.where.kind !== 'placed' || !t.now) return undefined;
    return { thread: t.id, started: t.conflict.base, mine: t.conflict.mine, current: { version: t.now.version, range: { start: t.where.start, end: t.where.end }, text: t.now.text } };
  };
  const conflicts: ConflictActions | undefined = editable
    ? {
        shown: (t) =>
          settling && settling.thread === t.id
            ? { mine: settling.mine, started: settling.started, now: settling.current, merging: settling.merging, again: settling.again }
            : undefined,
        canSettle: (t) => editor.canSettle && !!conflictOpen(t),
        settle: (t, how) => {
          const c = conflictOpen(t);
          if (c && editor.canSettle) editor.settle(c, how);
          // Taking theirs only resolves it, which needs no passage.
          else if (how === 'takeTheirs') actions.onResolve?.(t);
          else return;
          if (how !== 'mergeByHand') open(undefined);
        },
        onType: editor.onDraft,
        onSave: (text) => {
          editor.onSave(text);
          open(undefined);
        },
        onBack: editor.onCancel,
      }
    : undefined;
  // The guests' comments that wait for the owner, on every file of the review.
  const sendsGuests = !readOnly && !reader.guest && !!commands?.sendGuestComments;
  const waitingGuests = sendsGuests ? waitingThreads([{ ...(path !== undefined && { path }), threads }, ...elsewhere]) : [];
  const waitingCount = waitingGuests.reduce((n, t) => n + t.comments.length, 0);
  const [previewsGuests, setPreviewsGuests] = useState(false);
  // Nothing is said of a review where none ever waited.
  const [guestsWaited, setGuestsWaited] = useState(false);
  if (waitingCount > 0 && !guestsWaited) setGuestsWaited(true);
  const threadActions: ThreadActions = { ...actions, conflicts, onSendToAgent: sendsGuests ? (id) => sendGuests([id]) : undefined };

  const steps = stepOrder(threads, draft && writingThread(draft, doc.number), active);
  // None without a device, which records what was seen.
  const unread: UnreadSteps = device ? unreadSteps(steps, beside) : { count: 0 };
  // The stepper's next or previous thread, stepped to for its reply to be read: a minimized sheet comes up to its
  // open height, whatever minimized it and from where.
  const stepUnread = (to: 'next' | 'previous') => {
    const t = to === 'next' ? unread.next : unread.previous;
    if (!t) return;
    setListOpen(false);
    versions?.close();
    if (minimized) setFull(false);
    setMinimizedBy(undefined);
    step(t, false);
  };
  const telling = useTellAgent(state, readOnly ? undefined : commands);
  const agentName = useAgentName();
  const threadsButton = useRef<HTMLButtonElement>(null);
  const tell = () => {
    telling.tell();
    // The button goes, and with it the focus.
    threadsButton.current?.focus();
  };
  const tellButton = telling.edits > 0 && <TellAgentButton edits={telling.edits} phone={!wide} onTell={tell} />;
  const stepper = unread.count > 0 && <UnreadStepper count={unread.count} onStep={stepUnread} />;
  // Where the focus goes from the strip as it goes: the list under it, or else Threads.
  const leaveStrip = () => (document.querySelector<HTMLElement>('.thread-list [role="tab"][aria-selected="true"]') ?? threadsButton.current)?.focus();
  const strip = waitingCount > 0 && <GuestStrip count={waitingCount} onReview={() => setPreviewsGuests(true)} onGone={leaveStrip} />;
  const sendPicked = (comments: bigint[]) => {
    flushSync(() => {
      setPreviewsGuests(false);
      sendGuests(comments);
    });
    // The strip's button, which the preview gives the focus back to, may have gone.
    if (document.activeElement === document.body) leaveStrip();
  };

  // The shortcut's thread: the next or previous in the doc's order, or with none open the first or the
  // last, or the stepper's, leaving a new comment being written a draft. Not while the list or the versions
  // cover the threads.
  const stepTo = ({ to, unread }: Step) => {
    if (!latest || listOpen || versions) return;
    if (unread) return stepUnread(to);
    const { order, at } = steps;
    const t = at < 0 ? (to === 'next' ? order[0] : order.at(-1)) : order[at + (to === 'next' ? 1 : -1)];
    if (t) step(t);
  };
  const keyPressed = useEffectEvent((e: KeyboardEvent) => {
    const shortcut = stepShortcut(e);
    if (e.defaultPrevented || inField(e.target)) return;
    if (shortcut) stepTo(shortcut);
    else if (isPassageShortcut(e)) goToPassage();
    else if (isReplyShortcut(e)) {
      // Or the key is typed in the box.
      if (replyInCard()) e.preventDefault();
    } else if (isEditShortcut(e) && opensBlocks && selection && onDoc(selection)) {
      // Or the key is typed in the field it opens.
      e.preventDefault();
      openBlock(selectionStart(doc.content, selection));
    }
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyPressed(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The shortcut's selection may not have rendered yet, so it isn't gated on the selection shown. On a
  // desktop a new comment being written doesn't hold it back: commenting leaves that one a draft. A phone's
  // new comment sheet covers the doc's selection, which it comments on only while minimized.
  const commentable = latest && !readOnly && (wide || !draft || minimized);
  const commentButton = commentable && selection && onDoc(selection);
  // The range last selected in the doc. On a phone, a new one minimizes the sheet, a thread's or a new
  // comment's, leaving the doc around the selection and its Comment showing; the same one, moved by a scroll,
  // doesn't, nor one in the sheet, which isn't the doc's.
  const selected = useRef<string>(undefined);
  const onSelection = (s: DocSelection | null) => {
    setSelection(s);
    // A selection made again later shows its note without the shake, as any new one.
    if (!s || !refused || !sameRange(refused.selection, s)) setRefused(undefined);
    const range = s ? `${s.start}-${s.end}` : undefined;
    if (range !== undefined && range !== selected.current && !wide && latest && !readOnly && (activeThread || draft) && !versions) {
      if (!minimized) setMinimizedBy('selection');
      setMinimized(true);
    }
    // A selection dropped takes no edit, so the sheet stays as it left it.
    if (!s) setMinimizedBy((by) => (by === 'selection' ? undefined : by));
    selected.current = range;
  };
  // A thread's sheet, or a new comment's, sits on the bottom bar at every height, so Threads and the Unread
  // stepper stay at hand.
  const sheeted = !!draft || !!activeThread;
  // The list's sheet covers the bottom bar, but for an open edit's, which it sits on and minimizes to as a
  // thread's does.
  const listSheet = !wide && !sheeted && listOpen;
  const listOnEdit = listSheet && editable && !!editor.field;
  // While the sheet is open its actions are in the bar, but while an edit is typed in the doc.
  const typingEdit = !wide && !!editor.field && keyboard === 'doc';
  // An open sheet minimizes as the owner starts typing in an edit, and comes back once the edit closes.
  const [wasTypingEdit, setWasTypingEdit] = useState(false);
  if (typingEdit !== wasTypingEdit) {
    setWasTypingEdit(typingEdit);
    if (typingEdit && (sheeted || listOnEdit) && !minimized) {
      setMinimized(true);
      setMinimizedBy('edit');
    }
  }
  if (minimizedBy === 'edit' && !editor.field && !editor.asking) rest(false);
  // The list rests minimized only on an edit, so the next one finds it whole.
  else if (minimized && listSheet && !listOnEdit) rest(false);
  const actionsInBar = !wide && latest && sheeted && !minimized && !typingEdit;
  // While an edit is typed in, on the edit's bar: under it, the sheet would cover its Cancel and Save.
  const overBar = listOnEdit || (sheeted && (!keyboard || actionsInBar || typingEdit));
  const [actionsSlot, setActionsSlot] = useState<HTMLSpanElement | null>(null);
  const actionsIn = actionsInBar ? actionsSlot : null;
  const [barHeight, measureBar] = useHeight();
  const barRef = useCallback(
    (el: HTMLElement | null) => {
      if (!el) return;
      const unmeasure = measureBar(el);
      const lower = liftOverKeyboard(el);
      return () => {
        unmeasure?.();
        lower();
      };
    },
    [measureBar],
  );
  // For the room below the doc.
  const barRoom = barHeight === undefined ? undefined : ({ '--bottom-bar-height': `${barHeight}px` } as CSSProperties);
  const openCount = everywhere.filter((t) => !t.resolved).length;
  // A thread on another file opened from the list, which moves there.
  const openElsewhere = (t: ShownThread, file: string | undefined) => {
    setListOpen(false);
    if (t.id !== undefined) onOtherFile?.(file, { thread: t.id, ...(file !== undefined && { file }) });
  };
  // On a desktop the versions take the column's place, over the threads or their list.
  const sidebar = wide && versions;
  const listing = listOpen && !sidebar;
  const toggleListing = () => {
    versions?.close();
    if (listing) setListOpen(false);
    else openList('open');
  };
  // On a desktop, Escape takes the list back to the doc, as Threads pressed again does.
  const listShown = wide && listing;
  useEffect(() => {
    if (!listShown) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Taken, so it doesn't also close the card the list covers.
      e.preventDefault();
      setListOpen(false);
      threadsButton.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [listShown]);

  // A thread closes only where it shows: on a desktop, not under the versions or the list, nor on an older
  // version, where the column is hidden.
  const cardShown = !wide || (latest && !sidebar && !listing);
  // On a desktop, nothing outside the card closes it while the owner merges an edit conflict by hand, which
  // its Back and Save end.
  const mergingByHand = activeThread?.id !== undefined && settling?.thread === activeThread.id && settling.merging !== undefined;
  // Lets go of the open thread, where it is in the doc. Of a new comment, only a phone's minimized sheet
  // closes, its text a draft.
  const docClicked = () => {
    if (draft ? !wide && minimized : activeThread && cardShown && !(wide && mergingByHand)) open(undefined);
  };
  // On a desktop, the open card's Close and Escape, which leave the focus on it, a preview now.
  const closesOnDesktop = wide && !!activeThread && cardShown && !mergingByHand;
  const closeCard = () => {
    if (!closesOnDesktop) return;
    const key = activeThread.key;
    open(undefined);
    setClosedFocus({ key });
  };
  useClickOutside(closesOnDesktop, () => open(undefined));
  // After what takes Escape before it: on the page, those captured on the window or that mark it handled;
  // in the doc, the frame's own and onEscape's others.
  const escaped = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) closeCard();
  });
  useEffect(() => {
    if (!closesOnDesktop) return;
    const onKey = (e: KeyboardEvent) => escaped(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closesOnDesktop]);

  // The thread the mouse is on, on its passage or on its card, but for the open one, and since when. Nothing with
  // something else in the column's place.
  const hovers = wide && cardShown;
  const { card: onCard, off: offCard } = useCardUnderMouse(hovers);
  const onPointed = (over: boolean, at?: { id: string; line: Rect }) => {
    if (over) offCard();
    setPointed(at);
  };
  const onPassage = hovers ? pointedThread : undefined;
  const under = onPassage ?? (hovers ? threads.find((t) => t.key === onCard && beside.has(t.key)) : undefined);
  const hovered = under?.key === active ? undefined : under;
  const hoveredBy = hovered && `${onPassage ? 'passage' : 'card'} ${hovered.key}`;
  const marked = useRested(hoveredBy, STEP_DELAY) ? hovered : undefined;
  const rested = useRested(hoveredBy, HOVER_DELAY) ? hovered : undefined;
  // With a thread open or a new comment being written, the column stays as it is, so a thread with no card in sight
  // shows by its passage.
  const outOfSight = lead !== undefined && !!onPassage && !!pointed && !inWindow.has(pointed.id);
  const labelled = outOfSight && rested ? positions.get(pointed.id) : undefined;
  // With nothing pinned, the column makes room for it instead (pointOfInterest.ts).
  const restedAt = onPassage && rested && beside.has(rested.key) ? positions.get(rested.key)?.[0] : undefined;
  const restedOn = restedAt && { key: rested!.key, top: restedAt.top, hidden: !inWindow.has(rested!.key) };
  const interest = usePointOfInterest(area, wide && latest, lead === undefined ? undefined : { top: leadAt?.top }, reason, restedOn);

  // The new comment being written, with the text its composer starts with when drawn again, as once the
  // list took the column's place.
  const composing = draft && { ...draft, text: drafts.comment(draft.id)?.text ?? draft.text };

  // On a phone, the badge of the thread's marker is the mark.
  const lostRect = lost && latest && (wide || !beside.has(lost.id)) ? positions.get(lost.id)?.[0] : undefined;

  // On a phone, Back closes the preview of the guests' comments, the versions, the new comment's sheet or the list
  // first, as their Close does; a thread's sheet is an entry of the history (threadHistory.ts). Those but the
  // preview and the versions are hidden on an older version.
  const previewing = previewsGuests && sendsGuests;
  useBackCloses(!wide && (previewing || !!versions || (latest && (!!draft || (!activeThread && listOpen)))), () => {
    if (previewing) setPreviewsGuests(false);
    else if (versions) versions.close();
    else if (draft) closeDraft();
    else setListOpen(false);
  });

  return (
    <>
      <Undelivered items={undelivered} ended={ended} onDismiss={(u) => device?.dismissUndelivered(u)} />
      <span role="status" className="visually-hidden">
        {telling.told > 0 && `Told ${theAgent(agentName)} about ${telling.told === 1 ? '1 edit' : `${telling.told} edits`}.`}
      </span>
      <span role="status" className="visually-hidden">
        {lost && 'The passage was removed. The doc is at the place where it was.'}
      </span>
      <span role="status" className="visually-hidden">
        {guestsWaited && (waitingCount > 0 ? `${guestComments(waitingCount)} ${areWaiting(waitingCount)}.` : 'No guest comments are waiting for you.')}
      </span>
      <div
        ref={body}
        className={`review-body${wide ? ' wide' : ' narrow'}`}
        style={wide ? undefined : ({ ...barRoom, paddingBottom: sheetHeight ? Math.max(sheetHeight, kept) : undefined, '--kept-room': kept ? `${kept}px` : undefined } as CSSProperties)}
      >
        {wide && navigator && <HeaderNavigator>{navigator}</HeaderNavigator>}
        {/* In the review bar, after the view switch. */}
        {wide && latest && (
          <HeaderThreads>
            {tellButton}
            <button ref={threadsButton} type="button" className="small threads-button" aria-pressed={listing} onClick={toggleListing}>
              Threads <Count n={openCount} glow={resolvedGlow} />
            </button>
            {stepper}
          </HeaderThreads>
        )}
        {/* A click beside the frame, in the room for a phone's markers, is one on the doc. On a desktop the
            page's clicks outside the card take it (useClickOutside). */}
        <div className="doc-area" ref={setArea} onClick={(e) => !wide && e.target === e.currentTarget && e.detail === 1 && docClicked()}>
          <DocFrame
            source={frame.source}
            view={frame.view}
            highlights={latest ? allHighlights : frame.highlights}
            changes={frame.changes}
            flash={flash.sent}
            pulse={pulse}
            outline={marked?.key}
            reveal={reveal}
            select={latest ? select : undefined}
            bounds={bounds}
            onBounds={onBounds}
            sides={sides.asked}
            onSides={onSides}
            collapse={collapse}
            onSelection={onSelection}
            onLink={onLink}
            anchor={anchor}
            onHighlightClick={highlightClicked}
            onDocClick={docClicked}
            tapSelects={wide ? 'word' : commentable && !activeThread && !draft ? 'sentence' : 'nothing'}
            onPositions={onPositions}
            onEscape={() => {
              if (hidePanels(panels)) return;
              if (listShown) setListOpen(false);
              else if (versions) versions.close();
              else closeCard();
            }}
            onComment={commentable ? commentOn : undefined}
            onStep={stepTo}
            onGoToPassage={goToPassage}
            onReply={replyInCard}
            onBlocks={onBlocks}
            problems={problems}
            onSendProblem={sendProblem}
            versionOf={frame.versionOf}
            // Over its changes, only for a field already open, so no gap takes new text there.
            edits={editable && (!navigator || !!editor.field)}
            editsHeld={!opensBlocks}
            edit={editor.field}
            showEdit={editor.show}
            flushEdit={editor.flush}
            onEditFlushed={editor.onFlushed}
            editBar={!wide}
            saveEdit={saveAsked}
            editPreview={preview}
            onEditPreview={setPreview}
            onEditDraft={editor.onDraft}
            onEditSave={editor.onSave}
            onEditCancel={editor.onCancel}
            onEditEscape={editor.onEscape}
            onEditKeepMine={editor.onKeepMine}
            onEditTakeTheirs={editor.onTakeTheirs}
            onAdd={addAt}
            onHover={margin.onHover}
            onPointed={onPointed}
            onEditKey={openBlock}
            images={images}
          />
          <MarginButtons margin={margin} source={doc.content} onEdit={openBlock} onAdd={addAt} />
          {commentButton && (
            <CommentButton
              selection={selection}
              tooLong={pastBound(selection.quote, quoteBound) ? quoteBound : undefined}
              refused={refused && sameRange(refused.selection, selection) ? refused.times : 0}
              phone={!wide}
              sheetMinimized={minimized && overBar}
              area={area}
              onClick={startComment}
              options={!wide && opensBlocks ? tapOptions(selection) : undefined}
            />
          )}
          {rested && pointed && labelled && labelled.length > 0 && <PassageLabel key={rested.key} thread={rested} passage={labelled} line={pointed.line} area={area} />}
          {lostRect && <LostMark key={lost!.n} rect={lostRect} />}
          {!wide && latest && <Markers threads={besideThreads} positions={positions} active={active} lost={lost} onOpen={(t) => open(t, false, false, t.key === active)} />}
        </div>
        {/* Hidden rather than unmounted on an older version or under the versions, so what the owner is
            typing stays. */}
        {sidebar && versions.list(true)}
        {wide &&
          (listOpen ? (
            <aside className="threads-column listing" aria-label="All threads" hidden={!latest || !!sidebar}>
              <OverList>{strip}</OverList>
              <ThreadList
                key={listTab.n}
                threads={threads}
                file={path}
                newThreads={newThreads}
                elsewhere={elsewhere}
                resolvedGlow={resolvedGlow}
                initialTab={listTab.tab}
                onOpen={(t) => {
                  setListOpen(false);
                  open(t);
                }}
                onOpenElsewhere={openElsewhere}
              />
            </aside>
          ) : (
            <Column
              strip={strip}
              threads={besideThreads}
              reason={reason}
              interest={interest}
              seenKept={!!device}
              positions={positions}
              active={active}
              stepped={outOfSight ? undefined : marked?.key}
              opening={placing === opening ? opening : undefined}
              lost={lost}
              bar={{ onGoToPassage: goToPassage, onReply: replyInCard, onFirstMessage: toFirstComment }}
              replyFocus={replyFocus}
              onReplyFocusTaken={() => setReplyFocus(undefined)}
              draft={composing}
              readOnly={readOnly}
              actions={threadActions}
              glows={notices.glows}
              glowAgain={glow}
              follows={threadsLive && atEnd}
              onInView={onInView}
              newBelow={newBelowShown}
              onNewBelow={toNewReplies}
              onCardsInWindow={setInWindow}
              folded={fold.folded}
              onUnfold={unfold}
              onMessage={wentTo}
              onReplyBox={() => {
                reading.current = 'below';
              }}
              onCloseCard={closeCard}
              closedFocus={closedFocus}
              onActivate={(t, all, focusReply, circle) => {
                if (t.key === active) return;
                if (all) setWhole(t.key);
                open(t);
                // As from its passage.
                if (circle) reading.current = 'first';
                if (focusReply) setReplyFocus({ key: t.key, card: true });
              }}
              panels={panels}
              onPost={post}
              onClose={closeDraft}
              onDiscard={discard}
              onDraftText={onDraftText}
              hidden={!latest || !!sidebar}
            />
          ))}
      </div>
      {!wide && versions?.list(false)}
      {!wide && (
        <div style={barRoom}>
          <div hidden={!latest}>
            {draft && (
              <Sheet
                key={composed}
                label="New comment"
                onClose={closeDraft}
                nav={<StepNav steps={steps} onStep={step} />}
                onHeight={onSheetHeight}
                shows={draft.id}
                minimized={minimized}
                onMinimize={rest}
                full={full}
                onFull={setFull}
                bar={overBar ? (barHeight ?? 0) : undefined}
              >
                <Composer
                  key={draft.id}
                  quote={draft.quote}
                  text={composing?.text}
                  notKept={draft.notKept}
                  focus={!draft.stepped}
                  onPost={post}
                  onClose={closeDraft}
                  onDiscard={discard}
                  onText={onDraftText}
                  actionsIn={actionsIn}
                />
              </Sheet>
            )}
            {!draft && activeThread && (
              <ThreadSheet
                steps={steps}
                thread={activeThread}
                lost={lost}
                readOnly={readOnly}
                actions={threadActions}
                glows={notices.glows}
                glowAgain={glow}
                follows={threadsLive && atEnd}
                onInView={onInView}
                newBelow={newBelowShown}
                onNewBelow={toNewReplies}
                onStep={step}
                onGoToPassage={goToPassage}
                onClose={() => open(undefined)}
                minimized={minimized}
                onMinimize={rest}
                full={full}
                onFull={setFull}
                onHeight={onSheetHeight}
                start={sheetStart}
                bar={overBar ? (barHeight ?? 0) : undefined}
                actionsIn={actionsIn}
              />
            )}
            {!draft && !activeThread && listOpen && (
              <Sheet
                label="All threads"
                onClose={() => setListOpen(false)}
                onHeight={onSheetHeight}
                minimized={minimized}
                onMinimize={listOnEdit ? rest : undefined}
                bar={overBar ? (barHeight ?? 0) : undefined}
              >
                <OverList>{strip}</OverList>
                <ThreadList
                  key={listTab.n}
                  threads={threads}
                  file={path}
                  newThreads={newThreads}
                  elsewhere={elsewhere}
                  resolvedGlow={resolvedGlow}
                  initialTab={listTab.tab}
                  onOpen={(t) => {
                    setListOpen(false);
                    open(t);
                  }}
                  onOpenElsewhere={openElsewhere}
                />
              </Sheet>
            )}
          </div>
          {/* After the sheets, so Tab goes from a sheet's field to its actions. */}
          {editable && editor.field && !actionsInBar ? (
            <EditBar field={editor.field} overSheet={overBar} preview={preview} measure={measureBar} onCancel={editor.onCancel} onSave={() => setSaveAsked({})} onPreview={setPreview} />
          ) : navigator && !actionsInBar ? (
            <div ref={measureBar} className={`bottom-bar${overBar ? ' over-sheet' : ''}`} data-covers="bottom" hidden={!!keyboard}>
              {navigator}
            </div>
          ) : (
            <nav ref={barRef} className={`bottom-bar threads-bar${overBar ? ' over-sheet' : ''}${actionsInBar ? ' sheet-bar' : ''}`} aria-label="Threads" data-covers="bottom" hidden={!latest || (!!keyboard && !actionsInBar)}>
              {!keyboard && (
                <>
                  <button ref={threadsButton} type="button" className="threads-icon" aria-label={`Threads (${openCount})`} onClick={() => openList('open')}>
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M3 3.5h12.5v8.5H8.5l-3 3v-3H3zM19 8.5h2.5V17H19v3l-3-3h-5" />
                    </svg>
                    <span className="threads-count" aria-hidden="true">
                      {openCount}
                    </span>
                  </button>
                  <UnreadButton count={unread.count} shown={unread.count > 0 && !(actionsInBar && draft)} onNext={() => stepUnread('next')} onGone={() => threadsButton.current?.focus()} />
                </>
              )}
              {actionsInBar ? <span className="sheet-actions" ref={setActionsSlot} /> : tellButton}
            </nav>
          )}
        </div>
      )}
      {previewing && (
        <GuestPreview waiting={waitingGuests} wide={wide} hint={!review.sharing?.sendsOnArrival} onSend={sendPicked} onClose={() => setPreviewsGuests(false)} />
      )}
      {editor.asking && (
        <UnsavedEdit saving={editor.asking === 'saving'} onContinue={editor.onContinue} onDiscard={editor.onDiscard} onAccept={editor.onAccept} onDismiss={editor.onDismiss} />
      )}
      {editor.notice ? (
        <Toast edit={editor.notice} over={wide ? area : undefined} onOpen={editor.onNotice} onDismiss={editor.dismissNotice} />
      ) : (
        <Toast toast={notices.toast} over={wide ? area : undefined} onOpen={openNoticed} onDismiss={notices.dismiss} />
      )}
    </>
  );
}

// What glows of t in the doc: its passage, or the point where a detached thread's passage was.
function passageGlow(t: ShownThread): Flash | undefined {
  if (t.where.kind === 'placed') return { ranges: [{ start: t.where.start, end: t.where.end }] };
  return t.where.kind === 'detached' && t.where.at !== undefined ? { ranges: [], points: [t.where.at] } : undefined;
}

// The card of the thread key in the desktop's column.
const columnCard = (key: string) => document.querySelector(`.threads-column article[data-thread="${CSS.escape(key)}"]`);

// Whether the passage id, or the point where it was, is somewhere in its file.
function hasPlace(review: CachedReview, id: bigint): boolean {
  const p = review.passages?.find((p) => p.id === id);
  return !!p && (p.state !== PlacementState.DETACHED || p.at !== undefined);
}

// Whether opening t shows it: a thread the instance has, or a new comment not sent, in its composer.
const opens = (t: ShownThread) => t.id !== undefined || t.draft === 'comment';

// Whether t is the thread an id from the frame names, which may be any id: only one placed in the version shown.
const named = (t: ShownThread, id: string) => t.key === id && opens(t) && t.where.kind === 'placed';

// The new comment being written as the thread it stays once its composer closes (withDrafts), for its place
// among the threads.
const writingThread = (d: Draft, version: bigint): ShownThread => ({
  key: unsentKey(d.id),
  kind: 'comment',
  quote: d.quote,
  version: d.version,
  where: d.version === version ? { kind: 'placed', start: d.start, end: d.end, state: PlacementState.UNCHANGED } : { kind: 'placing' },
  comments: [],
  agentWorking: false,
  draft: 'comment',
});

// Previous and Next, on a phone's sheet.
function StepNav({ steps: { order, at }, onStep }: { steps: Steps; onStep: (t: ShownThread) => void }) {
  return (
    <span className="sheet-nav">
      <button type="button" className="small" title="Previous thread (k)" aria-keyshortcuts="k" disabled={at <= 0} onClick={() => onStep(order[at - 1])}>
        Previous
      </button>
      <button type="button" className="small" title="Next thread (j)" aria-keyshortcuts="j" disabled={at >= order.length - 1} onClick={() => onStep(order[at + 1])}>
        Next
      </button>
    </span>
  );
}

// The desktop's Unread stepper: a pill in the Comment button's style that steps through the threads with unseen
// replies, its middle as its ›. An arrow's key shows under it while it's hovered or focused.
function UnreadStepper({ count, onStep }: { count: number; onStep: (to: 'next' | 'previous') => void }) {
  return (
    <span className="unread-stepper" role="group" aria-label="Unread replies">
      <button type="button" className="unread-arrow" aria-label="Previous unread" title="Previous unread (Shift+n)" aria-keyshortcuts="Shift+N" onClick={() => onStep('previous')}>
        ‹
        <KeyHint keys="⇧N" />
      </button>
      <button type="button" className="unread-count" title="Next unread (n)" aria-keyshortcuts="n" onClick={() => onStep('next')}>
        Unread {count}
      </button>
      <button type="button" className="unread-arrow" aria-label="Next unread" title="Next unread (n)" aria-keyshortcuts="n" onClick={() => onStep('next')}>
        ›
        <KeyHint keys="N" />
      </button>
    </span>
  );
}

// The phone's Unread stepper: one button, which steps on as the desktop's › does. Not shown, it still takes its room
// in the bar, one digit wide for the end to fit, so nothing moves to where it was, under a finger about to tap it
// again. onGone: it went with the focus.
function UnreadButton({ count, shown, onNext, onGone }: { count: number; shown: boolean; onNext: () => void; onGone: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const gone = useEffectEvent(onGone);
  useLayoutEffect(() => {
    if (!shown && document.activeElement === button.current) gone();
  }, [shown]);
  return (
    <button ref={button} type="button" className="comment small unread-next" style={shown ? undefined : { visibility: 'hidden' }} title="Next unread (n)" aria-keyshortcuts="n" onClick={onNext}>
      Unread {shown ? count : 1} <span aria-hidden="true">›</span>
    </button>
  );
}

// Tell Claude (2), with the count of the owner's edits the agent hasn't heard of, as Threads (n) has its count.
// The accessible name says what the count is, which "(2)" alone doesn't.
function TellAgentButton({ edits, phone, onTell }: { edits: number; phone: boolean; onTell: () => void }) {
  const agent = theAgent(useAgentName());
  return (
    <button type="button" className="comment small tell-agent" aria-label={`Tell ${agent}, ${edits === 1 ? '1 edit' : `${edits} edits`}`} onClick={onTell}>
      {!phone && (
        <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M21 3L3 10.5l7 3.5 3.5 7z" />
        </svg>
      )}
      <span>
        <span className="tell-name">Tell {agent}</span> <span className="tell-count">({edits})</span>
      </span>
    </button>
  );
}

function KeyHint({ keys }: { keys: string }) {
  return (
    <kbd className="key-hint" aria-hidden="true">
      {keys}
    </kbd>
  );
}

// Where typing goes to the field, not to the page's shortcuts.
function inField(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
}

const NO_BLOCKS: DrawnBlocks = { source: '', failed: [], drawn: [] };

// The blocks of the latest version this browser couldn't draw, offered to send to the agent with one tap,
// and the render problems it reported resolved as
// the device once their block draws. commands is unset while
// the review is read-only.
function useRenderProblems(state: CachedReview, source: string, latest: boolean, commands: ReviewCommands | undefined, reports: DeviceReports) {
  const [drawn, setDrawn] = useState<DrawnBlocks>(NO_BLOCKS);
  // The reports this page sent, by anchorKey, with their thread once the instance answered: they show
  // as sent until reports and the review have that thread.
  const [sent, setSent] = useState<ReadonlyMap<string, bigint | undefined>>(new Map());
  // The instance's refusal of each report it refused, by anchorKey.
  const [refused, setRefused] = useState<ProblemsInput['refused']>(new Map());
  const doc = state.doc!;
  // What the frame drew is the latest version's only while it shows that version's source.
  const shown = latest && source === doc.content;
  const blocks = shown && drawn.source === source ? drawn : NO_BLOCKS;
  const ended = reviewReadOnly(state);
  const input = useMemo<ProblemsInput>(() => {
    const sending = new Set<string>();
    for (const [key, thread] of sent) {
      if (thread === undefined || !(thread.toString() in reports.threads) || !state.threads.some((t) => t.id === thread)) sending.add(key);
    }
    return {
      version: shown ? doc.number : undefined,
      threads: state.threads,
      placements: doc.placements,
      reports,
      sending,
      refused,
      canSend: !!commands?.reportRenderProblem,
      ended,
    };
  }, [shown, doc, state.threads, ended, reports, sent, refused, commands]);
  const problems = useMemo(() => blockProblems(blocks.failed, input), [blocks.failed, input]);

  const sendProblem = (f: RenderFailure) => {
    const report = commands?.reportRenderProblem;
    if (!report || !f.source || input.version === undefined || problems.find((p) => p.id === f.id)?.state !== 'offer') return;
    const anchor = { version: input.version, ...f.source, quote: source.slice(f.source.start, f.source.end) };
    const key = anchorKey(anchor);
    const settle = (thread: bigint | undefined, keep: boolean) =>
      setSent((m) => {
        const next = new Map(m);
        if (keep) next.set(key, thread);
        else next.delete(key);
        return next;
      });
    settle(undefined, true);
    report(anchor, f.block, f.error).then(
      (thread) => settle(thread, true),
      (err: unknown) => {
        console.error('sending a render problem failed', err);
        if (err instanceof RequestError) setRefused((m) => new Map(m).set(key, { code: err.code, message: err.message }));
        settle(undefined, false);
      },
    );
  };

  // Each thread once per page: its resolve waits in the outbox until the instance has it.
  const resolving = useRef(new Set<bigint>());
  useEffect(() => {
    const resolve = commands?.resolveDrawn;
    if (!resolve) return;
    for (const thread of drawnProblems(blocks.drawn, blocks.failed, input)) {
      if (resolving.current.has(thread)) continue;
      resolving.current.add(thread);
      resolve(thread).catch((err: unknown) => console.error('resolving a render problem failed', err));
    }
  }, [blocks, input, commands]);

  useEffect(() => {
    const disown = commands?.disownReported;
    if (!disown) return;
    for (const thread of resolvedReports({ threads: state.threads, reports })) {
      disown(thread).catch((err: unknown) => console.error('disowning a resolved render problem failed', err));
    }
  }, [state.threads, reports, commands]);

  return { problems, onBlocks: setDrawn, sendProblem };
}

// How much of the room below the doc, the body's bottom padding, the window shows.
function roomShown(body: HTMLElement): number {
  const r = body.getBoundingClientRect();
  const end = r.bottom - (parseFloat(getComputedStyle(body).paddingBottom) || 0);
  return Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(end, 0));
}

// The height of the element given to the returned ref, kept as it changes: the bottom bar grows with the
// phone's font size, and the navigator in its place with its lines.
function useHeight(): [number | undefined, (el: HTMLElement | null) => (() => void) | undefined] {
  const [height, setHeight] = useState<number>();
  const ref = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    const measure = () => setHeight(el.getBoundingClientRect().height);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [height, ref];
}

const COMMENT_GAP = 4;
// The menu a phone's tap options open under their row, with its gap: two 44px items, 2px apart, in 4px of
// padding, 4px from the row (styles.css, .tap-menu).
const TAP_MENU = 102;

// The frame reports a selection again, as a new object, each time the comment shortcut is pressed.
const sameRange = (a: DocSelection, b: DocSelection) => a.start === b.start && a.end === b.end && a.source === b.source;

// What a touch screen's own selection handles take below the selection's lines at both its ends, which the
// frame can't measure. A guess with room to spare, from Android's being about 22dp tall.
const TOUCH_HANDLES = 32;
// The strip at the window's bottom where Chrome on Android opens its search panel (Touch to Search) over
// the page while text is selected, which nothing the page does stops. Its bar is 70dp
// (overlay_panel_bar_height in Chromium's chrome/android/java/res/values/dimens.xml), and taller with
// suggested searches in it.
const SEARCH_PANEL = 120;

interface TapOptions {
  // The block Edit opens, which it's named for; none where the selection is in no block.
  block?: BlockKind;
  onEdit: () => void;
  onAddAfter: () => void;
}

// The Comment button by a selection, starting at its focus (where the pointer let go) and kept inside the
// doc on both sides. On a desktop it's below the focus's line, or above it when the doc area ends too soon
// below, past any selection handle it would cover there. On a phone it's below the whole selection and the
// platform's handles, since Android shows its copy and paste menu above the selection; or above the
// selection while below is in the window's bottom, under the search panel or what covers the window there.
// sheetMinimized: whether the thread's sheet is minimized, which changes what covers the window's bottom.
// Placed again in the same commit as it changes, before the sheet's settling moves it (Threads.tsx, settle).
// tooLong: the quote's bound, which the selection is past: in the button's place, the page says so, again
// each time refused, the times the comment shortcut asked for the composer since, counts up.
// options: on a phone where the doc takes edits, what the tap offers beside Comment.
function CommentButton({
  selection,
  tooLong,
  refused,
  phone,
  sheetMinimized,
  area,
  onClick,
  options,
}: {
  selection: DocSelection;
  tooLong?: number;
  refused: number;
  phone: boolean;
  sheetMinimized: boolean;
  area: RefObject<HTMLDivElement | null>;
  onClick: () => void;
  options?: TapOptions;
}) {
  const { focus, handles, rect } = selection;
  // Placed again as the options come, go or name another block, which changes the size.
  const offered = options && `edit ${options.block}`;
  const button = useRef<HTMLElement>(null);
  const [placed, setPlaced] = useState<{ top: number; left: number }>();
  useLayoutEffect(() => {
    const place = () => {
      const [width, height] = [button.current?.offsetWidth ?? 0, button.current?.offsetHeight ?? 0];
      const el = area.current;
      // Without the room a phone's doc area keeps for its markers.
      const room = el ? el.clientWidth - (parseFloat(getComputedStyle(el).paddingRight) || 0) : Infinity;
      // With its key's hint beside it, which shows on hover, inside the doc area too. As drawn: the hint's
      // offsets leave out the button's border and round each length, which put it over a pixel past the area.
      const hint = button.current?.querySelector<HTMLElement>('.key-hint');
      const reach = Math.max(width, hint && button.current ? Math.ceil(hint.getBoundingClientRect().right - button.current.getBoundingClientRect().left) : 0);
      const left = Math.max(0, Math.min(focus.left, room - reach));
      const covers = (h: Rect, top: number) => h.left < left + width && left < h.left + h.width && h.top < top + height && top < h.top + h.height;
      let below = phone ? rect.top + rect.height + TOUCH_HANDLES + COMMENT_GAP : focus.top + focus.height + COMMENT_GAP;
      for (const h of [...handles].sort((a, b) => a.top - b.top)) {
        if (covers(h, below)) below = h.top + h.height + COMMENT_GAP;
      }
      let above = (phone ? rect.top : focus.top) - COMMENT_GAP - height;
      for (const h of [...handles].sort((a, b) => b.top + b.height - (a.top + a.height))) {
        if (covers(h, above)) above = h.top - COMMENT_GAP - height;
      }
      // With the tap's options, the menu they open below the row too, or above it once the row is above: there
      // only where it fits under what covers the window's top, and where it fits on neither side, on the side
      // with more room.
      const menu = offered ? TAP_MENU : 0;
      const areaTop = el?.getBoundingClientRect().top ?? 0;
      const view = uncovered();
      const roomBelow = Math.min(view.bottom, shown().bottom - SEARCH_PANEL) - (areaTop + below + height);
      const roomAbove = areaTop + above - view.top;
      const fits = phone ? roomBelow >= menu : below + height <= (el?.clientHeight ?? 0);
      const top = fits || above < 0 || (menu > 0 && roomAbove < menu && roomBelow >= roomAbove) ? below : above;
      setPlaced((p) => (p?.top === top && p.left === left ? p : { top, left }));
    };
    place();
    if (!phone) return;
    // The page scrolls the selection into and out of the window's bottom without the frame reporting it.
    window.addEventListener('scroll', place, { passive: true });
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place);
      window.removeEventListener('resize', place);
    };
  }, [focus, handles, rect, phone, sheetMinimized, area, tooLong, offered]);
  const top = placed?.top ?? focus.top + focus.height + COMMENT_GAP;
  const left = placed?.left ?? focus.left;
  const shortcut = commentShortcut();
  if (tooLong !== undefined) {
    return (
      // Mounted again on each refusal, so it's announced and shakes again.
      <p key={refused} ref={(p) => void (button.current = p)} className={`comment-button too-long${refused ? ' refused' : ''}`} style={{ top, left }} role="alert">
        Too long to comment on: select at most {tooLong.toLocaleString('en-US')} characters
      </p>
    );
  }
  if (options) {
    // Opened below the row, or above it where the row is above the selection.
    const up = top < (phone ? rect.top : focus.top);
    return (
      <div ref={(d) => void (button.current = d)} className="comment-button tap-options" style={{ top, left }}>
        <button type="button" className="comment" onClick={onClick}>
          Comment
        </button>
        <EditMenu key={`${selection.start} ${selection.end}`} options={options} up={up} />
      </div>
    );
  }
  return (
    <button ref={(b) => void (button.current = b)} type="button" className="comment comment-button" style={{ top, left }} aria-keyshortcuts={shortcut.keys} onClick={onClick}>
      Comment
      {!phone && <KeyHint keys={shortcut.hint} />}
    </button>
  );
}

// A phone's tap options past Comment, the secondary path: a small button, the editor's pencil, opening a menu
// of Edit, named for the block, and Add after. Closed again for each selection, as keyed. A tap outside
// lands on the backdrop, so it closes the menu and leaves the selection as it is.
function EditMenu({ options, up }: { options: TapOptions; up: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <span className="tap-edit">
      {open && <div className="tap-menu-backdrop" onClick={() => setOpen(false)} />}
      <button type="button" className="tap-edit-button" aria-label="Edit options" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
        <StatusIcon state="draft" />
        <svg className="icon caret" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M7 10l5 5 5-5" />
        </svg>
      </button>
      {open && (
        <div id={id} role="menu" aria-label="Edit options" className={`tap-menu${up ? ' up' : ''}`}>
          {options.block && (
            <button type="button" role="menuitem" onClick={options.onEdit}>
              <StatusIcon state="draft" />
              Edit {options.block}
            </button>
          )}
          <button type="button" role="menuitem" onClick={options.onAddAfter}>
            <svg className="icon add" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M5 5h14M12 10v10M7 15h10" />
            </svg>
            Add after
          </button>
        </div>
      )}
    </span>
  );
}

// Keeps a bar at the window's bottom on the keyboard while one is open: where the browser leaves the window
// its size under it, as Safari does, the bar is lifted over it, as Sheet is. Returns how to stop.
function liftOverKeyboard(node: HTMLElement): () => void {
  const place = () => {
    const view = shown();
    const lift = window.innerHeight - view.bottom;
    if (window.innerHeight - (view.bottom - view.top) > KEYBOARD_MIN && lift > 0) node.style.bottom = `${Math.round(lift)}px`;
    else node.style.removeProperty('bottom');
  };
  place();
  const vv = window.visualViewport;
  vv?.addEventListener('resize', place);
  vv?.addEventListener('scroll', place);
  window.addEventListener('resize', place);
  return () => {
    vv?.removeEventListener('resize', place);
    vv?.removeEventListener('scroll', place);
    window.removeEventListener('resize', place);
  };
}

// On a phone, the open field's Cancel and Save, in the bottom bar's place: on the keyboard while it's open,
// at the window's bottom while it's closed, so the field in the doc stays bare. Their taps leave the focus
// in the field, which keeps the keyboard open. Where the browser leaves the window its size under the
// keyboard, as Safari does, it's lifted over it, as Sheet is. A conflict's text is the owner's: Take theirs,
// in the field's strip, takes Cancel's place. Between them, the preview's switch, but for a field edited as the
// doc reads, which has no preview.
interface EditBarProps {
  field: ShownField;
  // Whether a sheet sits on it, which a drag down slides under it.
  overSheet: boolean;
  preview: boolean;
  measure: (el: HTMLElement | null) => (() => void) | undefined;
  onCancel: () => void;
  onSave: () => void;
  onPreview: (on: boolean) => void;
}

function EditBar({ field, overSheet, preview, measure, onCancel, onSave, onPreview }: EditBarProps) {
  const ref = useCallback(
    (d: HTMLDivElement | null) => {
      if (!d) return;
      const unmeasure = measure(d);
      const lower = liftOverKeyboard(d);
      return () => {
        unmeasure?.();
        lower();
      };
    },
    [measure],
  );
  const saving = field.state === 'saving';
  const keepFocus = (e: ReactMouseEvent) => e.preventDefault();
  return (
    <div ref={ref} className={`bottom-bar edit-bar${overSheet ? ' over-sheet' : ''}`} data-covers="bottom" role="group" aria-label="Editing">
      <button type="button" className="quiet" hidden={!!field.conflict} disabled={saving} onMouseDown={keepFocus} onClick={onCancel}>
        Cancel
      </button>
      {!field.rendered && (
        <Switch
          label="Show the draft"
          value={preview ? 'preview' : 'source'}
          onChange={(v) => onPreview(v === 'preview')}
          onMouseDown={keepFocus}
          options={[
            { value: 'source', content: 'Source' },
            { value: 'preview', content: 'Preview' },
          ]}
        />
      )}
      <button type="button" className="comment" disabled={saving} onMouseDown={keepFocus} onClick={onSave}>
        {saving ? 'Saving…' : field.state === 'removed' ? 'Save as new text' : 'Save'}
      </button>
    </div>
  );
}

// What the open thread's card tells and shows of its new replies, as ThreadCard has them.
interface NewRepliesProps {
  follows: boolean;
  onInView: (key: string, now: InView | undefined) => void;
  newBelow: number;
  onNewBelow: () => void;
}

interface ColumnProps extends NewRepliesProps {
  // Those beside the doc.
  threads: ShownThread[];
  // What the column is laid out again on, whatever the scrolling (heldSet.ts).
  reason: string;
  // Goes over the cards, which start below it.
  strip?: ReactNode;
  // What the cards collapsed into circles are chosen around, and again as it moves.
  interest: PointOfInterest;
  // As for besideDoc.
  seenKept: boolean;
  positions: Map<string, Rect[]>;
  active?: string;
  // The thread the mouse is on, whose card or circle steps toward the doc.
  stepped?: string;
  // How the active card, or the new comment's, opened, once it can be placed on screen (heldCard.ts).
  opening?: Opening;
  // What the active card's bar does; it goes only to a thread somewhere in the version shown.
  bar: Required<Omit<CardBarActions, 'lost'>>;
  // The point being marked, which the button of its thread's card pulses with.
  lost?: Lost;
  // The comments the active card folds, which onUnfold shows.
  folded: ReadonlySet<string>;
  onUnfold: () => void;
  replyFocus?: { key: string; card?: boolean; show?: boolean };
  onReplyFocusTaken: () => void;
  draft?: Draft;
  readOnly: boolean;
  actions: ThreadActions;
  // whole: the click was on a preview's line for the replies it hides, which opens it with none folded.
  // focusReply: the keyboard opened it, from a circle's panel or its focused preview, so its reply box, or the
  // card without one, takes the focus. circle: it opened from its circle.
  onActivate: (t: ShownThread, whole?: boolean, focusReply?: boolean, circle?: boolean) => void;
  // A message of t was clicked, by its key, and the active card's reply box used, as ThreadCard has them.
  onMessage: (t: ShownThread, key: string) => void;
  onReplyBox: () => void;
  // The active card's Close.
  onCloseCard: () => void;
  // The card Close or Escape closed, which takes the focus, or the circle it collapsed into.
  closedFocus?: { key: string };
  panels: ShownPanels;
  onPost: (text: string) => void;
  onClose: () => void;
  onDiscard: () => void;
  onDraftText: (text: string) => void;
  hidden: boolean;
  // The cards and comments glowing (agentNotices.ts).
  glows: ReadonlyMap<string, unknown>;
  glowAgain: (keys: string[]) => void;
  onCardsInWindow: (keys: ReadonlySet<string>) => void;
}

const UNPLACED = 'unplaced';
const STRIP = 'strip';
const NONE: ReadonlySet<string> = new Set();
const NO_KEYS: string[] = [];

// Tab and Shift+Tab in the column take an exploded circle's cards in the order they're stacked in, from the
// most pressing, rather than the doc's they're drawn in: drawing them in that order would move their boxes as
// they come out, and a moved element drops the transition they grow out of the circle with.
function tabThroughOut(e: ReactKeyboardEvent<HTMLElement>, out: string[]) {
  if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey || out.length === 0) return;
  const drawn = [...e.currentTarget.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')].filter(
    (el) => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert]') && el.checkVisibility({ visibilityProperty: true }),
  );
  const place = (el: HTMLElement) => out.indexOf(el.closest('article')?.getAttribute('data-thread') ?? '');
  const first = drawn.findIndex((el) => place(el) >= 0);
  if (first < 0) return;
  const group = drawn.filter((el) => place(el) >= 0).sort((a, b) => place(a) - place(b));
  const order = [...drawn.slice(0, first), ...group, ...drawn.slice(first).filter((el) => place(el) < 0)];
  const at = order.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  const next = order[at + (e.shiftKey ? -1 : 1)];
  if (next) {
    e.preventDefault();
    next.focus();
    return;
  }
  // Out of the column, from its last element or back from its first, as the browser goes on from there.
  drawn.at(e.shiftKey ? 0 : -1)!.focus();
}

// The threads beside the doc (threadsModel.ts, besideDoc), each level with its passage, or a detached one
// with where its passage was, where the column has room; those nowhere in the version shown come first, at the
// column's top, placing ones before detached ones with no point. The active card, or the new comment's, stays where
// it opened on screen instead (heldCard.ts), over the others, which keep room for it where it belongs in the column.
// Every card but the active one shows a preview of its thread. Where the cards would
// crowd the column, some collapse into the phone's circles at their passages (threadsModel.ts, collapsing),
// and a click on a circle of several threads explodes it into their cards (threadsModel.ts, exploding). The card of
// the passage the mouse brought it out from is level with it as the active one is, or as near as shows it
// (pointOfInterest.ts), but moves with the column.
function Column(props: ColumnProps) {
  const {
    threads,
    reason,
    strip,
    interest: { point, level, focus },
    seenKept,
    positions,
    active,
    stepped,
    opening,
    bar,
    lost,
    folded,
    onUnfold,
    replyFocus,
    onReplyFocusTaken,
    draft,
    readOnly,
    actions,
    onActivate,
    onMessage,
    onReplyBox,
    onCloseCard,
    closedFocus,
    panels,
    onPost,
    onClose,
    onDiscard,
    onDraftText,
    hidden,
    glows,
    glowAgain,
    follows,
    onInView,
    newBelow,
    onNewBelow,
  } = props;
  const column = useRef<HTMLElement>(null);
  const [inWindow, setInWindow] = useState<ReadonlySet<string>>(new Set());
  useCardsInWindow(column, setInWindow);
  const [writing, setWriting] = useState<ReadonlySet<string>>(new Set());
  const onWriting = useCallback(
    (key: string, w: boolean) =>
      setWriting((prev) => {
        if (prev.has(key) === w) return prev;
        const next = new Set(prev);
        if (w) next.add(key);
        else next.delete(key);
        return next;
      }),
    [],
  );
  const [heights, setHeights] = useState<Map<string, number>>(new Map());
  const onHeight = useCallback(
    (key: string, h: number | undefined) =>
      setHeights((prev) => {
        if (prev.get(key) === h) return prev;
        const next = new Map(prev);
        if (h === undefined) next.delete(key);
        else next.set(key, h);
        return next;
      }),
    [],
  );

  // In the doc's order, which is the circles' and the cards' for the keyboard.
  const placed = inDocOrder(threads.filter((t) => docAt(t) !== undefined && positions.get(t.key)?.length));
  const rest = threads.filter((t) => !placed.includes(t));
  const unplaced = [...rest.filter((t) => t.where.kind !== 'detached'), ...rest.filter((t) => t.where.kind === 'detached')];
  const passage = (key: string) => positions.get(key)![0].top;
  const lead = draft ? DRAFT : active;
  const room = useWindowRoom();
  const heightOf = (key: string) => (key === lead ? Math.min(heights.get(key) ?? 0, room) : (heights.get(key) ?? 0));
  const items: Card[] = placed.map((t) => ({
    key: t.key,
    top: t.key === level ? point : passage(t.key),
    height: heightOf(t.key),
    // Neither scrolling on nor the mouse takes the card the owner is on.
    keep: writing.has(t.key) || focus?.card === t.key,
    unread: seenKept && newReplies(t) > 0,
  }));
  // One card for the stack, as those stacked under the first would look pushed off their passages.
  const unplacedAt = new Map<string, number>();
  let unplacedEnd = 0;
  for (const t of unplaced) {
    unplacedAt.set(t.key, unplacedEnd);
    unplacedEnd += heightOf(t.key);
  }
  if (unplaced.length > 0) items.push({ key: UNPLACED, top: 0, height: unplacedEnd, keep: true });
  const draftAt = draft && (positions.get(DRAFT) ?? (draft.rect ? [draft.rect] : []));
  if (draftAt) items.push({ key: DRAFT, top: draftAt[0]?.top ?? 0, height: heightOf(DRAFT), keep: true });
  // The circle exploded into its threads' cards, from the most pressing. They stay out until what the column
  // is laid out on changes (reason), unless one of them is open then, so the owner can work through them;
  // closing it is such a change. focus: the keyboard exploded it, so the top card takes the focus its circle
  // held.
  const [exploded, setExploded] = useState<{ keys: string[]; reason: string; focus: boolean }>();
  const kept = exploded && (exploded.reason === reason || exploded.keys.some((k) => k === active));
  if (exploded && exploded.reason !== reason) setExploded(kept ? { ...exploded, reason, focus: false } : undefined);
  const out = kept ? exploded.keys : NO_KEYS;
  useLayoutEffect(() => {
    if (exploded?.focus) column.current?.querySelector<HTMLElement>(`article[data-thread="${exploded.keys[0]}"]`)?.focus({ preventScroll: true });
  }, [exploded]);
  const cards = exploding(items, out);
  // Exploding a circle lays the column out again, to make room for its cards.
  const leveled = lead ?? level;
  const start = strip && heights.has(STRIP) ? heights.get(STRIP)! + STACK_GAP : 0;
  const collapsed = useHeldSet(
    () => collapsing(cards, { point, active: leveled, start }),
    `${reason} from ${start} at ${point}${level === undefined ? '' : ` on ${level}`}${out === NO_KEYS ? '' : ` out ${out.join(' ')}`}`,
  );
  const boxes = withCircles(cards, collapsed);
  const tops = stack(boxes, leveled, STACK_GAP, start);
  const cardsEnd = Math.max(start, ...boxes.map((i) => (tops.get(i.key) ?? 0) + i.height));
  // Each line's circle comes before the card of its first thread.
  const circles = markerLines(placed.filter((t) => collapsed.has(t.key)), positions);
  const circleOf = new Map(Array.from(circles, ([top, ts]) => [ts[0].key, top]));
  // A collapsed card is out of sight, however much of its box the window shows, and so is one under the open card.
  const onCardsInWindow = props.onCardsInWindow;
  const under = useCardsUnderHeld(column, lead === undefined ? undefined : opening).split(' ');
  const seen = [...inWindow].filter((k) => !collapsed.has(k) && !under.includes(k)).join(' ');
  // In a layout effect, so that the page settles before another thread can arrive. A passive one's update waits and is
  // drawn with the next thread, so with threads arriving one right after another React never sees the page settle, and
  // stops it at 50 renders in a row.
  useLayoutEffect(() => onCardsInWindow(new Set(seen ? seen.split(' ') : [])), [onCardsInWindow, seen]);
  useLayoutEffect(() => () => onCardsInWindow(new Set()), [onCardsInWindow]);
  // A card closed may collapse into a circle, an exploded one's back into theirs, once the column has
  // measured it as a preview: the focus follows it there, unless it has gone elsewhere since.
  // So does the first card of a circle that held it as scrolling or the mouse brought its cards back (passed), or the
  // circle they are in now when none came back.
  const [passed, setPassed] = useState<{ key: string; closed: ColumnProps['closedFocus'] }>();
  const [lastFocus, setLastFocus] = useState(focus);
  if (focus !== lastFocus) {
    setLastFocus(focus);
    const circle = focus?.circle;
    if (circle && !circleOf.has(circle[0])) setPassed({ key: circle.find((k) => !collapsed.has(k)) ?? circle[0], closed: closedFocus });
  } else if (passed && passed.closed !== closedFocus) setPassed(undefined);
  const takesFocus = !passed ? closedFocus : lead === undefined ? passed : undefined;
  const focused = useRef<{ for?: object; on?: HTMLElement }>({});
  useLayoutEffect(() => {
    const f = focused.current;
    if (takesFocus && f.for === takesFocus && focus) {
      // Neither scrolling nor the mouse collapses a card that holds the focus: it has gone elsewhere.
      if (!focus.card && !focus.circle) f.on = undefined;
      return;
    }
    if (!takesFocus || (f.for === takesFocus && (document.activeElement !== document.body || !f.on?.closest('[inert]')))) return;
    const key = CSS.escape(takesFocus.key);
    const el = collapsed.has(takesFocus.key)
      ? column.current?.querySelector<HTMLElement>(`.circle-preview[data-threads~="${key}"] .marker`)
      : column.current?.querySelector<HTMLElement>(`article[data-thread="${key}"]`);
    el?.focus({ preventScroll: true });
    focused.current = { for: takesFocus, on: el ?? undefined };
  }, [takesFocus, collapsed, focus]);

  const card = (t: ShownThread) => (
    <ThreadCard
      key={t.key}
      thread={t}
      active={t.key === active}
      stepped={t.key === stepped}
      collapsed={t.key !== active}
      inColumn
      folded={t.key === active ? folded : undefined}
      focusable={out.includes(t.key)}
      onUnfold={onUnfold}
      focusReply={replyFocus?.key === t.key ? replyFocus : undefined}
      onReplyFocusTaken={onReplyFocusTaken}
      readOnly={readOnly}
      glows={glows}
      glowAgain={glowAgain}
      follows={follows}
      onInView={(now) => onInView(t.key, now)}
      newBelow={newBelow}
      onNewBelow={onNewBelow}
      onActivate={(all, keyboard) => onActivate(t, all, keyboard)}
      onMessage={(key) => onMessage(t, key)}
      onReplyBox={onReplyBox}
      onWriting={(w) => onWriting(t.key, w)}
      onClose={t.key === active ? onCloseCard : undefined}
      bar={t.key === active ? { ...bar, onGoToPassage: docAt(t) === undefined ? undefined : bar.onGoToPassage, lost: lostPassage(t, lost) } : undefined}
      takesFocus={takesFocus?.key === t.key}
      {...actions}
    />
  );
  return (
    <aside ref={column} className="threads-column" aria-label="Threads beside the doc" hidden={hidden} onKeyDown={(e) => tabThroughOut(e, out)}>
      <div className="threads-track" style={{ height: cardsEnd }}>
        {strip && <ColumnStrip onHeight={onHeight}>{strip}</ColumnStrip>}
        {/* One list, so a thread that gets a place in the version shown or loses it keeps its card, with the reply
            being written. */}
        {[...unplaced, ...placed].map((t) => {
          const at = unplacedAt.get(t.key);
          if (at !== undefined) {
            return (
              <Fragment key={t.key}>
                <ColumnBox key="box" id={t.key} unplaced top={tops.get(UNPLACED)! + at} passage={[{ top: at, left: 0, width: 0, height: 0 }]} opening={t.key === lead ? opening : undefined} onHeight={onHeight}>
                  {card(t)}
                </ColumnBox>
              </Fragment>
            );
          }
          const line = circleOf.get(t.key);
          const folded = collapsed.has(t.key);
          return (
            <Fragment key={t.key}>
              {line !== undefined && (
                <CirclePreview
                  top={tops.get(circleKey(line))!}
                  threads={circles.get(line)!}
                  panels={panels}
                  stepped={circles.get(line)!.some((t) => t.key === stepped)}
                  onOpen={(t, keyboard) => onActivate(t, false, keyboard, true)}
                  onExplode={(ts, focus) => setExploded({ keys: ts.map((t) => t.key), reason, focus })}
                />
              )}
              {/* Still drawn, out of sight, for its height and to shrink into its circle and grow back. */}
              <ColumnBox key="box" id={t.key} top={tops.get(folded ? circleKey(Math.round(passage(t.key))) : t.key)} passage={positions.get(t.key)!} folded={folded} out={out.includes(t.key)} opening={t.key === lead ? opening : undefined} onHeight={onHeight}>
                {card(t)}
              </ColumnBox>
            </Fragment>
          );
        })}
        {draft && (
          <ColumnBox key={`${DRAFT} ${draft.id}`} id={DRAFT} top={tops.get(DRAFT)} passage={draftAt!} opening={opening} onHeight={onHeight}>
            <Composer
              key={draft.id}
              quote={draft.quote}
              text={draft.text}
              notKept={draft.notKept}
              focus={!draft.stepped}
              onPost={onPost}
              onClose={onClose}
              onDiscard={onDiscard}
              onText={onDraftText}
            />
          </ColumnBox>
        )}
      </div>
    </aside>
  );
}

interface ColumnBoxProps {
  id: string;
  top?: number;
  // Collapsed into its circle.
  folded?: boolean;
  // Out of its exploded circle.
  out?: boolean;
  // The card's thread is nowhere in the version shown.
  unplaced?: boolean;
  // Where the card belongs in the column.
  passage: Rect[];
  // The open card's, which stays where it is on screen.
  opening?: Opening;
  onHeight: (id: string, height: number | undefined) => void;
  children: ReactNode;
}

// Reports el's height whenever it changes, for the column to stack its boxes, and undefined once it goes. held:
// el is as high as the window, and its card tells the height it has in the column.
function useReportedHeight(el: RefObject<HTMLElement | null>, id: string, held: boolean, onHeight: (id: string, height: number | undefined) => void) {
  useLayoutEffect(() => {
    const node = el.current!;
    const card = held ? (node.firstElementChild as HTMLElement) : undefined;
    // With the margin of 0.5rem under a card (styles.css), which a held one's box sets.
    const measure = () => onHeight(id, card ? card.offsetHeight + (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) / 2 : node.offsetHeight);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(card ?? node);
    return () => {
      observer?.disconnect();
      onHeight(id, undefined);
    };
  }, [el, id, held, onHeight]);
}

// The height of the uncovered part of the window, the most room the column keeps for the open card.
function useWindowRoom(): number {
  const [room, setRoom] = useState(Infinity);
  useLayoutEffect(() => {
    const measure = () => {
      const view = uncovered();
      setRoom(view.bottom - view.top);
    };
    measure();
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    for (const covers of document.querySelectorAll('[data-covers]')) observer?.observe(covers);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, []);
  return room;
}

// What goes over the column's cards (heldCard.ts keeps the open one below it).
function ColumnStrip({ onHeight, children }: Pick<ColumnBoxProps, 'onHeight' | 'children'>) {
  const el = useRef<HTMLDivElement>(null);
  useReportedHeight(el, STRIP, false, onHeight);
  return (
    <div className="column-strip" ref={el}>
      {children}
    </div>
  );
}

// A box of the column, which reports its height whenever it changes, for the column to stack them.
function ColumnBox({ id, top, passage, folded, out, unplaced, opening, onHeight, children }: ColumnBoxProps) {
  const el = useRef<HTMLDivElement>(null);
  // A thread that gets a place, as all do once the page opened, shows there without sliding down the column.
  useLayoutEffect(() => jump(el.current!), [unplaced]);
  const held = !!opening;
  useHeldBox(el, opening, passage);
  useReportedHeight(el, id, held, onHeight);
  return (
    <div className={`column-box${folded ? ' folded' : ''}${out ? ' out' : ''}${held ? ' held' : ''}`} ref={el} style={{ top: held ? undefined : top }} inert={folded} aria-hidden={folded || undefined}>
      {children}
    </div>
  );
}

interface ThreadSheetProps extends NewRepliesProps {
  steps: Steps;
  thread: ShownThread;
  // The point being marked, which the button pulses with when it's the thread's.
  lost?: Lost;
  readOnly: boolean;
  actions: ThreadActions;
  glows: ReadonlyMap<string, unknown>;
  glowAgain: (keys: string[]) => void;
  // Previous or Next opened this thread.
  onStep: (t: ShownThread) => void;
  // Takes the doc to the thread's passage, or to where it was.
  onGoToPassage: () => void;
  onClose: () => void;
  minimized: boolean;
  onMinimize: (minimized: boolean) => void;
  full: boolean;
  onFull: (full: boolean) => void;
  onHeight: (height: number | undefined) => void;
  // The comment the sheet starts at, its top without one; a new object per opening.
  start: { comment?: string };
  // The bottom bar's height, while the sheet sits on it (Sheet).
  bar: number | undefined;
  actionsIn: HTMLElement | null;
}

// On a phone, a thread as a sheet over the doc, with the previous and next threads in the doc's order.
function ThreadSheet(props: ThreadSheetProps) {
  const { steps, thread, lost, readOnly, actions, glows, glowAgain, follows, onInView, newBelow, onNewBelow, onStep, onGoToPassage, onClose, minimized, onMinimize, full, onFull, onHeight, start, bar, actionsIn } = props;
  const box = useRef<HTMLElement>(null);
  const [replyFocus, setReplyFocus] = useState<{ show: true }>();
  // In the tap's own event: Safari on iOS opens the keyboard only for a focus given in it.
  const toReply = () => flushSync(() => setReplyFocus({ show: true }));
  const gone = lostPassage(thread, lost);
  // From the comment's top to the card's end, the reply box, so both show when they fit, as for a toast.
  const at = useMemo<SheetStart>(
    () => ({
      at: () => {
        const card = box.current?.querySelector('article.thread');
        const first = card && commentItem(card, start.comment);
        return first ? { top: first.getBoundingClientRect().top, bottom: card.getBoundingClientRect().bottom } : undefined;
      },
    }),
    [start],
  );
  return (
    <Sheet
      label="Thread"
      onClose={onClose}
      nav={
        <>
          {docAt(thread) !== undefined && (
            <button type="button" className="sheet-icon sheet-go" aria-label={goToLabel(gone)} title={`${goToLabel(gone)} (g)`} aria-keyshortcuts="g" onClick={onGoToPassage}>
              <GoToIcon lost={gone} />
            </button>
          )}
          <StepNav steps={steps} onStep={onStep} />
        </>
      }
      box={box}
      onHeight={onHeight}
      minimized={minimized}
      onMinimize={onMinimize}
      full={full}
      onFull={onFull}
      shows={thread.key}
      start={at}
      bar={bar}
      number={thread.id}
    >
      {/* Keyed by thread, so Previous and Next don't hand the reply being written to another thread. */}
      <ThreadCard
        key={thread.key}
        thread={thread}
        active
        readOnly={readOnly}
        glows={glows}
        scroller={box}
        glowAgain={glowAgain}
        follows={follows}
        onInView={(now) => onInView(thread.key, now)}
        newBelow={newBelow}
        onNewBelow={onNewBelow}
        cutQuote
        actionsIn={actionsIn}
        focusReply={replyFocus}
        onReplyFocusTaken={() => setReplyFocus(undefined)}
        {...actions}
      />
      <SheetJumps key={`jumps ${thread.key}`} sheet={box} onReply={toReply} />
    </Sheet>
  );
}
