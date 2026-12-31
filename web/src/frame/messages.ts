// The messages between the viewer and the sandboxed frame that renders a doc.
// The frame holds an untrusted doc, and whatever script ran there
// could post anything, so each side takes only these kinds, with these fields, and drops the rest.
import { BLOCK_KINDS, type BlockKind } from '../editor/blockAt';
import { TEXT_SIZES, type TextSize } from '../textSize';

// How a highlighted source range looks: a thread's passage, the open thread's, a new comment's draft's,
// marked as the open thread's but for its outline, a resolved thread's (not painted, only reported where it
// is), a passage a comment links, or a point where a detached thread's or a linked passage was, given as an
// empty range at it: neither painted nor clicked, only reported, a point at the line it's on.
export const HIGHLIGHT_KINDS = ['thread', 'open', 'draft', 'resolved', 'passage', 'point'] as const;
export type HighlightKind = (typeof HIGHLIGHT_KINDS)[number];

// How the frame shows the doc: rendered, or as its markdown source, which is text and never markup.
export const DOC_VIEWS = ['rendered', 'source'] as const;
export type DocView = (typeof DOC_VIEWS)[number];

// A range of the doc's markdown source to highlight, in UTF-16 code units. A click on an opens one
// that's painted is reported as a highlight-click. Its marker strokes are generated from seed, which is
// the same for a thread wherever it's shown, unlike id.
export interface SourceHighlight {
  id: string;
  seed: string;
  kind: HighlightKind;
  start: number;
  end: number;
  opens?: boolean;
  // An edit conflict's passage, hatched apart from comments'.
  conflict?: boolean;
}

// A passage that changed since the version compared against: its range in the source shown, empty
// where text was only removed, and the source it replaced, which the frame shows struck through where
// it was. Where it is comes back in positions, under its id.
export interface FrameChange {
  id: string;
  start: number;
  end: number;
  removed: string;
  // What it changed of the frontmatter's properties, which the rendered doc shows instead of the lines.
  properties?: PropertyChange[];
}

// Text removed from the frontmatter's card, as it read: a key with its value or a list's item, shown before (or
// after) the one that starts at at in the source; or the value of the key that starts there.
export interface RemovedProperty {
  part: 'row' | 'item' | 'value';
  at: number;
  after?: boolean;
  // A row's.
  key?: string;
  text: string;
}

// One place of the frontmatter's properties that changed: the source of what is new there, and what it replaced.
export interface PropertyChange {
  marks: SourceRange[];
  removed: RemovedProperty[];
}

// A range of the doc's markdown source, in UTF-16 code units.
export interface FlashRange {
  start: number;
  end: number;
}

// What a new version of the doc replaced: the older source's text from from to to, with its own from start
// to end.
export interface SourceEdit {
  from: number;
  to: number;
  start: number;
  end: number;
}

export const RUN_MARKS = ['emphasis', 'strong', 'delete', 'code', 'link', 'sup'] as const;
export type Mark = (typeof RUN_MARKS)[number];

// Text as it reads, marked up as marks say, the outermost first.
export interface Run {
  text: string;
  marks: Mark[];
}

// Words or code lines removed from a block that stays: where they were in the newer source, that block's
// range there, and how they read, with what set them apart from the text around.
export interface FrameStruck {
  at: number;
  block: SourceRange;
  runs: Run[];
}

// The blocks holding ranges, and those at points (source offsets, placed as a 'point' highlight is), glow
// once. For a version that just arrived, the text of words glows, rather than its blocks, the passages
// removed show a moment, then close, and struck shows as long, in its block, then goes.
export interface FrameFlash {
  ranges: FlashRange[];
  points: number[];
  words: FlashRange[];
  removed: FrameChange[];
  struck: FrameStruck[];
}

// In CSS pixels, from the frame's top and the doc column's left edge, past the gutter the frame has on its
// left: the page lays the column out there, and the frame doesn't scroll.
export interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

// rects: a line's for each of a passage's lines, or the line a point is at.
export interface HighlightPosition {
  id: string;
  rects: Rect[];
}

// A selection in the frame, as a range of the doc's markdown source. rect is its box; focus is the edge
// of the selected character next to where it ends, the end the pointer let go at (zero wide: the
// character's right edge going forward, its left edge going backward). handles are the boxes of the
// selection's handles that take the pointer, which the Comment button stays off.
export interface FrameSelection {
  start: number;
  end: number;
  rect: Rect;
  focus: Rect;
  handles: Rect[];
}

// A block Edit opens, by a source offset in it, and its box, made taller around the middle of a block thinner than
// the mouse can keep to, as a thematic break's line.
export interface FrameBlock {
  offset: number;
  rect: Rect;
}

// A gap between top-level blocks, where new text goes, by the offset an 'add' there names. middle is its middle,
// and top to bottom where the mouse counts as in it, from the frame's top; at the doc's top and bottom, they may
// be past the frame's edges.
export interface FrameGap {
  offset: number;
  middle: number;
  top: number;
  bottom: number;
}

// What the owner points at a block or a gap with.
export const POINTERS = ['mouse', 'focus'] as const;
export type Pointer = (typeof POINTERS)[number];

// What the frame draws that can fail to draw.
export const RENDER_BLOCKS = ['mermaid'] as const;
export type RenderBlock = (typeof RENDER_BLOCKS)[number];

// A range of the doc's markdown source, in UTF-16 code units.
export interface SourceRange {
  start: number;
  end: number;
}

// A block the frame couldn't draw, under an id of the frame's for this render, with what the renderer
// said. source is where it is in the doc shown; unset for one in a passage shown as removed, which isn't
// in the doc.
export interface RenderFailure {
  id: string;
  block: RenderBlock;
  error: string;
  source?: SourceRange;
}

// What the page offers on a failed block: sending it to the agent, saying it was sent, or why the instance
// refused it.
export const PROBLEM_STATES = ['offer', 'sent', 'refused'] as const;
export type ProblemState = (typeof PROBLEM_STATES)[number];

export interface BlockProblem {
  id: string;
  state: ProblemState;
  // Why the instance refused this page's report, as the page words it (commandRefusal), when refused.
  message?: string;
}

export const TAP_SELECTS = ['sentence', 'nothing', 'word'] as const;
export type TapSelects = (typeof TAP_SELECTS)[number];

// A block the owner edits in place, in a text field where it was: its
// range in the source shown, empty for new text between blocks, its source, what the strip names it, and
// the draft to show when it isn't the source, as when a kept draft opens again, and what its strip shows
// when it isn't editing, as a field laid out anew under a save shows. id names the field: the page opens
// each one under a new id, which what the frame reports about it carries. An unfocused one leaves the focus
// where it is: the owner didn't ask for it, as when a kept draft opens with the review. A rendered one is
// edited as the doc reads, in the rendered view, with no preview; the page decides which, so the frame and
// the page's bar agree. New text after a list item has the new item's
// marker, which says which list it goes in.
export interface EditOpen {
  id: number;
  start: number;
  end: number;
  text: string;
  block?: BlockKind;
  draft?: string;
  state?: EditState;
  reason?: string;
  conflict?: EditConflict;
  unfocused?: boolean;
  rendered?: boolean;
  marker?: string;
}

// A save refused as a conflict, settled by hand in the field: the
// passage as it is now, in version, marked with the changes since the owner started as Show changes marks
// them, and the owner's text, which Keep mine saves. The field holds the owner's text, merged by hand.
export interface EditConflict {
  version: number;
  now: { text: string; mark?: 'removed' | 'added' }[];
  mine: string;
}

// What the field's strip shows: the field being edited, its save under way, the reason it was refused, or
// that its passage was removed since it opened, so it saves only as new text there.
export const EDIT_STATES = ['editing', 'saving', 'refused', 'removed'] as const;
export type EditState = (typeof EDIT_STATES)[number];

// Where something in the doc is from the view: above it, some of it in it, or below it.
export const VIEW_SIDES = ['above', 'in', 'below'] as const;
export type ViewSide = (typeof VIEW_SIDES)[number];

// The images OpenFile answers with, which the frame draws.
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

// OpenFile's limit on an image (internal/files).
export const MAX_IMAGE = 8 << 20;

// How an image the doc names by a path shows, by its src as
// the doc writes it: drawn from the bytes the viewer got through OpenFile; its alt text with Show image,
// for a file that asks, which the owner pressed (asking) or not, with why the last press didn't ask; its
// alt text, waiting for the owner's approval, with the approval page's address; or its alt text alone,
// which is how an image the viewer said nothing about shows.
export const IMAGE_STATES = ['drawn', 'asks', 'asking', 'waiting', 'none'] as const;
export type ImageState = (typeof IMAGE_STATES)[number];

export type FrameImage =
  | { src: string; state: 'drawn'; type: ImageType; content: Uint8Array }
  | { src: string; state: 'asks' | 'asking'; note?: string }
  | { src: string; state: 'waiting'; approvalUrl?: string }
  | { src: string; state: 'none' };

// Viewer → frame. seq numbers each render; what the frame reports carries the seq of the render it's
// about, so the viewer drops what's about an earlier one.
export type ToFrame =
  // edits, for a new version of the doc shown in the same view, are what it changed of the source drawn, in
  // order, all of them, which the frame keeps the owner's place through.
  // flash is the version's own when it arrived with it, so the frame lays out the passages
  // it removed with it. edit is the field open, sent again where its block is in this source: the frame
  // keeps the field's text, caret and focus through the render, and drops a field the render doesn't name.
  | {
      kind: 'render';
      seq: number;
      source: string;
      view: DocView;
      highlights: SourceHighlight[];
      changes: FrameChange[];
      edits?: SourceEdit[];
      flash?: FrameFlash;
      edit?: EditOpen;
    }
  | { kind: 'highlight'; seq: number; highlights: SourceHighlight[] }
  | { kind: 'changes'; seq: number; changes: FrameChange[] }
  // Scrolls the diagram or table boxes a highlight or change is in so it shows, for the viewer to bring
  // it into view, and opens the frontmatter's closed properties that hold it. again: it was asked before, and is
  // again for a render since, so properties the owner closed meanwhile stay closed.
  | { kind: 'reveal'; seq: number; id: string; again?: boolean }
  | ({ kind: 'flash'; seq: number } & FrameFlash)
  // The strokes of the highlight id pulse once. A linked passage, which has none, lights up (followed.ts).
  | { kind: 'pulse'; seq: number; id: string }
  // The highlight to outline in ink, for the mouse is on it or on its thread's card, or null for none: kept across
  // renders, and nothing for one that isn't drawn.
  | { kind: 'outline'; seq: number; id: string | null }
  // Selects a range of the source as a person would, and reports it as a selection.
  | { kind: 'select'; seq: number; start: number; end: number }
  // Collapses the selection, once Comment was pressed on it, so the draft's highlight replaces its strokes.
  | { kind: 'collapse'; seq: number }
  // What each failed block offers, by the ids blocks reported; one not listed offers nothing.
  | { kind: 'problems'; seq: number; problems: BlockProblem[] }
  // What a tap on a touch screen, away from a highlight, leaves selected: the sentence under it, for the
  // viewer to offer Comment there; nothing, dropping the word the browser selects of it; or that word, as
  // a desktop leaves it. The word until set.
  | { kind: 'tap-selects'; seq: number; selects: TapSelects }
  // Whether the doc shown takes edits, kept across renders like tap-selects: off until set. A field opens
  // only while they're on, and turning them off closes it. bar: the viewer shows the field's Cancel, Save and
  // Preview in a bar of its own, as on a phone, so its strip leaves them out, and the block's kind with them.
  // preview: the rendered draft shows under the field. held: no block opens but the field open already, so
  // no block or gap is reported under the mouse or with the focus.
  | { kind: 'edits'; seq: number; on: boolean; bar?: boolean; preview?: boolean; held?: boolean }
  // Turns a block into a field, in the render seq names.
  | ({ kind: 'edit-open'; seq: number } & EditOpen)
  // What the strip of the field id shows; reason is a refusal's, as the page words it, and conflict the
  // conflict the field shows, if any.
  | { kind: 'edit-strip'; seq: number; id: number; state: EditState; reason?: string; conflict?: EditConflict }
  // Puts the block of the field id back.
  | { kind: 'edit-close'; seq: number; id: number }
  // The viewer gave the frame the focus back: the field id takes it, if the focus left the frame from it.
  | { kind: 'edit-focus'; seq: number; id: number }
  // Save was pressed in the viewer's bar for the field id: the frame saves it as the strip's Save does.
  | { kind: 'edit-press-save'; seq: number; id: number }
  // Another block was asked for while the field id is open: the frame reports its draft as it is now, and then
  // that it did (edit-flushed), as the last words typed are reported a moment later.
  | { kind: 'edit-flush'; seq: number; id: number }
  // The owner went back to the field id: it takes the focus, and the frame asks for what it needs in view.
  | { kind: 'edit-reveal'; seq: number; id: number }
  // The text size chosen on the device, which the frame sets on its own root, as the page does on its
  // own: a root in a sandboxed frame takes nothing from the page's. Not about a render, so it's taken
  // whatever its seq, before the first render too. The default until set.
  | { kind: 'text-size'; seq: number; size: TextSize }
  // The view: the part of the window nothing covers, from its top to its bottom in the frame's coordinates,
  // beyond the frame's edges where the window shows more than the doc.
  // moved is the id of the last place the viewer took, so the frame counts those it sent since as still to
  // come. Not about a render, so it's taken whatever its seq.
  | { kind: 'view'; seq: number; top: number; bottom: number; moved: number }
  // The mouse left the frame for the page, which Chrome doesn't tell a sandboxed frame. Not about a render,
  // so it's taken whatever its seq.
  | { kind: 'mouse-left'; seq: number }
  // Asks where each range and point of the source is from the view once the place is kept, answered by
  // a 'sides' of the same id.
  | { kind: 'sides'; seq: number; id: number; ranges: SourceRange[]; points: number[] }
  // Asks for the box around what shows of a range of the source, answered by a 'bounds' of the same id.
  | { kind: 'bounds'; seq: number; id: number; start: number; end: number }
  // Asks for the box of what a link's fragment, decoded and without its #, names in the doc shown, for the
  // viewer to scroll there; answered by an 'anchor' of the same id. With a line, from 1, the source view's
  // row of that line instead, which the frame marks until it renders another source.
  | { kind: 'anchor'; seq: number; id: number; fragment: string; line?: number }
  // How the images listed show from now on, in every render: those not listed show as before, or, after
  // reset, as nothing was said of them. Not about a render, so it's taken whatever its seq.
  | { kind: 'images'; seq: number; reset: boolean; images: FrameImage[] };

// Frame → viewer.
export type FromFrame =
  // Its shape stays the same from build to build, so a page tells a frame of another build by it.
  | { kind: 'ready'; build: string }
  | { kind: 'height'; height: number }
  | { kind: 'selection'; seq: number; selection: FrameSelection | null }
  | { kind: 'link'; href: string }
  // A single click or tap on the opens highlight id, the shortest where several are under it.
  | { kind: 'highlight-click'; id: string }
  // A single click or tap on the doc under no opens highlight, that isn't on a link or a button.
  | { kind: 'doc-click' }
  // revealed is the id of the reveal these positions answer: until then, a highlight asked to be
  // revealed may still be scrolled out of its box, its rects clipped to the box's edge.
  | { kind: 'positions'; seq: number; positions: HighlightPosition[]; revealed?: string }
  // The frame shows one diagram or table alone and asks to be pinned over the whole viewport, or puts
  // it back: no Fullscreen API, which would need a new permission on the frame.
  | { kind: 'fullscreen'; on: boolean }
  // Escape was pressed in the frame and nothing there used it, so it's the viewer's.
  | { kind: 'escape' }
  // The comment shortcut was pressed in the frame, with the selection it's about reported before it.
  | { kind: 'comment' }
  // The shortcut to step to the next or previous thread, or unread thread, was pressed in the frame.
  | { kind: 'step'; to: 'next' | 'previous'; unread: boolean }
  // The shortcut to go to the open thread's passage was pressed in the frame.
  | { kind: 'go-to-passage' }
  // The shortcut to reply in the open thread was pressed in the frame.
  | { kind: 'reply' }
  // Once the diagrams of a render are drawn, those that failed and the source ranges of those that drew,
  // in the doc shown.
  | { kind: 'blocks'; seq: number; failed: RenderFailure[]; drawn: SourceRange[] }
  // Send to agent was tapped on the failed block id.
  | { kind: 'send-problem'; seq: number; id: string }
  // A re-layout the owner didn't cause moved the place by by px, and the doc is now height px tall: the
  // viewer scrolls the window by as much, at once, for what the owner reads to stay put. id numbers it,
  // for the viewer's 'view' to say it took it.
  | { kind: 'place'; id: number; by: number; height: number }
  // Where the ranges and points a 'sides' asked about are from the view, in its order, and their boxes,
  // the ranges' then the points', relative to the frame's top left corner, or null where one maps to
  // nothing drawn.
  | { kind: 'sides'; seq: number; id: number; ranges: ViewSide[]; points: ViewSide[]; boxes: (Rect | null)[] }
  // The box a 'bounds' asked about, or null where the range maps to nothing drawn.
  | { kind: 'bounds'; seq: number; id: number; rect: Rect | null }
  // The box of what an 'anchor' asked about, or null where the fragment names nothing drawn.
  | { kind: 'anchor'; seq: number; id: number; rect: Rect | null }
  // The text of the field id as the owner types, a moment after they stop, and before any of the others
  // about it.
  | { kind: 'edit-draft'; id: number; text: string }
  // Save on the field id's strip, or its shortcut, with the field's text.
  | { kind: 'edit-save'; id: number; text: string }
  | { kind: 'edit-cancel'; id: number }
  // Keep mine or Take theirs on the strip of the field id, which shows a conflict.
  | { kind: 'edit-keep-mine'; id: number }
  | { kind: 'edit-take-theirs'; id: number }
  // Escape was pressed in the field id, which the frame's own Escape leaves alone.
  | { kind: 'edit-escape'; id: number }
  // Preview was pressed on the strip of the field id, to show the preview or not.
  | { kind: 'edit-preview'; id: number; on: boolean }
  // The owner typed in the field id, or the keyboard opened over it, and what it needs in view, from top to
  // bottom in the frame, isn't all there: the viewer scrolls to it.
  | { kind: 'edit-show'; id: number; top: number; bottom: number }
  // The answer to edit-flush, after the draft. long: the text is past a doc's bound, so it wasn't reported.
  | { kind: 'edit-flushed'; id: number; long: boolean }
  // Add here was pressed, by the keyboard, on the gap before the top-level block starting at offset, or after the last
  // block, at its end.
  | { kind: 'add'; seq: number; offset: number }
  // In a doc that takes edits, the block under the mouse that Edit would open, or the gap under it, both null
  // when it's on neither, as over the field open; and the gap whose button has the focus: again when any moves.
  // moved is which of the two the owner moved, unset when only the doc did.
  | { kind: 'hover'; seq: number; block: FrameBlock | null; gap: FrameGap | null; focused: FrameGap | null; moved?: Pointer }
  // The mouse came over the doc or left it (over), or moved onto another highlight that a click there would open, or
  // another of its lines: the highlight's id, and that line's box. Both null over none, and from a press or a scroll
  // until the mouse moves again.
  | { kind: 'pointed'; seq: number; over: boolean; id: string | null; line: Rect | null }
  // The edit shortcut was pressed in the frame, with the selection or caret at offset.
  | { kind: 'edit'; seq: number; offset: number }
  // The srcs of the images the doc shown names by a path, as written, each once: whenever they change.
  | { kind: 'images'; srcs: string[] }
  // Show image was pressed on the image src names.
  | { kind: 'show-image'; src: string };

const MAX_ITEMS = 10_000;
const MAX_RECTS = 1_000;
const MAX_HREF = 8 * 1024;
const MAX_ID = 256;
// What the frame keeps of a renderer's error, which comes from the doc: the instance keeps less.
export const MAX_RENDER_ERROR = 4 * 1024;
// Far taller than any doc under the instance's 1 MiB limit renders.
export const MAX_HEIGHT = 10_000_000;
// The instance's doc size limit, in UTF-8 bytes (internal/files, MaxSize): no draft past it can be saved.
export const MAX_DOC = 1 << 20;
const MAX_REASON = 4 * 1024;

// A string's UTF-8 length is at least its UTF-16 length and at most three times it, so only a draft
// between the two is counted.
export function withinDocLimit(s: string): boolean {
  if (s.length > MAX_DOC) return false;
  return s.length * 3 <= MAX_DOC || new TextEncoder().encode(s).length <= MAX_DOC;
}

type Fields = Record<string, unknown>;

function isObject(v: unknown): v is Fields {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function offset(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 0;
}

function finite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_HEIGHT;
}

function id(v: unknown): v is string {
  return typeof v === 'string' && v.length <= MAX_ID;
}

function rect(v: unknown): Rect | undefined {
  if (!isObject(v) || !finite(v.top) || !finite(v.left) || !finite(v.width) || !finite(v.height)) return undefined;
  if (v.width < 0 || v.height < 0) return undefined;
  return { top: v.top, left: v.left, width: v.width, height: v.height };
}

function frameBlock(v: unknown): FrameBlock | undefined {
  const r = isObject(v) ? rect(v.rect) : undefined;
  return isObject(v) && r && offset(v.offset) ? { offset: v.offset, rect: r } : undefined;
}

function frameGap(v: unknown): FrameGap | undefined {
  if (!isObject(v) || !offset(v.offset) || !finite(v.middle) || !finite(v.top) || !finite(v.bottom)) return undefined;
  return { offset: v.offset, middle: v.middle, top: v.top, bottom: v.bottom };
}

function list<T>(v: unknown, max: number, item: (v: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(v) || v.length > max) return undefined;
  const out: T[] = [];
  for (const x of v) {
    const t = item(x);
    if (t === undefined) return undefined;
    out.push(t);
  }
  return out;
}

function highlight(v: unknown): SourceHighlight | undefined {
  if (!isObject(v) || !id(v.id) || !id(v.seed)) return undefined;
  if (!HIGHLIGHT_KINDS.includes(v.kind as HighlightKind) || !offset(v.start) || !offset(v.end) || v.start > v.end) return undefined;
  return {
    id: v.id,
    seed: v.seed,
    kind: v.kind as HighlightKind,
    start: v.start,
    end: v.end,
    ...(v.opens === true && { opens: true }),
    ...(v.conflict === true && { conflict: true }),
  };
}

function change(v: unknown): FrameChange | undefined {
  if (!isObject(v) || typeof v.id !== 'string' || v.id.length > MAX_ID || typeof v.removed !== 'string') return undefined;
  if (!offset(v.start) || !offset(v.end) || v.start > v.end) return undefined;
  const properties = v.properties === undefined ? undefined : list(v.properties, MAX_ITEMS, propertyChange);
  if (v.properties !== undefined && !properties) return undefined;
  return { id: v.id, start: v.start, end: v.end, removed: v.removed, ...(properties && { properties }) };
}

function propertyChange(v: unknown): PropertyChange | undefined {
  if (!isObject(v)) return undefined;
  const marks = list(v.marks, MAX_ITEMS, sourceRange);
  const removed = list(v.removed, MAX_ITEMS, removedProperty);
  return marks && removed && { marks, removed };
}

function removedProperty(v: unknown): RemovedProperty | undefined {
  if (!isObject(v) || !offset(v.at) || typeof v.text !== 'string') return undefined;
  if (v.part !== 'row' && v.part !== 'item' && v.part !== 'value') return undefined;
  if (v.key !== undefined && typeof v.key !== 'string') return undefined;
  return { part: v.part, at: v.at, text: v.text, ...(v.after === true && { after: true }), ...(v.key !== undefined && { key: v.key }) };
}

function sourceRange(v: unknown): SourceRange | undefined {
  return isObject(v) && offset(v.start) && offset(v.end) && v.start <= v.end ? { start: v.start, end: v.end } : undefined;
}

function edit(v: unknown): SourceEdit | undefined {
  if (!isObject(v) || !offset(v.from) || !offset(v.to) || !offset(v.start) || !offset(v.end)) return undefined;
  return v.from <= v.to && v.start <= v.end ? { from: v.from, to: v.to, start: v.start, end: v.end } : undefined;
}

function frameFlash(v: Fields): FrameFlash | undefined {
  const ranges = list(v.ranges, MAX_ITEMS, sourceRange);
  const points = list(v.points, MAX_ITEMS, (p) => (offset(p) ? p : undefined));
  const words = list(v.words, MAX_ITEMS, sourceRange);
  const removed = list(v.removed, MAX_ITEMS, change);
  const gone = list(v.struck, MAX_ITEMS, struck);
  return ranges && points && words && removed && gone && { ranges, points, words, removed, struck: gone };
}

function run(v: unknown): Run | undefined {
  if (!isObject(v) || typeof v.text !== 'string') return undefined;
  const marks = list(v.marks, MAX_ITEMS, (m) => RUN_MARKS.find((k) => k === m));
  return marks && { text: v.text, marks };
}

function struck(v: unknown): FrameStruck | undefined {
  if (!isObject(v) || !offset(v.at)) return undefined;
  const block = sourceRange(v.block);
  const runs = list(v.runs, MAX_ITEMS, run);
  return block && runs && { at: v.at, block, runs };
}

function failure(v: unknown): RenderFailure | undefined {
  if (!isObject(v) || !id(v.id) || !RENDER_BLOCKS.includes(v.block as RenderBlock)) return undefined;
  if (typeof v.error !== 'string' || v.error.length > MAX_RENDER_ERROR) return undefined;
  const source = v.source === undefined ? undefined : sourceRange(v.source);
  if (v.source !== undefined && !source) return undefined;
  return { id: v.id, block: v.block as RenderBlock, error: v.error, ...(source && { source }) };
}

function docText(v: unknown): v is string {
  return typeof v === 'string' && withinDocLimit(v);
}

function editOpen(v: Fields): EditOpen | undefined {
  if (!offset(v.id) || !offset(v.start) || !offset(v.end) || v.start > v.end || !docText(v.text)) return undefined;
  if (v.block !== undefined && !BLOCK_KINDS.includes(v.block as BlockKind)) return undefined;
  if (v.draft !== undefined && !docText(v.draft)) return undefined;
  if (v.state !== undefined && !EDIT_STATES.includes(v.state as EditState)) return undefined;
  if (v.reason !== undefined && !reason(v.reason)) return undefined;
  const conflict = v.conflict === undefined ? undefined : editConflict(v.conflict);
  if (v.conflict !== undefined && !conflict) return undefined;
  if (v.unfocused !== undefined && typeof v.unfocused !== 'boolean') return undefined;
  if (v.rendered !== undefined && typeof v.rendered !== 'boolean') return undefined;
  if (v.marker !== undefined && !docText(v.marker)) return undefined;
  return {
    id: v.id,
    start: v.start,
    end: v.end,
    text: v.text,
    ...(v.block !== undefined && { block: v.block as BlockKind }),
    ...(v.draft !== undefined && { draft: v.draft }),
    ...(v.state !== undefined && { state: v.state as EditState }),
    ...(v.reason !== undefined && { reason: v.reason }),
    ...(conflict && { conflict }),
    ...(v.unfocused !== undefined && { unfocused: v.unfocused }),
    ...(v.rendered !== undefined && { rendered: v.rendered }),
    ...(v.marker !== undefined && { marker: v.marker }),
  };
}

const MARKS = ['removed', 'added'];

function editConflict(v: unknown): EditConflict | undefined {
  if (!isObject(v) || !offset(v.version) || !docText(v.mine)) return undefined;
  const now = list(v.now, MAX_ITEMS, (r) => {
    if (!isObject(r) || !docText(r.text) || (r.mark !== undefined && !MARKS.includes(r.mark as string))) return undefined;
    return { text: r.text, ...(r.mark !== undefined && { mark: r.mark as 'removed' | 'added' }) };
  });
  return now && { version: v.version, now, mine: v.mine };
}

function reason(v: unknown): v is string {
  return typeof v === 'string' && v.length <= MAX_REASON;
}

function src(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_HREF;
}

function frameImage(v: unknown): FrameImage | undefined {
  if (!isObject(v) || !src(v.src)) return undefined;
  switch (v.state) {
    case 'drawn':
      return IMAGE_TYPES.includes(v.type as ImageType) && v.content instanceof Uint8Array && v.content.length <= MAX_IMAGE
        ? { src: v.src, state: 'drawn', type: v.type as ImageType, content: v.content }
        : undefined;
    case 'asks':
    case 'asking':
      if (v.note !== undefined && !reason(v.note)) return undefined;
      return { src: v.src, state: v.state, ...(v.note !== undefined && { note: v.note }) };
    case 'waiting':
      if (v.approvalUrl !== undefined && !src(v.approvalUrl)) return undefined;
      return { src: v.src, state: 'waiting', ...(v.approvalUrl !== undefined && { approvalUrl: v.approvalUrl }) };
    case 'none':
      return { src: v.src, state: 'none' };
  }
  return undefined;
}

function problem(v: unknown): BlockProblem | undefined {
  if (!isObject(v) || !id(v.id) || !PROBLEM_STATES.includes(v.state as ProblemState)) return undefined;
  if (v.message !== undefined && typeof v.message !== 'string') return undefined;
  return { id: v.id, state: v.state as ProblemState, ...(v.message !== undefined && { message: v.message }) };
}

export function parseToFrame(data: unknown): ToFrame | undefined {
  if (!isObject(data) || !offset(data.seq)) return undefined;
  switch (data.kind) {
    case 'render': {
      const highlights = list(data.highlights, MAX_ITEMS, highlight);
      const changes = list(data.changes, MAX_ITEMS, change);
      if (typeof data.source !== 'string' || !DOC_VIEWS.includes(data.view as DocView) || !highlights || !changes) return undefined;
      const edits = data.edits === undefined ? undefined : list(data.edits, MAX_ITEMS, edit);
      const flash = data.flash === undefined ? undefined : isObject(data.flash) ? frameFlash(data.flash) : undefined;
      const open = data.edit === undefined ? undefined : isObject(data.edit) ? editOpen(data.edit) : undefined;
      if ((data.edits !== undefined && !edits) || (data.flash !== undefined && !flash) || (data.edit !== undefined && !open)) return undefined;
      return {
        kind: 'render',
        seq: data.seq,
        source: data.source,
        view: data.view as DocView,
        highlights,
        changes,
        ...(edits && { edits }),
        ...(flash && { flash }),
        ...(open && { edit: open }),
      };
    }
    case 'highlight': {
      const highlights = list(data.highlights, MAX_ITEMS, highlight);
      return highlights && { kind: 'highlight', seq: data.seq, highlights };
    }
    case 'changes': {
      const changes = list(data.changes, MAX_ITEMS, change);
      return changes && { kind: 'changes', seq: data.seq, changes };
    }
    case 'reveal':
      if (data.again !== undefined && typeof data.again !== 'boolean') return undefined;
      return id(data.id) ? { kind: 'reveal', seq: data.seq, id: data.id, ...(data.again && { again: true }) } : undefined;
    case 'flash': {
      const flash = frameFlash(data);
      return flash && { kind: 'flash', seq: data.seq, ...flash };
    }
    case 'pulse':
      return id(data.id) ? { kind: 'pulse', seq: data.seq, id: data.id } : undefined;
    case 'outline':
      return data.id === null || id(data.id) ? { kind: 'outline', seq: data.seq, id: data.id } : undefined;
    case 'select':
      return offset(data.start) && offset(data.end) && data.start < data.end
        ? { kind: 'select', seq: data.seq, start: data.start, end: data.end }
        : undefined;
    case 'collapse':
    case 'mouse-left':
      return { kind: data.kind, seq: data.seq };
    case 'problems': {
      const problems = list(data.problems, MAX_ITEMS, problem);
      return problems && { kind: 'problems', seq: data.seq, problems };
    }
    case 'tap-selects':
      return TAP_SELECTS.includes(data.selects as TapSelects) ? { kind: 'tap-selects', seq: data.seq, selects: data.selects as TapSelects } : undefined;
    case 'edits':
      if (typeof data.on !== 'boolean' || (data.bar !== undefined && typeof data.bar !== 'boolean')) return undefined;
      if (data.preview !== undefined && typeof data.preview !== 'boolean') return undefined;
      if (data.held !== undefined && typeof data.held !== 'boolean') return undefined;
      return { kind: 'edits', seq: data.seq, on: data.on, ...(data.bar !== undefined && { bar: data.bar }), ...(data.preview !== undefined && { preview: data.preview }), ...(data.held !== undefined && { held: data.held }) };
    case 'edit-open': {
      const open = editOpen(data);
      return open && { kind: 'edit-open', seq: data.seq, ...open };
    }
    case 'edit-strip':
      if (!offset(data.id) || !EDIT_STATES.includes(data.state as EditState)) return undefined;
      if (data.reason !== undefined && !reason(data.reason)) return undefined;
      if (data.conflict !== undefined && !editConflict(data.conflict)) return undefined;
      return {
        kind: 'edit-strip',
        seq: data.seq,
        id: data.id,
        state: data.state as EditState,
        ...(data.reason !== undefined && { reason: data.reason }),
        ...(data.conflict !== undefined && { conflict: editConflict(data.conflict) }),
      };
    case 'edit-close':
    case 'edit-focus':
    case 'edit-press-save':
    case 'edit-reveal':
    case 'edit-flush':
      return offset(data.id) ? { kind: data.kind, seq: data.seq, id: data.id } : undefined;
    case 'text-size':
      return TEXT_SIZES.includes(data.size as TextSize) ? { kind: 'text-size', seq: data.seq, size: data.size as TextSize } : undefined;
    case 'view':
      return finite(data.top) && finite(data.bottom) && data.top <= data.bottom && offset(data.moved)
        ? { kind: 'view', seq: data.seq, top: data.top, bottom: data.bottom, moved: data.moved }
        : undefined;
    case 'sides': {
      const ranges = list(data.ranges, MAX_ITEMS, sourceRange);
      const points = list(data.points, MAX_ITEMS, (v) => (offset(v) ? v : undefined));
      return offset(data.id) && ranges && points ? { kind: 'sides', seq: data.seq, id: data.id, ranges, points } : undefined;
    }
    case 'bounds':
      return offset(data.id) && offset(data.start) && offset(data.end) && data.start < data.end
        ? { kind: 'bounds', seq: data.seq, id: data.id, start: data.start, end: data.end }
        : undefined;
    case 'anchor':
      if (!offset(data.id) || typeof data.fragment !== 'string' || data.fragment.length > MAX_HREF) return undefined;
      if (data.line === undefined) return { kind: 'anchor', seq: data.seq, id: data.id, fragment: data.fragment };
      return offset(data.line) && data.line > 0 ? { kind: 'anchor', seq: data.seq, id: data.id, fragment: data.fragment, line: data.line } : undefined;
    case 'images': {
      const images = list(data.images, MAX_ITEMS, frameImage);
      return typeof data.reset === 'boolean' && images ? { kind: 'images', seq: data.seq, reset: data.reset, images } : undefined;
    }
  }
  return undefined;
}

export function parseFromFrame(data: unknown): FromFrame | undefined {
  if (!isObject(data)) return undefined;
  switch (data.kind) {
    case 'ready':
      return { kind: 'ready', build: typeof data.build === 'string' ? data.build : '' };
    case 'escape':
      return { kind: 'escape' };
    case 'comment':
      return { kind: 'comment' };
    case 'go-to-passage':
      return { kind: 'go-to-passage' };
    case 'reply':
      return { kind: 'reply' };
    case 'step':
      return (data.to === 'next' || data.to === 'previous') && typeof data.unread === 'boolean' ? { kind: 'step', to: data.to, unread: data.unread } : undefined;
    case 'height':
      return finite(data.height) && data.height >= 0 ? { kind: 'height', height: data.height } : undefined;
    case 'selection': {
      if (!offset(data.seq)) return undefined;
      if (data.selection === null) return { kind: 'selection', seq: data.seq, selection: null };
      const s = data.selection;
      const r = isObject(s) ? rect(s.rect) : undefined;
      const focus = isObject(s) ? rect(s.focus) : undefined;
      const handles = isObject(s) ? list(s.handles, 2, rect) : undefined;
      if (!isObject(s) || !r || !focus || !handles || !offset(s.start) || !offset(s.end) || s.start >= s.end) return undefined;
      return { kind: 'selection', seq: data.seq, selection: { start: s.start, end: s.end, rect: r, focus, handles } };
    }
    case 'link':
      return typeof data.href === 'string' && data.href.length <= MAX_HREF ? { kind: 'link', href: data.href } : undefined;
    case 'doc-click':
      return { kind: 'doc-click' };
    case 'highlight-click':
      return id(data.id) ? { kind: 'highlight-click', id: data.id } : undefined;
    case 'positions': {
      if (!offset(data.seq)) return undefined;
      const positions = list(data.positions, MAX_ITEMS, (p) => {
        if (!isObject(p) || typeof p.id !== 'string' || p.id.length > MAX_ID) return undefined;
        const rects = list(p.rects, MAX_RECTS, rect);
        return rects && { id: p.id, rects };
      });
      if (!positions || (data.revealed !== undefined && !id(data.revealed))) return undefined;
      return { kind: 'positions', seq: data.seq, positions, ...(data.revealed !== undefined && { revealed: data.revealed }) };
    }
    case 'fullscreen':
      return typeof data.on === 'boolean' ? { kind: 'fullscreen', on: data.on } : undefined;
    case 'blocks': {
      const failed = list(data.failed, MAX_ITEMS, failure);
      const drawn = list(data.drawn, MAX_ITEMS, sourceRange);
      return offset(data.seq) && failed && drawn ? { kind: 'blocks', seq: data.seq, failed, drawn } : undefined;
    }
    case 'send-problem':
      return offset(data.seq) && id(data.id) ? { kind: 'send-problem', seq: data.seq, id: data.id } : undefined;
    case 'place':
      return offset(data.id) && finite(data.by) && finite(data.height) && data.height >= 0
        ? { kind: 'place', id: data.id, by: data.by, height: data.height }
        : undefined;
    case 'sides': {
      const side = (v: unknown) => (VIEW_SIDES.includes(v as ViewSide) ? (v as ViewSide) : undefined);
      const ranges = list(data.ranges, MAX_ITEMS, side);
      const points = list(data.points, MAX_ITEMS, side);
      const boxes = list(data.boxes, 2 * MAX_ITEMS, (v) => (v === null ? null : rect(v)));
      return offset(data.seq) && offset(data.id) && ranges && points && boxes?.length === ranges.length + points.length
        ? { kind: 'sides', seq: data.seq, id: data.id, ranges, points, boxes }
        : undefined;
    }
    case 'bounds':
    case 'anchor': {
      const r = data.rect === null ? null : rect(data.rect);
      return offset(data.seq) && offset(data.id) && r !== undefined ? { kind: data.kind, seq: data.seq, id: data.id, rect: r } : undefined;
    }
    // A draft past the doc size limit is dropped: the frame offers no Save for it.
    case 'edit-draft':
    case 'edit-save':
      return offset(data.id) && docText(data.text) ? { kind: data.kind, id: data.id, text: data.text } : undefined;
    case 'edit-cancel':
    case 'edit-escape':
    case 'edit-keep-mine':
    case 'edit-take-theirs':
      return offset(data.id) ? { kind: data.kind, id: data.id } : undefined;
    case 'edit-preview':
      return offset(data.id) && typeof data.on === 'boolean' ? { kind: 'edit-preview', id: data.id, on: data.on } : undefined;
    case 'edit-flushed':
      return offset(data.id) && typeof data.long === 'boolean' ? { kind: 'edit-flushed', id: data.id, long: data.long } : undefined;
    case 'edit-show':
      return offset(data.id) && finite(data.top) && finite(data.bottom) && data.top <= data.bottom
        ? { kind: 'edit-show', id: data.id, top: data.top, bottom: data.bottom }
        : undefined;
    case 'add':
    case 'edit':
      return offset(data.seq) && offset(data.offset) ? { kind: data.kind, seq: data.seq, offset: data.offset } : undefined;
    case 'hover': {
      if (!offset(data.seq)) return undefined;
      const block = data.block === null ? null : frameBlock(data.block);
      const gap = data.gap === null ? null : frameGap(data.gap);
      const focused = data.focused === null ? null : frameGap(data.focused);
      const moved = POINTERS.find((p) => p === data.moved);
      if (block === undefined || gap === undefined || focused === undefined || (data.moved !== undefined && !moved)) return undefined;
      return { kind: 'hover', seq: data.seq, block, gap, focused, ...(moved && { moved }) };
    }
    case 'pointed': {
      if (!offset(data.seq) || typeof data.over !== 'boolean') return undefined;
      if (data.id === null) return { kind: 'pointed', seq: data.seq, over: data.over, id: null, line: null };
      const line = rect(data.line);
      return id(data.id) && line ? { kind: 'pointed', seq: data.seq, over: data.over, id: data.id, line } : undefined;
    }
    case 'images': {
      const srcs = list(data.srcs, MAX_ITEMS, (v) => (src(v) ? v : undefined));
      return srcs && { kind: 'images', srcs };
    }
    case 'show-image':
      return src(data.src) ? { kind: 'show-image', src: data.src } : undefined;
  }
  return undefined;
}
