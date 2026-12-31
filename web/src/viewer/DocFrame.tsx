// A doc rendered in the sandboxed frame: the app never renders a
// doc's markup itself. The frame takes the doc's full height, so the page scrolls as one.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';

import { appPath } from '../appPages';
import { checkFrameBuild } from '../build';
import type { Step } from '../shortcuts';
import { onTextSize, textSize } from '../textSize';
import type { ShownField } from '../editor/field';
import {
  parseFromFrame,
  type EditOpen,
  type BlockProblem,
  type DocView,
  type FrameBlock,
  type FrameGap,
  type FrameImage,
  type FlashRange,
  type FrameChange,
  type FrameFlash,
  type FrameStruck,
  type HighlightPosition,
  type Pointer,
  type Rect,
  type RenderFailure,
  type SourceHighlight,
  type SourceRange,
  type TapSelects,
  type ToFrame,
  type ViewSide,
} from '../frame/messages';
import { alignDocs } from './diff';
import { useDocImages, type DocImages } from './docImages';
import { FOCUS_BACK } from './keyboard';
import { PlaceholderDoc } from './PlaceholderDoc';
import { fragmentOf } from './links';
import { bringIntoView, scrolledByPage, scrollingPage, scrollToAnchor, uncovered } from './scroll';

const FRAME_PATH = appPath('/frame.html');

// A selection in the doc: a range of its markdown source, in UTF-16 code units, with its quote, the
// source text of that range, and where it is in the frame: its
// box, the edge of its focus end and its handles' boxes (FrameSelection).
export interface DocSelection {
  start: number;
  end: number;
  quote: string;
  // The markdown the frame drew when the selection was made, which the range and quote are of: the doc
  // may have changed since.
  source: string;
  rect: Rect;
  focus: Rect;
  handles: Rect[];
}

// Asks the frame to scroll a highlight or change into view within its diagram's or table's box. Each new
// object asks once, and again after a render, so one kept across renders doesn't scroll the box back.
export interface Reveal {
  id: string;
}

// Asks the frame to make the blocks holding these source ranges glow, and those at these points (a
// detached thread's), and, for a version that just arrived, the words it changed, and to show the passages
// and words it removed a moment before they go; each new object asks once.
export interface Flash {
  ranges: FlashRange[];
  points?: number[];
  words?: FlashRange[];
  removed?: FrameChange[];
  struck?: FrameStruck[];
}

function frameFlash({ ranges, points = [], words = [], removed = [], struck = [] }: Flash): FrameFlash {
  return { ranges, points, words, removed, struck };
}

// Asks the frame to pulse the strokes of a highlight, or to light up a linked passage; each new object asks once.
export interface Pulse {
  id: string;
}

// Asks the frame to select a range of the doc's markdown source, which it reports as a person's
// selection; each new object asks once.
export interface Select {
  start: number;
  end: number;
}

// Asks the frame to collapse its selection; each new object asks once.
export type Collapse = object;

// Asks the frame where these source ranges, and those points, are from the view once the owner's place is
// kept: above it, some of it in it, or below it.
// Each new object asks once, about the render shown when it's sent.
export interface SidesAsked {
  ranges: SourceRange[];
  points?: number[];
}

// Asks the frame for the box around what shows of a range of the doc's markdown source, in the render
// shown when it's sent; each new object asks once.
export interface BoundsAsked {
  start: number;
  end: number;
}

// Scrolls the page to what a link's fragment, decoded and without its #, names in the doc shown, as the
// frame's own links to a fragment do, or to a line, from 1, of the source view, which the frame marks;
// nothing when it names nothing. Each new object asks once.
export type Anchor = { fragment: string } | { line: number };

// The answer to a SidesAsked, in its order. boxes: the ranges' then the points', relative to the frame's
// top left corner, or null where one maps to nothing drawn.
export interface Sides {
  ranges: ViewSide[];
  points: ViewSide[];
  boxes: (Rect | null)[];
}

// What the frame drew of source: the blocks that failed, and the source ranges of the diagrams that drew.
export interface DrawnBlocks {
  source: string;
  failed: RenderFailure[];
  drawn: SourceRange[];
}

export interface DocFrameProps {
  // The doc's markdown.
  source: string;
  // Rendered, or as its markdown source; selections and highlights are source ranges either way.
  view?: DocView;
  // Source ranges to highlight; positions reports where they are.
  highlights?: SourceHighlight[];
  // What changed since the version compared against; positions reports where each change is too.
  changes?: FrameChange[];
  // Sent after source and changes, so it glows in the doc they render.
  flash?: Flash;
  // Sent after highlights, so it pulses the strokes they draw.
  pulse?: Pulse;
  // The id of the highlight outlined in ink.
  outline?: string;
  onSelection?: (selection: DocSelection | null) => void;
  // A link was clicked; the frame follows none. One to a fragment of this doc scrolls there instead.
  onLink?: (href: string) => void;
  anchor?: Anchor;
  // A highlight was clicked or tapped: an id the frame sent, which may be any.
  onHighlightClick?: (id: string) => void;
  // The doc was clicked or tapped away from any highlight that opens, a link or a button.
  onDocClick?: () => void;
  // What a tap on the doc on a touch screen leaves selected (ToFrame 'tap-selects').
  tapSelects?: TapSelects;
  reveal?: Reveal;
  select?: Select;
  collapse?: Collapse;
  // Where each highlight is, relative to the frame's top left corner, whenever the layout changes, and
  // the id of the reveal they answer, if any.
  onPositions?: (positions: HighlightPosition[], revealed?: string) => void;
  // Escape was pressed in the doc, which keeps its keys from the page.
  onEscape?: () => void;
  // The comment shortcut was pressed on this selection in the doc, before a render may have passed it
  // to onSelection's owner.
  onComment?: (selection: DocSelection) => void;
  // The shortcut to step to the next or previous thread, or unread thread, was pressed in the doc.
  onStep?: (step: Step) => void;
  // The shortcut to go to the open thread's passage was pressed in the doc.
  onGoToPassage?: () => void;
  // The shortcut to reply in the open thread was pressed in the doc.
  onReply?: () => void;
  // Once the diagrams of a render are drawn, which failed and which drew.
  onBlocks?: (blocks: DrawnBlocks) => void;
  // What each failed block offers, by the ids onBlocks gave.
  problems?: BlockProblem[];
  // Send to agent was tapped on a failed block onBlocks gave.
  onSendProblem?: (failure: RenderFailure) => void;
  // Sent after the render and flash, so it's answered in the doc they lay out.
  sides?: SidesAsked;
  onSides?: (asked: SidesAsked, sides: Sides) => void;
  // Sent after the render, so it's answered in the doc it lays out. The box is relative to the frame's top
  // left corner, or null where the range maps to nothing drawn.
  bounds?: BoundsAsked;
  onBounds?: (asked: BoundsAsked, rect: Rect | null) => void;
  // What the source is a version of: while it stays the same, a new source is a new version of the doc
  // shown, which keeps the owner's place. Another one,
  // or none, is the owner showing something else, which moves the doc as it lays out.
  versionOf?: object;
  // Whether the doc shown takes edits: a field shows only while it does.
  edits?: boolean;
  // The block open in a text field in place of it, fieldOf the page's
  // editor; its range in source. One field closes before another opens: a field given while one is
  // shown is that one, which keeps its text, caret and focus whatever draft it's given.
  edit?: ShownField;
  // The page shows the field's Cancel and Save in a bar of its own, as on a phone, so the field's strip
  // leaves them out.
  editBar?: boolean;
  // Saves the field shown, as its Save does, for Save pressed in the page's bar; each new object asks once.
  saveEdit?: object;
  // The rendered draft shows under the field, and Preview on its strip was pressed.
  editPreview?: boolean;
  onEditPreview?: (on: boolean) => void;
  // What the owner does in the field: types (a moment after they stop), saves with its text, cancels,
  // presses Escape.
  onEditDraft?: (text: string) => void;
  onEditSave?: (text: string) => void;
  onEditCancel?: () => void;
  onEditEscape?: () => void;
  // Edits are on for the field open alone: no other block opens, and no gap takes new text.
  editsHeld?: boolean;
  // Asks for the open field to show in view, with the focus; each new object asks once.
  showEdit?: object;
  // Asks for the open field's draft as it is now, which onEditDraft gets if it changed and then
  // onEditFlushed says; long when it's past what a doc holds, so not given. Each new object asks once.
  flushEdit?: object;
  onEditFlushed?: (long: boolean) => void;
  // Keep mine and Take theirs, on a field that shows a conflict.
  onEditKeepMine?: () => void;
  onEditTakeTheirs?: () => void;
  // Add here was pressed from the keyboard on the gap before the top-level block starting at offset in source, or
  // after the last block, at its end.
  onAdd?: (offset: number) => void;
  // What is under the mouse and has the focus; again when it changes or moves.
  onHover?: (hover: DocHover) => void;
  // The mouse came over the doc or left it (over), or points at another highlight or line of one: an id the frame
  // sent, which may be any, and the line's box, relative to the frame's top left corner.
  onPointed?: (over: boolean, at?: { id: string; line: Rect }) => void;
  // The edit shortcut was pressed in the doc, with the selection or caret at offset in source.
  onEditKey?: (offset: number) => void;
  // What the images the doc names by a path are opened with; without it, they show their alt text.
  images?: DocImages;
}

// The block or the gap between blocks under the mouse, if any, and the gap with the keyboard's focus, by offsets
// in the source drawn (FromFrame 'hover'). moved: which of the two the owner moved, unset when only the doc did.
export interface DocHover {
  source: string;
  block: FrameBlock | null;
  gap: FrameGap | null;
  focused: FrameGap | null;
  moved?: Pointer;
}

function editOpen(id: number, e: ShownField): EditOpen {
  const open: EditOpen = { id, start: e.range.start, end: e.range.end, text: e.text, draft: e.draft };
  if (e.block) open.block = e.block;
  if (e.state !== 'editing') open.state = e.state;
  if (e.reason !== undefined) open.reason = e.reason;
  if (e.conflict) open.conflict = e.conflict;
  if (e.unfocused) open.unfocused = true;
  if (e.rendered) open.rendered = true;
  if (e.marker !== undefined) open.marker = e.marker;
  return open;
}

// Where the frame lays a field out, and in which editor, and what its strip shows, as last told: a change to
// either is sent.
const layoutOf = (e: ShownField) => JSON.stringify([e.range.start, e.range.end, e.text, !!e.rendered]);
const stripOf = (e: ShownField) => JSON.stringify([e.state, e.reason, e.conflict]);

// The same bytes are the same array: an image drawn isn't sent again.
function sameImage(a: FrameImage | undefined, b: FrameImage): boolean {
  if (a?.state === 'drawn' && b.state === 'drawn') return a.content === b.content && a.type === b.type;
  return !!a && a.state !== 'drawn' && JSON.stringify(a) === JSON.stringify(b);
}

const NONE: SourceHighlight[] = [];
const NO_CHANGES: FrameChange[] = [];
const NO_PROBLEMS: BlockProblem[] = [];

export function DocFrame({
  source,
  view = 'rendered',
  highlights = NONE,
  changes = NO_CHANGES,
  flash,
  pulse,
  outline,
  reveal,
  select,
  collapse,
  onSelection,
  onLink,
  anchor,
  onHighlightClick,
  onDocClick,
  tapSelects = 'word',
  onPositions,
  onEscape,
  onComment,
  onStep,
  onGoToPassage,
  onReply,
  onBlocks,
  problems = NO_PROBLEMS,
  onSendProblem,
  sides,
  onSides,
  bounds,
  onBounds,
  versionOf,
  edits = false,
  editsHeld = false,
  showEdit,
  flushEdit,
  onEditFlushed,
  edit,
  editBar = false,
  saveEdit,
  editPreview = false,
  onEditPreview,
  onEditDraft,
  onEditSave,
  onEditCancel,
  onEditEscape,
  onEditKeepMine,
  onEditTakeTheirs,
  onAdd,
  onHover,
  onPointed,
  onEditKey,
  images,
}: DocFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  // The frame drew its first render: until then it is loading its scripts, and the placeholder shows.
  const [drawn, setDrawn] = useState(false);
  const [height, setHeight] = useState(0);
  // The frame shows one diagram or table alone and is pinned over the viewport.
  const [fullscreen, setFullscreen] = useState(false);
  // The doc navigated the frame to another page, which must not get the doc.
  const [navigated, setNavigated] = useState(false);
  const loads = useRef(0);
  const seq = useRef(0);
  // The source of the render seq names, which the source prop may have moved on from before the render
  // is sent.
  const rendered = useRef('');
  // The frame reports the selection right before the comment shortcut, in the same task.
  const selection = useRef<DocSelection | null>(null);
  // The failed blocks of the render shown, which a tap on Send to agent names by id.
  const failed = useRef<RenderFailure[]>([]);
  // The asks for sides not answered yet, by id.
  const sidesAsked = useRef(new Map<number, SidesAsked>());
  const sidesIds = useRef(0);
  // The asks for bounds not answered yet, by id.
  const boundsAsked = useRef(new Map<number, BoundsAsked>());
  const boundsIds = useRef(0);
  // The id of the last fragment asked for: only its answer scrolls, as a later click replaces an earlier one.
  const anchorAsked = useRef(0);
  // The field the frame was told to show, under the id the frame reports it by, the page's key of it, and its
  // strip as told.
  const field = useRef<{ id: number; key?: number; layout: string; strip: string }>(undefined);
  const fieldIds = useRef(0);
  // What the frame last asked to show of the field, from its top; each new object asks once.
  const [fieldNeeds, setFieldNeeds] = useState<{ top: number; bottom: number }>();
  // The frame has the mouse.
  const hovering = useRef(false);
  // The images the doc shown names by a path, as the frame last reported them.
  const [imageSrcs, setImageSrcs] = useState<string[]>([]);
  const { images: shownImages, show: showImage } = useDocImages(images, imageSrcs);
  const latest = useRef({ source, highlights, changes, edit, onSelection, onLink, onHighlightClick, onDocClick, onPositions, onEscape, onComment, onStep, onGoToPassage, onReply, onBlocks, onSendProblem, onSides, onBounds, onEditDraft, onEditSave, onEditCancel, onEditEscape, onEditKeepMine, onEditTakeTheirs, onEditFlushed, onEditPreview, onAdd, onHover, onPointed, onEditKey, showImage });
  useLayoutEffect(() => {
    latest.current = { source, highlights, changes, edit, onSelection, onLink, onHighlightClick, onDocClick, onPositions, onEscape, onComment, onStep, onGoToPassage, onReply, onBlocks, onSendProblem, onSides, onBounds, onEditDraft, onEditSave, onEditCancel, onEditEscape, onEditKeepMine, onEditTakeTheirs, onEditFlushed, onEditPreview, onAdd, onHover, onPointed, onEditKey, showImage };
  });

  // The view sent to the frame, which keeps the owner's place from it,
  // and the id of the last place the frame moved that this page took.
  const viewSent = useRef('');
  const moved = useRef(0);
  const posting = useRef<{ post: (m: ToFrame) => void; pinned: boolean }>({ post: () => {}, pinned: false });
  // Only when it changed, unless forced. Not while the frame is pinned over the viewport, where it shows
  // a block alone.
  const sendView = useRef((force = false) => {
    const el = frame.current;
    if (!el || posting.current.pinned) return;
    const box = el.getBoundingClientRect();
    const { top, bottom } = uncovered();
    const view = { top: top - box.top, bottom: Math.max(top, bottom) - box.top };
    const key = `${view.top} ${view.bottom}`;
    if (!force && key === viewSent.current) return;
    viewSent.current = key;
    posting.current.post({ kind: 'view', seq: seq.current, ...view, moved: moved.current });
  });
  // A fragment the frame's own link names, or the anchor prop's.
  const askAnchor = useRef((asked: Anchor) => {
    const id = ++anchorAsked.current;
    posting.current.post('line' in asked ? { kind: 'anchor', seq: seq.current, id, fragment: '', line: asked.line } : { kind: 'anchor', seq: seq.current, id, fragment: asked.fragment });
  });

  // Before the frame loads, so its first message isn't missed.
  useLayoutEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const m = parseFromFrame(e.data);
      if (!m) return;
      const { source, onSelection, onLink, onHighlightClick, onDocClick, onPositions, onEscape, onComment, onStep, onGoToPassage, onReply, onBlocks, onSendProblem, onSides, onBounds } =
        latest.current;
      if (
        m.kind === 'edit-draft' ||
        m.kind === 'edit-save' ||
        m.kind === 'edit-cancel' ||
        m.kind === 'edit-escape' ||
        m.kind === 'edit-keep-mine' ||
        m.kind === 'edit-take-theirs'
      ) {
        // About a field that closed since: dropped.
        if (m.id !== field.current?.id) return;
        const { onEditDraft, onEditSave, onEditCancel, onEditEscape, onEditKeepMine, onEditTakeTheirs } = latest.current;
        if (m.kind === 'edit-draft') onEditDraft?.(m.text);
        else if (m.kind === 'edit-save') onEditSave?.(m.text);
        else if (m.kind === 'edit-cancel') onEditCancel?.();
        else if (m.kind === 'edit-keep-mine') onEditKeepMine?.();
        else if (m.kind === 'edit-take-theirs') onEditTakeTheirs?.();
        else onEditEscape?.();
        return;
      }
      switch (m.kind) {
        case 'edit-preview':
          if (m.id === field.current?.id) latest.current.onEditPreview?.(m.on);
          break;
        case 'ready':
          checkFrameBuild(m.build);
          setReady(true);
          break;
        case 'height':
          // At once: what the frame answers next may scroll the page, which in a page still as tall as before
          // stops short.
          flushSync(() => setHeight(m.height));
          break;
        case 'link': {
          const fragment = fragmentOf(m.href);
          if (fragment === undefined) onLink?.(m.href);
          else askAnchor.current({ fragment });
          break;
        }
        case 'anchor':
          if (m.seq === seq.current && m.id === anchorAsked.current && m.rect && frame.current && !posting.current.pinned) {
            scrollToAnchor(frame.current, m.rect);
          }
          break;
        case 'highlight-click':
          onHighlightClick?.(m.id);
          break;
        case 'doc-click':
          onDocClick?.();
          break;
        case 'selection': {
          const s = m.selection;
          const drawn = rendered.current;
          selection.current = null;
          if (m.seq !== seq.current || (s && s.end > drawn.length)) return;
          // The quote comes from the source the viewer holds, not from the frame.
          selection.current = s && { ...s, quote: drawn.slice(s.start, s.end), source: drawn };
          onSelection?.(selection.current);
          break;
        }
        case 'positions':
          if (m.seq !== seq.current) return;
          // Each render reports positions once drawn, after the height it draws to. At once, as a reveal answered
          // scrolls the page, which the placeholder above the doc, gone later, would leave off the passage.
          flushSync(() => setDrawn(true));
          onPositions?.(m.positions, m.revealed);
          break;
        case 'fullscreen':
          // At once, as a place the frame moved may follow, which a pinned frame's page doesn't take.
          flushSync(() => setFullscreen(m.on));
          break;
        case 'escape':
          onEscape?.();
          break;
        case 'comment':
          if (selection.current) onComment?.(selection.current);
          break;
        case 'step':
          onStep?.({ to: m.to, unread: m.unread });
          break;
        case 'go-to-passage':
          onGoToPassage?.();
          break;
        case 'reply':
          onReply?.();
          break;
        case 'blocks': {
          if (m.seq !== seq.current) return;
          // A range past the source shown is none of its blocks.
          failed.current = m.failed.map((f) => (f.source && f.source.end > source.length ? { ...f, source: undefined } : f));
          onBlocks?.({ source, failed: failed.current, drawn: m.drawn.filter((d) => d.end <= source.length) });
          break;
        }
        case 'send-problem': {
          const f = m.seq === seq.current ? failed.current.find((f) => f.id === m.id) : undefined;
          if (f) onSendProblem?.(f);
          break;
        }
        case 'place': {
          // The height with it, so the page is tall enough for the scroll, and the scroll here rather than a
          // render later, so the doc shows moved for as few frames as can be. Not while the page scrolls to
          // something the owner asked for, which the frame reads the place from again once it ends,
          // nor at the page's top, where the owner reads the
          // doc from its start, though the review bar may cover a few pixels of it. Where the scroll goes is
          // taken before the height, as a doc that got shorter pulls the scroll up with it.
          const keep = !posting.current.pinned && !scrollingPage() && window.scrollY > 0;
          const top = window.scrollY + m.by;
          scrolledByPage();
          flushSync(() => setHeight(m.height));
          if (keep) window.scrollTo({ top, behavior: 'instant' });
          moved.current = m.id;
          sendView.current(true);
          break;
        }
        case 'sides': {
          const asked = sidesAsked.current.get(m.id);
          if (m.seq !== seq.current || !asked || m.ranges.length !== asked.ranges.length || m.points.length !== (asked.points?.length ?? 0)) return;
          sidesAsked.current.delete(m.id);
          onSides?.(asked, { ranges: m.ranges, points: m.points, boxes: m.boxes });
          break;
        }
        case 'edit-flushed':
          if (m.id === field.current?.id) latest.current.onEditFlushed?.(m.long);
          break;
        case 'edit-show':
          if (m.id === field.current?.id) setFieldNeeds({ top: m.top, bottom: m.bottom });
          break;
        case 'add':
          // Only an offset into the source given, which a newer one not drawn yet would have moved.
          if (m.seq === seq.current && rendered.current === source && m.offset <= source.length) latest.current.onAdd?.(m.offset);
          break;
        case 'edit':
          if (m.seq === seq.current && rendered.current === source && m.offset <= source.length) latest.current.onEditKey?.(m.offset);
          break;
        case 'hover': {
          const drawn = rendered.current;
          if (m.seq === seq.current) latest.current.onHover?.({ source: drawn, block: m.block, gap: m.gap, focused: m.focused, moved: m.moved });
          break;
        }
        case 'pointed':
          hovering.current = m.over;
          // Off a highlight, whichever render it's about: the frame says so once.
          latest.current.onPointed?.(m.over, m.seq === seq.current && m.id !== null && m.line ? { id: m.id, line: m.line } : undefined);
          break;
        case 'bounds': {
          const asked = boundsAsked.current.get(m.id);
          if (m.seq !== seq.current || !asked) return;
          boundsAsked.current.delete(m.id);
          onBounds?.(asked, m.rect);
          break;
        }
        case 'images':
          setImageSrcs(m.srcs);
          break;
        case 'show-image':
          latest.current.showImage(m.src);
          break;
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const post = (m: ToFrame) => {
    // The frame's origin is opaque, so no target origin names it.
    if (!navigated) frame.current?.contentWindow?.postMessage(m, '*');
  };

  // Before the render, so the frame draws the doc and its diagrams at that size from the start.
  const size = useSyncExternalStore(onTextSize, textSize);
  useEffect(() => {
    if (ready) post({ kind: 'text-size', seq: seq.current, size });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, size]);

  // How each image shows, as last told, for the doc of from: only what changed is sent, so an image's bytes
  // cross once. Another from starts over, before the render of its doc, as the same src may name another file
  // there.
  const imagesSent = useRef<{ from?: string; bySrc: Map<string, FrameImage> }>({ bySrc: new Map() });
  const imagesFrom = images?.from;
  useEffect(() => {
    if (!ready) return;
    const reset = imagesSent.current.from !== imagesFrom;
    if (reset) imagesSent.current = { from: imagesFrom, bySrc: new Map() };
    const { bySrc } = imagesSent.current;
    const changed = shownImages.filter((i) => !sameImage(bySrc.get(i.src), i));
    if (!reset && changed.length === 0) return;
    for (const i of changed) bySrc.set(i.src, i);
    post({ kind: 'images', seq: seq.current, reset, images: changed });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, imagesFrom, shownImages]);

  // What the source was a version of before this commit, the view rendered last, and the last flash given,
  // sent or not.
  const versionOfBefore = useRef(versionOf);
  const renderedView = useRef(view);
  const flashGiven = useRef(flash);
  const changesSent = useRef(changes);
  useEffect(() => {
    if (!ready) return;
    const older = rendered.current;
    const follows = seq.current > 0 && !!versionOf && versionOf === versionOfBefore.current && view === renderedView.current;
    // A flash given with the source is the new version's own.
    const own = flash !== flashGiven.current ? flash : undefined;
    flashGiven.current = flash;
    seq.current++;
    rendered.current = source;
    renderedView.current = view;
    changesSent.current = latest.current.changes;
    // The field open goes with the render, so the frame lays it out in the new doc at once.
    // Not a field that takes the place of the one open, which opens in the new doc below.
    const shown = field.current;
    const open = shown && latest.current.edit?.key === shown.key ? latest.current.edit : undefined;
    field.current = shown && open && { ...shown, layout: layoutOf(open), strip: stripOf(open) };
    post({
      kind: 'render',
      seq: seq.current,
      source,
      view,
      highlights: latest.current.highlights,
      changes: latest.current.changes,
      ...(follows && { edits: alignDocs(older, source) }),
      ...(own && { flash: frameFlash(own) }),
      ...(shown && open && { edit: editOpen(shown.id, open) }),
    });
    failed.current = [];
    // The frame answers none about an earlier render.
    sidesAsked.current.clear();
    boundsAsked.current.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, source, view]);
  useEffect(() => {
    versionOfBefore.current = versionOf;
  });

  // After the render, whose seq it carries. The frame keeps it across renders, and starts at the word.
  const tapSelectsSent = useRef<TapSelects>('word');
  useEffect(() => {
    if (!ready || tapSelectsSent.current === tapSelects) return;
    tapSelectsSent.current = tapSelects;
    post({ kind: 'tap-selects', seq: seq.current, selects: tapSelects });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, tapSelects]);

  // After the render, like tap-selects, and before the field, which opens only while edits are on.
  const editsSent = useRef({ edits: false, editBar: false, editPreview: false, held: false });
  useEffect(() => {
    const sent = editsSent.current;
    const held = edits && editsHeld;
    if (!ready || (sent.edits === edits && sent.editBar === editBar && sent.editPreview === editPreview && sent.held === held)) return;
    editsSent.current = { edits, editBar, editPreview, held };
    post({ kind: 'edits', seq: seq.current, on: edits, ...(editBar && { bar: true }), ...(editPreview && { preview: true }), ...(held && { held: true }) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, edits, editBar, editPreview, editsHeld]);

  // By its moves: Chrome doesn't tell the page that the mouse went into the sandboxed frame, so what it's
  // over next may be what the page had it over already, which it enters again without an event.
  useEffect(() => {
    const moved = (e: PointerEvent) => {
      if (!hovering.current || e.target === frame.current) return;
      hovering.current = false;
      // Without waiting for the frame to say so.
      latest.current.onPointed?.(false);
      post({ kind: 'mouse-left', seq: seq.current });
    };
    document.addEventListener('pointermove', moved, { passive: true });
    return () => document.removeEventListener('pointermove', moved);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A field opened, closed, or its strip changed. A render sends the field it lays out itself. With edits
  // off the frame shows none, so turning them on opens the field again, with its draft and strip.
  useEffect(() => {
    if (!ready) return;
    const shown = field.current;
    if (!edit || !edits) {
      if (shown) post({ kind: 'edit-close', seq: seq.current, id: shown.id });
      field.current = undefined;
      return;
    }
    const layout = layoutOf(edit);
    const strip = stripOf(edit);
    if (!shown || shown.key !== edit.key) {
      field.current = { id: ++fieldIds.current, key: edit.key, layout, strip };
      // The owner types in it next: the frame takes the keyboard from the page.
      if (!edit.unfocused) frame.current?.focus({ preventScroll: true });
      post({ kind: 'edit-open', seq: seq.current, ...editOpen(field.current.id, edit) });
      return;
    }
    // Its block moved without a render, as a conflict refused on a version the page already shows moves it
    // to the passage now: the frame lays the same field out there, keeping what was typed in it.
    if (shown.layout !== layout) {
      field.current = { ...shown, layout, strip };
      post({ kind: 'edit-open', seq: seq.current, ...editOpen(shown.id, edit) });
      return;
    }
    if (shown.strip === strip) return;
    shown.strip = strip;
    const f = shown;
    post({
      kind: 'edit-strip',
      seq: seq.current,
      id: f.id,
      state: edit.state,
      ...(edit.reason !== undefined && { reason: edit.reason }),
      ...(edit.conflict && { conflict: edit.conflict }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, edits, edit, source, view]);

  // After the field, which may have just opened.
  const showAsked = useRef<object>(undefined);
  useEffect(() => {
    if (!ready || !showEdit || showAsked.current === showEdit) return;
    showAsked.current = showEdit;
    if (!field.current) return;
    frame.current?.focus({ preventScroll: true });
    post({ kind: 'edit-reveal', seq: seq.current, id: field.current.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, showEdit]);

  const flushAsked = useRef<object>(undefined);
  useEffect(() => {
    if (!ready || !flushEdit || flushAsked.current === flushEdit) return;
    flushAsked.current = flushEdit;
    if (field.current) post({ kind: 'edit-flush', seq: seq.current, id: field.current.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, flushEdit]);

  const saveAsked = useRef<object>(undefined);
  useEffect(() => {
    if (!ready || !saveEdit || saveAsked.current === saveEdit) return;
    saveAsked.current = saveEdit;
    if (field.current) post({ kind: 'edit-press-save', seq: seq.current, id: field.current.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, saveEdit]);

  useEffect(() => {
    if (ready) post({ kind: 'problems', seq: seq.current, problems });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [problems]);

  useEffect(() => {
    if (ready) post({ kind: 'highlight', seq: seq.current, highlights });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlights]);

  // Not again after a render that sent them: laying them out anew would end the passages it has leaving.
  useEffect(() => {
    if (ready && changes !== changesSent.current) post({ kind: 'changes', seq: seq.current, changes });
    changesSent.current = changes;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changes]);

  // Dropped before the frame is ready: its first render is the doc as the page opens with it.
  useEffect(() => {
    if (flash === flashGiven.current) return;
    flashGiven.current = flash;
    if (ready && flash) post({ kind: 'flash', seq: seq.current, ...frameFlash(flash) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flash]);

  useEffect(() => {
    if (ready && pulse) post({ kind: 'pulse', seq: seq.current, id: pulse.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pulse]);

  const outlineSent = useRef<string>(undefined);
  useEffect(() => {
    if (!ready || outlineSent.current === outline) return;
    outlineSent.current = outline;
    post({ kind: 'outline', seq: seq.current, id: outline ?? null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, outline]);

  useEffect(() => {
    if (!ready || !sides) return;
    const id = ++sidesIds.current;
    sidesAsked.current.set(id, sides);
    post({ kind: 'sides', seq: seq.current, id, ranges: sides.ranges, points: sides.points ?? [] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, sides]);

  useEffect(() => {
    if (!ready || !bounds) return;
    const id = ++boundsIds.current;
    boundsAsked.current.set(id, bounds);
    post({ kind: 'bounds', seq: seq.current, id, start: bounds.start, end: bounds.end });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, bounds]);

  // After the render, whose doc it's in, and once the frame drew it, after the height it draws to, so the page
  // can scroll that far: a doc the frame is drawing answers before it says its height.
  const anchored = useRef<Anchor>(undefined);
  useEffect(() => {
    if (!ready || !drawn || !anchor || anchored.current === anchor) return;
    anchored.current = anchor;
    askAnchor.current(anchor);
  }, [ready, drawn, anchor]);

  // After the effects above, which post what it names first. A request that comes back, as a change's
  // does when the thread opened over it closes, isn't asked again in the same render.
  const asked = useRef(new WeakMap<Reveal, number>());
  useEffect(() => {
    if (!ready || !reveal || asked.current.get(reveal) === seq.current) return;
    const again = asked.current.has(reveal);
    asked.current.set(reveal, seq.current);
    post({ kind: 'reveal', seq: seq.current, id: reveal.id, ...(again && { again }) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, source, view, reveal]);

  // After the render above, which the range is in.
  const selected = useRef<Select>(undefined);
  useEffect(() => {
    if (!ready || !select || selected.current === select) return;
    selected.current = select;
    post({ kind: 'select', seq: seq.current, start: select.start, end: select.end });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, select]);

  const collapsed = useRef<Collapse>(undefined);
  useEffect(() => {
    if (!ready || !collapse || collapsed.current === collapse) return;
    collapsed.current = collapse;
    post({ kind: 'collapse', seq: seq.current });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, collapse]);

  // Once the frame has the height it grew to. At once, so what the owner types never shows out of view.
  useLayoutEffect(() => {
    const el = frame.current;
    if (!el || !fieldNeeds || posting.current.pinned) return;
    const { top } = el.getBoundingClientRect();
    bringIntoView(top + fieldNeeds.top, top + fieldNeeds.bottom, undefined, undefined, true);
  }, [fieldNeeds]);

  const pinned = fullscreen && !navigated;
  // The page behind doesn't scroll while the frame covers it.
  useEffect(() => {
    if (!pinned) return;
    document.documentElement.classList.add('doc-fullscreen');
    return () => document.documentElement.classList.remove('doc-fullscreen');
  }, [pinned]);

  useLayoutEffect(() => {
    posting.current = { post, pinned };
  });

  // ⋯ gave the frame the focus back: the field in it takes it, if it had it.
  useEffect(() => {
    const el = frame.current;
    const focus = () => {
      if (field.current) posting.current.post({ kind: 'edit-focus', seq: seq.current, id: field.current.id });
    };
    el?.addEventListener(FOCUS_BACK, focus);
    return () => el?.removeEventListener(FOCUS_BACK, focus);
  }, []);

  // The view changes as the page scrolls, the window or its visual viewport resizes, the page above the
  // frame lays out anew, or a bar or sheet that covers the window comes, goes or moves.
  useEffect(() => {
    if (!ready || pinned) return;
    const send = () => sendView.current();
    let next = 0;
    const soon = () => {
      if (!next) next = requestAnimationFrame(() => ((next = 0), send()));
    };
    sendView.current(true);
    window.addEventListener('scroll', send, { passive: true });
    window.addEventListener('resize', soon);
    window.visualViewport?.addEventListener('resize', soon);
    window.visualViewport?.addEventListener('scroll', soon);
    const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(soon);
    resized?.observe(document.body);
    const mutated = new MutationObserver(soon);
    mutated.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-covers', 'class', 'style', 'hidden'] });
    return () => {
      cancelAnimationFrame(next);
      window.removeEventListener('scroll', send);
      window.removeEventListener('resize', soon);
      window.visualViewport?.removeEventListener('resize', soon);
      window.visualViewport?.removeEventListener('scroll', soon);
      resized?.disconnect();
      mutated.disconnect();
    };
  }, [ready, pinned]);

  if (navigated) {
    return (
      <p role="alert" className="notice">
        This doc tried to leave the page it's shown in, so it isn't shown. Reload the page to show it again.
      </p>
    );
  }
  // The slot keeps the doc's place in the page while the frame is pinned over the viewport. The frame
  // stays the same element, with the same sandbox, either way: it isn't loaded again.
  return (
    <>
      {!drawn && <PlaceholderDoc>Opening the doc…</PlaceholderDoc>}
      <div className="doc-frame-slot" style={{ height }}>
        <iframe
          ref={frame}
          className={pinned ? 'doc-frame fullscreen' : 'doc-frame'}
          src={FRAME_PATH}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          title="Doc"
          // For useKeyboardOpen: the owner's typing is in the frame.
          data-editing={edits && edit ? '' : undefined}
          style={pinned ? undefined : { height }}
          onLoad={() => {
            if (++loads.current > 1) setNavigated(true);
          }}
        />
      </div>
    </>
  );
}
