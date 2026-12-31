// The sandboxed frame's script (frame.html): renders the doc the viewer sends, or shows its source,
// draws its Mermaid diagrams, the controls of its diagrams and tables, and highlights, and reports its
// height, selections, link clicks, where highlights are and clicks on them, when a block goes full
// screen, which diagrams failed to draw, and a tap on the Send to agent the viewer offers on one.
// It shows the text field a block turns into for the owner to edit it, where the viewer says, and reports
// what the owner does there; and it reports the block or the gap between blocks under the mouse, and the gap
// with the focus, for the viewer's pencil and "+". It is the only
// script in the frame, which has no origin of its own and no network, and runs none of the doc's;
// it talks only to the viewer.
import './frame.css';

import { BUILD } from '../build';
import {
  HIGHLIGHT_KINDS,
  MAX_HEIGHT,
  parseToFrame,
  type BlockProblem,
  type EditOpen,
  type FlashRange,
  type RenderFailure,
  type SourceRange,
  type FrameChange,
  type FrameFlash,
  type FrameStruck,
  type PropertyChange,
  type RemovedProperty,
  type Mark,
  type FrameSelection,
  type FrameBlock,
  type FrameGap,
  type Pointer,
  type FromFrame,
  type DocView,
  type HighlightKind,
  type HighlightPosition,
  type Rect,
  type SourceEdit,
  type SourceHighlight,
  type TapSelects,
  type ViewSide,
} from './messages';
import { keptAfter, mapForward } from '../viewer/diff';
import { KEYBOARD_MIN } from '../viewer/scroll';
import { blockAt as blockOpenedAt, frontmatterEnd, itemEndingAt, selectionStart, tappedAt, topRanges } from '../editor/blockAt';
import type { EditTarget } from '../editor/rendered';
import { previewSource } from '../editor/preview';
import { isCommentShortcut, isEditShortcut, isPassageShortcut, isReplyShortcut, stepShortcut } from '../shortcuts';
import { REACH, setupAddHere } from './addHere';
import { setupBlocks, type Blocks } from './blocks';
import { createField, EDITED, type Field, type FieldHooks } from './field';
import { lineSpans, momentAt, sweepTime, type Moment } from './followed';
import { IMAGE_CLASS, imageSrcs, placeImages, setImages, standIn } from './images';
import { BOX, MAX_DEPTH, overlapStrokes, selectionLine, selectionSeeds, strokeBox, strokes } from './marker';
import { loadMermaid, sizeDiagram } from './mermaid';
import { createPreview, type Preview } from './preview';
import { CARD_CLASS, foldProperties, LINE_CLASS as PROPERTIES_LINE_CLASS } from './properties';
import { DIAGRAM_CLASS, headingAnchors, ID_PREFIX, MERMAID_CLASS, renderMarkdown, type Rendered, type TopBlock } from './render';
import { failureBox } from './renderProblem';
import { sentenceAt } from './sentences';
import { TABLE_MAX_HEIGHT } from './settings';
import { LINE_CLASS, renderSource, type SourceRow } from './source';
import type { RenderedRange, SourceMap } from './sourceMap';
import { createSourceText } from './sourceText';
import { applyTextSize, type TextSize } from '../textSize';
import { nearestWordBoundary } from './words';

const MAX_RECTS = 1_000;
const REMOVED_CLASS = 'shit-removed';
// Blocks a removed passage inside them renders in as markdown; inside others (code, tables, diagrams,
// raw HTML) it shows as its source.
const PROSE = new Set(['P', 'UL', 'OL', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const FLASH_CLASS = 'shit-flash';
const FLASH_ANIMATIONS = new Set(['shit-flash', 'shit-flash-tint']);
// What glows when a passage changed: its block, since CSS highlights can't animate.
const FLASH_BLOCKS = `p, h1, h2, h3, h4, h5, h6, li, tr, dt, dd, pre, .${LINE_CLASS}`;

const SVG = 'http://www.w3.org/2000/svg';
const STROKES_CLASS = 'strokes';

const article = document.getElementById('doc')!;
const marks = document.getElementById('marks')!;
const strokesLayer = svgElement('svg', { class: STROKES_CLASS, 'aria-hidden': 'true' });
document.body.append(strokesLayer);
// The hatch over an edit conflict's passage, defined
// once outside the layers, which each draw empties, by the first hatch drawn: amber lines across, at 45°.
const HATCH_CLASS = 'hatch';
const hatchDefs = svgElement('svg', { class: 'hatch-defs', width: 0, height: 0, 'aria-hidden': 'true' });
const hatchPattern = svgElement('pattern', { id: 'shit-hatch', width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
hatchPattern.append(svgElement('rect', { width: 2, height: 6 }));
const defs = svgElement('defs', {});
defs.append(hatchPattern);
hatchDefs.append(defs);
document.documentElement.style.setProperty('--table-max-height', `${TABLE_MAX_HEIGHT}px`);
let seq = -1;
let source = '';
let view: DocView = 'rendered';
let map: SourceMap | undefined;
let topBlocks: TopBlock[] = [];
// The rendered view's (Rendered.elements).
let elements: TopBlock[] = [];
// The frontmatter's properties in the rendered view, and whether the owner has them open, which holds as long as
// the frame does: it shows one file, in its versions and views.
let properties: Rendered['properties'];
let propertiesOpen = false;
// The source view's lines, and its top-level blocks, each at its first line.
let rows: SourceRow[] = [];
// The line, from 1, a link to the source asked for, which its row marks.
let markedLine = 0;
let sourceTop: TopBlock[] = [];
let highlights: SourceHighlight[] = [];
// Each highlight placed in the doc; those that open are clickable where they're painted. point: a point's, whose
// at has no blocks, as it outlines none.
let painted: { id: string; seed: string; kind: HighlightKind; at: RenderedRange; point?: Point; opens: boolean; length: number; conflict?: boolean }[] = [];
// The stretches of the doc under two or more highlights, with how many.
let overlaps: { at: RenderedRange; depth: number }[] = [];
let changes: FrameChange[] = [];
let shownChanges: { id: string; added?: Pick<RenderedRange, 'range' | 'ranges'>; removed: Element[] }[] = [];
let blocks: Blocks | undefined;
let fullscreen = false;

function post(m: FromFrame): void {
  window.parent.postMessage(m, '*');
}

// Past the gutter the body is padded by (messages.ts, Rect).
function toRect(r: DOMRect): Rect {
  const gutter = parseFloat(getComputedStyle(document.body).paddingLeft) || 0;
  return { top: r.top + window.scrollY, left: r.left + window.scrollX - gutter, width: r.width, height: r.height };
}

function render(
  next: number,
  src: string,
  v: DocView,
  hs: SourceHighlight[],
  cs: FrameChange[],
  edits?: SourceEdit[],
  arrived?: FrameFlash,
  edit?: EditOpen,
): void {
  // A new version keeps the owner's place: the text there, or the first after it the version kept when it
  // changed that text, is drawn where it was.
  // The field open, which the render lays out again, is the place while it holds it.
  if (fullscreen) leaveFullscreen();
  // Before the place moves and is read again, as what's left of a passage closing goes with the render.
  if (edits && place?.between) endLeaving();
  keepPlace();
  // The text after an earlier version's change held only for that version: this one may change it, and leave
  // what's at the view's top.
  if (edits && place?.between) readPlace();
  const keeping = field && edit?.id === field.id ? fieldAsIs(field) : undefined;
  if (!keeping) dropField();
  const kept = !keeping?.held && edits && v === view && place ? carried(edits, place) : undefined;
  // Out of the doc it was in, to be laid out in the new one.
  field?.ui.box.remove();
  field?.preview?.box.remove();
  seq = next;
  if (src !== source) markedLine = 0;
  source = src;
  view = v;
  article.className = v === 'source' ? 'source' : 'markdown';
  blocks?.dispose();
  // The source has no diagrams or tables to control: they are text there.
  blocks = undefined;
  diagramSources = new Map();
  properties = undefined;
  failures = new Map();
  drawnSources = [];
  problems = new Map();
  highlights = hs;
  // Its offsets are the older source's.
  glow = undefined;
  // Another doc or view is laid out from scratch: its place is read again once it is.
  place = undefined;
  if (v === 'rendered') {
    const r = renderMarkdown(src, document);
    article.replaceChildren(r.fragment);
    map = r.map;
    topBlocks = r.blocks;
    elements = r.elements;
    diagramSources = r.diagramSources;
    properties = r.properties;
    if (properties) {
      foldProperties(properties.node, propertiesOpen);
      properties.node.addEventListener('click', (e) => {
        if (e.target instanceof Element && e.target.closest('button')) toggleProperties(!propertiesOpen);
      });
    }
    // Before the removed passages are shown, which get no controls.
    blocks = setupBlocks(r, {
      remap: paint,
      moved: positionsMoved,
      fullscreen(on) {
        fullscreen = on;
        stopPointing();
        // Before the viewer pins the frame.
        if (on) docWidth = document.documentElement.clientWidth;
        post({ kind: 'fullscreen', on });
        // Its height while full screen is the screen's; the viewer keeps the doc's.
        if (!on) reportHeight(true);
        positionsMoved();
      },
    });
  }
  changes = cs;
  paintChanges();
  const at = kept && placeAt(kept.source, kept.between, kept.box);
  // The field takes the place itself while it holds it.
  if (edit) openField(edit, keeping);
  else waiting = undefined;
  if (!fieldHolds() && kept && at) place = { ...at, source: kept.source, top: kept.top, between: kept.between, box: kept.box };
  else if (!fieldHolds()) readPlace();
  // Before the paint moves the place, so the move is one, the passages leaving counted in: at either end of
  // the doc, the page can't scroll as far as a move there and back.
  if (arrived) arrive(arrived, kept);
  paint();
  reportSelection();
  reportImages();
  void drawDiagrams(next);
}

const showImage = (src: string) => post({ kind: 'show-image', src });

// The srcs last reported.
let imagesSent = '';

// Places the images rendered since, those of passages shown as removed and of the preview too, and tells the
// viewer which the doc names by a path, when that changed, for it to get them through OpenFile.
function reportImages(): void {
  placeImages(document, showImage);
  const srcs = imageSrcs();
  const key = JSON.stringify(srcs);
  if (key === imagesSent) return;
  imagesSent = key;
  post({ kind: 'images', srcs });
}

// The width the doc was laid out at as a block opened full screen.
let docWidth = 0;

// Closes the block open full screen, as a render replaces it. The frame stays as wide as the window until the
// viewer unpins it, so the doc keeps its own width till then: its text, wrapped anew, would measure elsewhere.
function leaveFullscreen(): void {
  const root = document.documentElement;
  root.style.width = `${docWidth}px`;
  window.addEventListener('resize', () => (root.style.width = ''), { once: true });
  blocks?.dispose();
}

// A place in the doc shown, in the version that edits lead to.
interface Carried {
  source: number;
  top: number;
  between: boolean;
  box?: boolean;
  // The change that held the place, and whether the version kept text after it, which holds it now.
  changed?: SourceEdit;
  after?: boolean;
}

// Before the version is laid out, as text after a change keeps the height it's drawn at.
function carried(edits: SourceEdit[], p: NonNullable<typeof place>): Carried {
  const { at, changed } = mapForward(edits, p.source);
  if (!changed) return { source: at, top: p.top, between: !!p.between, box: p.box };
  const next = keptAfter(edits, source, changed);
  const was = next && placeAt(next.from, true);
  const top = was && drawnAt(was.node, was.offset);
  if (!next || top === undefined) return { source: at, top: p.top, between: true, changed };
  return { source: next.at, top, between: true, changed, after: true };
}

// Added text is highlighted like threads are; removed text is shown where it was, struck through, and
// each changed passage carries a mark in the margin. The source is laid out again with its removed
// passages between its lines.
function paintChanges(): void {
  endLeaving();
  let removedRows: Map<string, Element> | undefined;
  if (view === 'source') {
    removedRows = drawSource(changes);
    topBlocks = [];
    elements = [];
  } else for (const e of article.querySelectorAll(`.${REMOVED_CLASS}`)) e.remove();
  for (const b of article.querySelectorAll('[data-change]')) b.removeAttribute('data-change');
  const added: Range[] = [];
  shownChanges = [];
  for (const c of changes) {
    if (c.properties && properties) {
      shownChanges.push(paintProperties(c.id, c.properties, added));
      continue;
    }
    const r = c.end > c.start ? map?.toRange(c.start, c.end, document) : undefined;
    if (r) {
      added.push(...r.ranges);
      for (const b of r.blocks) b.setAttribute('data-change', 'added');
    }
    const removed = removedRows ? removedRows.get(c.id) : c.removed ? insertRemoved(c) : undefined;
    shownChanges.push({ id: c.id, added: r, removed: removed ? [removed] : [] });
  }
  document.body.classList.toggle('changes', changes.length > 0);
  if (typeof CSS !== 'undefined' && 'highlights' in CSS) CSS.highlights.set('shit-added', new Highlight(...added));
}

// The closed properties' line.
function closedLine(): HTMLElement | undefined {
  return properties && !propertiesOpen ? properties.node.querySelector<HTMLElement>(`:scope > .${PROPERTIES_LINE_CLASS}`)! : undefined;
}

// Whether a change of the properties shows outside their card, in the byline or the tags.
function showsOutside({ marks }: PropertyChange): boolean {
  return marks.length > 0 && marks.every((m) => map?.toRange(m.start, m.end, document)?.blocks.length === 0);
}

// Marks what is new wherever it shows, and puts back in the open card what was removed. The closed card's line
// is marked for what only the card shows.
function paintProperties(id: string, cs: PropertyChange[], added: Range[]): (typeof shownChanges)[number] {
  const drawn = cs.flatMap((c) => c.marks).flatMap((m) => map?.toRange(m.start, m.end, document) ?? []);
  const ranges = drawn.flatMap((r) => r.ranges);
  added.push(...ranges);
  const blocks = drawn.flatMap((r) => r.blocks);
  for (const b of blocks) b.setAttribute('data-change', 'added');
  const line = closedLine();
  let removed: Element[] = [];
  if (!line) removed = cs.flatMap((c) => c.removed).flatMap((r) => insertRemovedProperty(r) ?? []);
  else if (!blocks.includes(line) && cs.some((c) => c.marks.length === 0)) {
    removed = [line];
    if (!line.hasAttribute('data-change')) line.setAttribute('data-change', 'removed');
  }
  return { id, added: drawn.length > 0 ? { range: drawn[0].range, ranges } : undefined, removed };
}

function insertRemovedProperty({ part, at, after, key, text }: RemovedProperty): Element | undefined {
  const beside = properties?.parts.find((p) => p.start === at && (part === 'value' ? p.part === 'row' : p.part === part))?.node;
  if (!beside) return undefined;
  const box = document.createElement(part === 'item' ? 'li' : 'div');
  box.className = REMOVED_CLASS;
  if (part === 'row') {
    const [name, value] = [document.createElement('dt'), document.createElement('dd')];
    name.textContent = key ?? '';
    value.textContent = text || 'Empty';
    if (!text) value.className = 'frontmatter-empty';
    box.append(name, value);
  } else if (text) box.textContent = text;
  else {
    const empty = document.createElement('span');
    empty.className = 'frontmatter-empty';
    empty.textContent = 'Empty';
    box.append(empty);
  }
  if (part === 'value') beside.querySelector(':scope > dd')!.prepend(box);
  else if (after) {
    // After those removed there before this one.
    let last: Element = beside;
    while (last.nextElementSibling?.classList.contains(REMOVED_CLASS)) last = last.nextElementSibling;
    last.after(box);
  } else beside.before(box);
  return box;
}

// Lays the source's lines out, with cs's removed passages between them, and returns those. The field stays
// in the doc, so it keeps the focus, over the lines it stands in for.
function drawSource(cs: FrameChange[]): Map<string, Element> {
  const r = renderSource(source, cs, document, REMOVED_CLASS);
  const box = field?.ui.box.isConnected ? field.ui.box : undefined;
  for (const n of Array.from(article.childNodes)) if (n !== box && !inPreview(n)) n.remove();
  article.style.setProperty('--digits', String(r.digits));
  map = r.map;
  rows = r.rows;
  markRow();
  sourceTop = topRanges(source).flatMap((b) => {
    const row = rows.find((row) => row.end >= b.start);
    return row ? [{ node: row.node, ...b }] : [];
  });
  const at = box && fieldBlocks(field!.start, field!.end);
  if (!box || !at) {
    article.append(r.fragment);
    return r.removed;
  }
  const first = at.hidden[0] ?? at.before;
  const nodes = Array.from(r.fragment.childNodes);
  const i = first ? nodes.indexOf(first) : nodes.length;
  box.before(...nodes.slice(0, i));
  article.append(...nodes.slice(i));
  field!.hidden = at.hidden;
  hideUnder(box, at.hidden);
  return r.removed;
}

// Hides the elements the field stands in for. The source view's hidden lines still count in the numbers of
// those after them.
function hideUnder(box: HTMLElement, hidden: Element[]): void {
  for (const e of hidden) e.setAttribute(EDITED, '');
  box.style.counterIncrement = view === 'source' && hidden.length > 0 ? `line ${hidden.length}` : '';
}

// Shows c's removed source before the block that follows it, or after the block it was inside.
function insertRemoved(c: FrameChange): Element {
  const box = document.createElement('div');
  box.className = REMOVED_CLASS;
  const inside = topBlocks.find((b) => b.start < c.start && c.start < b.end);
  if (inside && !PROSE.has(inside.node.tagName)) {
    const pre = document.createElement('pre');
    pre.textContent = c.removed;
    box.append(pre);
  } else box.append(renderMarkdown(c.removed, document, c.start === 0, false).fragment);
  if (inside) {
    // After the passages removed from it before this one.
    let at: Element = inside.node;
    while (at.nextElementSibling?.classList.contains(REMOVED_CLASS)) at = at.nextElementSibling;
    at.after(box);
  } else {
    const next = topBlocks.find((b) => b.start >= c.start);
    if (next) next.node.before(box);
    else article.append(box);
  }
  return box;
}

// The passages a version that just arrived removed show where "Show changes" shows them, alone: no marks
// in the margin, no tint on added text. Each shows a moment, then closes, what follows sliding up, and
// goes; with reduced motion it goes at once.
// Both are animations, the first changing nothing, so they're timed as the glows are.
const LEAVING_SHOWN = 1000;
const LEAVING_CLOSES = 500;
let leaving: Element[] = [];

// The words and code lines it removed from blocks that stay show struck where they were, as long, then
// fade, and their block eases to its height without them.
const STRUCK_CLASS = 'shit-struck';
// A block with struck text in it, which the source view's rows are laid out differently for.
const HOLDS_STRUCK_CLASS = 'has-struck';
// A block still easing, which the browser tests wait out.
const EASING_CLASS = 'shit-easing';
const STRUCK_FADES = 250;
const MARK_TAGS: Record<Mark, string> = { emphasis: 'em', strong: 'strong', delete: 'del', code: 'code', link: 'a', sup: 'sup' };

interface Struck {
  block: HTMLElement;
  runs: HTMLElement[];
  easing?: Animation[];
}

let struck: Struck[] = [];

function passing(): boolean {
  return leaving.length > 0 || struck.length > 0;
}

// What a version that arrived changed glows, and the blocks it removed in the view leave; those out of it
// go at once, as their closing would move the place or play where nobody sees it. One that held the place,
// at the view's top, counts as in it. kept is where
// the version's render carried the place, when it came with it.
function arrive({ ranges, points, words, removed, struck: gone }: FrameFlash, kept?: Carried): void {
  const v = currentView();
  const by = placeMoved();
  const inView = removed.filter((c) => {
    // It was where the text that held the place was: from the change's start to the first text kept after it.
    if (kept?.changed && c.start >= kept.changed.start && (!kept.after || c.start <= kept.source)) return true;
    if (!v) return true;
    const y = removedAt(c);
    return y === undefined || (y > v.top + by && y < v.bottom + by);
  });
  // Before the glows, as the source is laid out again with the removed passages, and they're on its lines.
  leave(inView, gone, kept);
  // In the closed card nobody sees it go, so the line glows.
  const line = closedLine();
  flash(ranges, points, line && removed.some((c) => c.properties) ? [line] : []);
  if (words.length) glowWords(words);
}

// The text of the ranges glows, drawn in the strokes layer so no text node is split (drawStrokes). A diagram
// glows whole, as does the block holding a range with no text, such as an image's.
function glowWords(words: FlashRange[]): void {
  const whole: FlashRange[] = [];
  const holders: Element[] = [];
  for (const w of words) {
    const r = map?.toRange(w.start, w.end, document);
    if (!r) {
      const holder = holding(w);
      if (holder) holders.push(holder);
    } else if (r.blocks.length || r.ranges.flatMap(textIn).some((t) => t.parentElement?.closest(`.${MERMAID_CLASS}`))) whole.push(w);
  }
  flash(whole, [], holders);
  glow = { words, at: performance.now() };
  drawStrokes();
}

// The innermost element holding a range with no text: an image's, a footnote mark's, an emptied cell's. For an
// image not drawn, what shows in its place.
function holding({ start, end }: FlashRange): Element | undefined {
  const e = elements.find((e) => e.start <= start && end <= e.end)?.node;
  return e && standIn(e);
}

// How far down the frame the text after a removed passage is drawn, where the passage was.
function removedAt(c: FrameChange): number | undefined {
  if (c.start >= source.length) return article.getBoundingClientRect().bottom;
  const r = pointAt((view === 'rendered' && c.properties?.[0]?.removed[0]?.at) || c.start);
  return r && clientRects(r.range).find((b) => b.height > 0)?.top;
}

function leave(removed: FrameChange[], gone: FrameStruck[], kept?: Carried): void {
  if (removed.length === 0 && gone.length === 0) return;
  endLeaving();
  if (removed.length > 0) {
    const boxes = view === 'source' ? drawSource(removed) : undefined;
    leaving = removed.flatMap((c) => {
      if (boxes) return boxes.get(c.id) ?? [];
      if (!c.properties || !properties) return insertRemoved(c);
      return propertiesOpen ? c.properties.flatMap((p) => p.removed).flatMap((r) => insertRemovedProperty(r) ?? []) : [];
    });
  }
  strike(gone, kept);
  paint();
  void drawDiagrams(seq);
  for (const s of struck) {
    s.runs[0].animate([], LEAVING_SHOWN).finished.then(
      () => fade(s),
      () => {},
    );
  }
  for (const box of leaving) {
    box.animate([], LEAVING_SHOWN).finished.then(
      () => close(box as HTMLElement),
      () => {},
    );
  }
}

function close(box: HTMLElement): void {
  // Ended since.
  if (!leaving.includes(box)) return;
  const gone = () => {
    box.remove();
    leaving = leaving.filter((b) => b !== box);
    keepPlace();
    if (!passing() && !place?.between) readPlace();
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return gone();
  const s = getComputedStyle(box);
  const sides = ['height', 'paddingTop', 'paddingBottom', 'marginTop', 'marginBottom'] as const;
  box.style.overflow = 'hidden';
  box
    .animate([Object.fromEntries(sides.map((p) => [p, s[p]])), Object.fromEntries(sides.map((p) => [p, '0px']))], {
      duration: LEAVING_CLOSES,
      easing: 'ease-in-out',
      // Closed until it's removed, rather than back at its height for a frame.
      fill: 'forwards',
    })
    .finished.then(gone, () => {});
}

// A render, or the changes shown, take the place of the passages still leaving. Their animations run out
// on their own: a render has taken the boxes out of the doc, where getAnimations no longer finds them.
function endLeaving(): void {
  for (const box of leaving) box.remove();
  leaving = [];
  for (const s of struck) {
    unstrike(s);
    s.block.classList.remove(EASING_CLASS);
    s.easing?.forEach((a) => a.cancel());
  }
  struck = [];
}

// Puts the removed text back where it was, in the view: what's out of it, where nobody sees it, goes at once.
function strike(gone: FrameStruck[], kept?: Carried): void {
  const put = gone.flatMap((g) => {
    const run = insertStruck(g);
    // With no text kept after the change that held the place, there's no telling by it where the view is.
    return run ? [{ run, held: !!kept?.changed && !kept.after && g.at >= kept.changed.start }] : [];
  });
  const v = currentView();
  const by = placeMoved();
  const inView = (run: Element) => !v || Array.from(run.getClientRects()).some((r) => r.height > 0 && r.bottom > v.top + by && r.top < v.bottom + by);
  const seen = put.filter(({ run, held }) => held || inView(run)).map(({ run }) => run);
  for (const { run } of put) {
    const block = blockOf(run);
    if (seen.includes(run)) {
      const same = struck.find((s) => s.block === block);
      if (same) same.runs.push(run);
      else struck.push({ block, runs: [run] });
    } else {
      run.remove();
      if (!block.querySelector(`.${STRUCK_CLASS}`)) block.classList.remove(HOLDS_STRUCK_CLASS);
    }
  }
}

function blockOf(run: Element): HTMLElement {
  return (run.parentElement!.closest(FLASH_BLOCKS) ?? run.parentElement!) as HTMLElement;
}

// The removed text's element, put where it was in the doc. A text node it falls inside is split, which the
// map and the place follow.
function insertStruck({ at, block, runs }: FrameStruck): HTMLElement | undefined {
  if (!map) return undefined;
  // In the closed card, where nobody sees it go.
  if (properties && !propertiesOpen && properties.start <= at && at <= properties.end) return undefined;
  const within = view === 'rendered' ? block : undefined;
  const run = document.createElement('span');
  run.className = STRUCK_CLASS;
  let parent: Node;
  let before: Node | null;
  // Without text to go by: beside what it was next to, as an image, or in what's left of its block.
  const texts = map.textsIn(within);
  const beside = () => elements.find((e) => block.start <= e.start && e.end <= block.end && (e.start === at || e.end === at));
  let point = map.textPoint(at, within);
  if (!point && !beside()) {
    const next = texts.find((u) => u.source.start > at);
    const last = texts.at(-1);
    point = next ? { node: next.node, offset: 0 } : last && { node: last.node, offset: last.node.length };
  }
  if (point) {
    const { node, offset } = point;
    parent = node.parentNode!;
    if (offset === 0) before = node;
    else if (offset === node.length) before = node.nextSibling;
    else {
      const tail = map.split(node, offset, at);
      if (place?.node === node && place.offset >= offset) Object.assign(place, { node: tail, offset: place.offset - offset });
      before = tail;
    }
  } else {
    const e = beside();
    const holder = e ? standIn(e.node) : holding(block);
    if (!holder) return undefined;
    // An emptied heading is itself what's found there: the words go in it, not beside it.
    const inside = !e || (e.start === block.start && e.end === block.end && e.node.matches(FLASH_BLOCKS));
    parent = inside ? holder : holder.parentNode!;
    before = inside ? null : e!.start === at ? holder : holder.nextSibling;
  }
  // Out of the markup it ends or starts that isn't its own, which it would take the look of.
  const has = (tag: string) => runs.every((r) => !r.text.trim() || r.marks.some((m) => MARK_TAGS[m] === tag));
  const inline = (e: Node): e is Element => e instanceof Element && e.matches('em, strong, del, a, code:not(pre code), pre span');
  while (inline(parent) && !has(parent.localName)) {
    if (before === null) before = parent.nextSibling;
    else if (before === parent.firstChild) before = parent;
    else break;
    parent = parent.parentNode!;
  }
  for (const r of runs) {
    let node: Node = document.createTextNode(r.text);
    // The source view shows the words alone.
    for (let i = view === 'rendered' ? r.marks.length - 1 : -1; i >= 0; i--) {
      const tag = MARK_TAGS[r.marks[i]];
      if ((parent as Element).closest(tag)) continue;
      const mark = document.createElement(tag);
      mark.append(node);
      node = mark;
    }
    run.append(node);
  }
  parent.insertBefore(run, before);
  // Before it's measured, as it changes the block's layout.
  blockOf(run).classList.add(HOLDS_STRUCK_CLASS);
  return run;
}

function unstrike({ block, runs }: Struck): void {
  for (const run of runs) run.remove();
  block.classList.remove(HOLDS_STRUCK_CLASS);
}

function fade(s: Struck): void {
  // Ended since.
  if (!struck.includes(s)) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return drop(s, false);
  Promise.all(s.runs.map((run) => run.animate([{ opacity: 1 }, { opacity: 0 }], { duration: STRUCK_FADES, fill: 'forwards' }).finished)).then(
    () => drop(s, true),
    () => {},
  );
}

// Takes a block's struck text out, and eases it from its height with it to its height without.
function drop(s: Struck, ease: boolean): void {
  if (!struck.includes(s)) return;
  const { block } = s;
  // Across the view's top, with the place on the block's text after it, it's what's above that slides down.
  const v = currentView();
  const follows = !!place && place.node !== block && block.contains(place.node) && !!(s.runs[0].compareDocumentPosition(place.node) & Node.DOCUMENT_POSITION_FOLLOWING);
  const above = follows && !!v && s.runs[0].getBoundingClientRect().top < v.top;
  const from = block.getBoundingClientRect().height;
  // What the block holds after its text, such as a list item's sublist.
  const after =
    above || block.localName === 'tr'
      ? []
      : Array.from(block.children).filter((c) => s.runs[0].compareDocumentPosition(c) === Node.DOCUMENT_POSITION_FOLLOWING && !getComputedStyle(c).display.startsWith('inline'));
  // Text after one of those, as in a tight list item, can't be translated, and they'd be drawn over it.
  const trailed = Array.from(block.childNodes).some((n) => !after.includes(n as Element) && after[0]?.compareDocumentPosition(n) === Node.DOCUMENT_POSITION_FOLLOWING && n.textContent!.trim());
  unstrike(s);
  const to = block.getBoundingClientRect().height;
  const done = () => {
    block.classList.remove(EASING_CLASS);
    struck = struck.filter((o) => o !== s);
    keepPlace();
    paint();
    if (!passing() && !place?.between) readPlace();
  };
  if (!ease || from - to < 0.5) return done();
  block.classList.add(EASING_CLASS);
  const timing: KeyframeAnimationOptions = { duration: LEAVING_CLOSES, easing: 'ease-in-out' };
  // Padding adds to what the block holds, where a least height would let that move at once, and fight the
  // easing of a block inside it. A table row takes no padding, and a height as its least.
  const property = block.localName === 'tr' ? 'height' : above ? 'paddingTop' : 'paddingBottom';
  const padding = property === 'height' ? 0 : parseFloat(getComputedStyle(block)[property]);
  const [start, end] = property === 'height' ? [from, to] : [padding + from - to, padding];
  const eased = block.animate([{ [property]: `${start}px` }, { [property]: `${end}px` }], timing);
  // Drawn where it was, and rising with the padding that keeps its room.
  s.easing = [eased, ...(trailed ? [] : after).map((e) => e.animate([{ translate: `0 ${from - to}px` }, { translate: '0 0' }], timing))];
  eased.finished.then(done, () => {});
  // The text moved within the block, whatever the doc's height does.
  paint();
}

// Highlights are drawn as marker strokes over their text (drawStrokes), and registered with the CSS
// Custom Highlight API too, unstyled, which names the ranges without touching the doc's nodes; blocks are
// outlined as a whole.
function paint(): void {
  for (const b of article.querySelectorAll('[data-highlight]')) {
    b.removeAttribute('data-highlight');
    b.removeAttribute('data-conflict');
  }
  const byKind = new Map(HIGHLIGHT_KINDS.map((k) => [k, [] as Range[]]));
  painted = [];
  for (const h of highlights) {
    // Neither marks text: only where it is is reported. A point doesn't, and a
    // linked passage is only a place.
    const linked = h.kind === 'passage' ? map?.toRange(h.start, h.end, document) : undefined;
    if (linked) {
      painted.push({ id: h.id, seed: h.seed, kind: h.kind, at: linked, opens: false, length: 0 });
      continue;
    }
    // Source that draws no text, such as an image's, is at the line of its start.
    if (h.kind === 'point' || h.kind === 'passage') {
      const r = pointAt(h.start);
      if (r) painted.push({ id: h.id, seed: h.seed, kind: h.kind, at: { ...r, blocks: [] }, point: r, opens: false, length: 0 });
      continue;
    }
    const r = map?.toRange(h.start, h.end, document);
    if (!r) continue;
    byKind.get(h.kind)!.push(...r.ranges);
    for (const b of r.blocks) {
      b.setAttribute('data-highlight', h.kind);
      if (h.conflict) b.setAttribute('data-conflict', '');
    }
    painted.push({
      id: h.id,
      seed: h.seed,
      kind: h.kind,
      at: r,
      opens: h.opens === true && h.kind !== 'resolved',
      length: h.end - h.start,
      ...(h.conflict === true && { conflict: true }),
    });
  }
  overlaps = overlapping();
  if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
    for (const [kind, ranges] of byKind) CSS.highlights.set(`shit-${kind}`, new Highlight(...ranges));
  }
  reportPositions();
}

// The stretches the drawn highlights overlap in, cut where the number of highlights over the text changes.
function overlapping(): typeof overlaps {
  const drawn = highlights.filter((h) => !UNDRAWN.has(h.kind) && painted.some((p) => p.id === h.id));
  const cuts = [...new Set(drawn.flatMap((h) => [h.start, h.end]))].sort((a, b) => a - b);
  const stretches: { start: number; end: number; depth: number }[] = [];
  cuts.slice(1).forEach((end, i) => {
    const start = cuts[i];
    const depth = Math.min(MAX_DEPTH, drawn.filter((h) => h.start <= start && h.end >= end).length);
    if (depth < 2) return;
    const last = stretches[stretches.length - 1];
    if (last?.end === start && last.depth === depth) last.end = end;
    else stretches.push({ start, end, depth });
  });
  return stretches.flatMap((s) => {
    const r = map?.toRange(s.start, s.end, document);
    return r ? [{ at: r, depth: s.depth }] : [];
  });
}

// Where a point is drawn. past: after the block it takes whole, at the doc's end.
type Point = RenderedRange & { past: boolean };

// Where a point is in the doc: the character there (SourceMap.toPoint), or an image or a rule there or before
// that character, which hold no text. Between blocks, the block that starts there when the text found isn't in
// it, or an image or a rule comes first in it. At the doc's end, the last block drawn, when the text found is
// before it: in a doc of a heading alone, its frontmatter. Text after it, as in the footnotes, which have no
// block, stays, and so does text moved from before the next block, unless the point is past it.
function pointAt(at: number): Point | undefined {
  const found = map?.toPoint(at, document);
  const r = found && { ...found, past: found.blocks.length > 0 && found.end <= at };
  const inside = topBlocks.some((b) => b.start < at && at < b.end);
  const next = topBlocks.find((b) => b.start >= at);
  const textless = textlessAt(at, r);
  if (textless && (inside || !next || textless.start < next.start)) return whole(textless.node, false);
  if (inside) return r;
  const block = next ?? lastDrawn();
  if (!block || (r && !textless && block.node.contains(r.range.startContainer))) return r;
  if (next && r && !map!.inOrder && at < r.end && r.start < next.start) return r;
  if (!next && r && !(block.node.compareDocumentPosition(r.range.startContainer) & Node.DOCUMENT_POSITION_PRECEDING)) return r;
  return whole(block.node, !next);
}

// An image is drawn once its bytes come, with nothing painted anew, so its range holds what shows until then too.
function whole(node: Element, past: boolean): Point {
  const range = document.createRange();
  range.setStartBefore(node);
  range.setEndAfter(standIn(node));
  return { range, ranges: [range], blocks: [node], past };
}

// The first image or rule at or after a point of the source and before text, what's found after the point.
function textlessAt(at: number, text: SourceRange | undefined): TopBlock | undefined {
  let first: TopBlock | undefined;
  for (const e of elements) {
    if (!e.node.matches('img, hr') || e.end <= at || (text && text.end > at && text.start < e.end)) continue;
    if (first && first.start <= e.start) continue;
    // Not one under the field, or in closed details.
    if (standIn(e.node).checkVisibility()) first = e;
  }
  return first;
}

// Where a point's line is: its text's, or of a block taken whole, which can be taller than the window, the first
// line that shows of it, or the last when the point is past it.
function pointRects({ ranges, blocks, past }: Point): Rect[] {
  const shown = rects(ranges);
  if (blocks.length === 0 || shown.length === 0) return shown;
  const box = bounds(ranges);
  const height = Math.min(box.height, parseFloat(getComputedStyle(article).lineHeight));
  return [{ ...box, top: past ? box.top + box.height - height : box.top, height }];
}

function lastDrawn(): TopBlock | undefined {
  let last = topBlocks.at(0);
  for (const b of topBlocks) if (last!.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING) last = b;
  return last;
}

function rects(ranges: Range[]): Rect[] {
  return ranges.flatMap(clientRects).slice(0, MAX_RECTS).map(toRect);
}

// The boxes a diagram or a table scrolls in: what's scrolled out of one doesn't show.
const SCROLL_BOXES = '.table-view, .diagram-view';

function visible(box: Element): { left: number; top: number; right: number; bottom: number } {
  const b = box.getBoundingClientRect();
  const [left, top] = [b.left + box.clientLeft, b.top + box.clientTop];
  return { left, top, right: left + box.clientWidth, bottom: top + box.clientHeight };
}

// The part of range inside box.
function within(range: Range, box: Element): Range {
  const inside = document.createRange();
  inside.selectNodeContents(box);
  if (inside.compareBoundaryPoints(Range.START_TO_START, range) < 0) inside.setStart(range.startContainer, range.startOffset);
  if (inside.compareBoundaryPoints(Range.END_TO_END, range) > 0) inside.setEnd(range.endContainer, range.endOffset);
  return inside;
}

// Range.getClientRects ignores overflow: each rect inside a box is clipped to what the box shows, so a
// part scrolled out of view sits on the box's edge nearest to it.
function clientRects(range: Range): DOMRect[] {
  const boxes = Array.from(article.querySelectorAll(SCROLL_BOXES)).filter((b) => range.intersectsNode(b));
  if (boxes.length === 0) return Array.from(range.getClientRects());
  const out: DOMRect[] = [];
  const add = (r: Range, box?: Element) => {
    if (r.collapsed) return;
    const v = box && visible(box);
    const x = (n: number) => (v ? Math.min(v.right, Math.max(v.left, n)) : n);
    const y = (n: number) => (v ? Math.min(v.bottom, Math.max(v.top, n)) : n);
    for (const c of r.getClientRects()) out.push(new DOMRect(x(c.left), y(c.top), x(c.right) - x(c.left), y(c.bottom) - y(c.top)));
  };
  // Outside the boxes, between them, and inside each.
  const rest = range.cloneRange();
  for (const box of boxes) {
    const before = rest.cloneRange();
    before.setEndBefore(box);
    add(before);
    add(within(range, box), box);
    rest.setStartAfter(box);
  }
  add(rest);
  return out;
}

// Where a selection or a passage is: the box around what shows of it, as a highlight's rects are.
function bounds(ranges: Range[]): Rect {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const r of ranges.flatMap(clientRects)) {
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  return toRect(left > right ? ranges[0].getBoundingClientRect() : new DOMRect(left, top, right - left, bottom - top));
}

// Whether sel was made toward the doc's start, its focus before its anchor.
function isBackward(sel: Selection): boolean {
  const anchor = document.createRange();
  anchor.setStart(sel.anchorNode!, sel.anchorOffset);
  return anchor.comparePoint(sel.focusNode!, sel.focusOffset) < 0;
}

// The source sel covers (SourceMap.toSource).
function selectedSource(sel: Selection): SourceRange | undefined {
  return map?.toSource(sel.getRangeAt(0), isBackward(sel));
}

// The edge of the selected character next to sel's focus: its right edge going forward, its left edge
// going backward, so it's on a line where something is selected, and clipped as a highlight's rects are.
// With no such character shown (a selection of a diagram alone), the edge of the selection's box.
function focusEdge(sel: Selection, range: Range): Rect {
  const backward = isBackward(sel);
  const c = endChar(range, !backward, (char) => clientRects(char).find((r) => r.height > 0));
  if (c) return toRect(new DOMRect(backward ? c.rect.left : c.rect.right, c.rect.top, 0, c.rect.height));
  const box = bounds([range]);
  return { ...box, left: backward ? box.left : box.left + box.width, width: 0 };
}

// The doc's selected character nearest range's start or end for which box gives a box, and that box.
function endChar(range: Range, end: boolean, box: (char: Range) => DOMRect | undefined): { text: Text; rect: DOMRect } | undefined {
  const texts = textIn(range).filter((t) => map?.isText(t));
  for (const t of end ? texts.reverse() : texts) {
    const from = t === range.startContainer ? range.startOffset : 0;
    const to = t === range.endContainer ? range.endOffset : t.length;
    for (let i = end ? to - 1 : from; i >= from && i < to; i += end ? -1 : 1) {
      const char = document.createRange();
      char.setStart(t, i);
      char.setEnd(t, i + 1);
      const rect = box(char);
      if (rect) return { text: t, rect };
    }
  }
  return undefined;
}

// Opens or closes the properties and lays out again what's marked in them, as Show changes does.
function layProperties(open: boolean): void {
  propertiesOpen = open;
  foldProperties(properties!.node, open);
  paintChanges();
  paint();
  if (!place) readPlace();
  reportImages();
  void drawDiagrams(seq);
}

// The owner's own toggle moves the doc, so the place is read again in what it lays out.
function toggleProperties(open: boolean): void {
  const sel = document.getSelection();
  if (sel?.rangeCount && sel.getRangeAt(0).intersectsNode(properties!.node)) collapse();
  place = undefined;
  layProperties(open);
}

// Opens the closed properties for what lies in them, unless the byline or the tags show it already, or they would
// show nothing of it, as of a comment in the YAML, which only their line marks.
function openPropertiesFor(range: SourceRange | undefined): void {
  if (!properties || propertiesOpen || !range || range.start >= range.end) return;
  if (range.start < properties.start || range.end > properties.end) return;
  if (map?.toRange(range.start, range.end, document)?.blocks.length === 0) return;
  keepPlace();
  foldProperties(properties.node, true);
  const shows = !!map?.toRange(range.start, range.end, document);
  foldProperties(properties.node, false);
  if (shows) openProperties();
}

function openProperties(): void {
  keepPlace();
  // The line, which goes.
  if (place && properties!.node.contains(place.node)) place = undefined;
  layProperties(true);
}

// Scrolls the boxes the highlight or change id is in, where it doesn't show, to show it in their middle,
// and reports where it is then.
function reveal(id: string, again = false): void {
  const change = changes.find((c) => c.id === id);
  if (again) {
    // Opened when it was first asked for.
  } else if (change?.properties) {
    if (closedLine() && !change.properties.every(showsOutside)) openProperties();
  } else openPropertiesFor(highlights.find((h) => h.id === id) ?? change);
  // Asked for anew: the passage followed before doesn't go on lighting up while the page scrolls.
  if (!again) followed = undefined;
  const range = (painted.find((p) => p.id === id)?.at ?? shownChanges.find((c) => c.id === id)?.added)?.range;
  for (const box of range ? article.querySelectorAll<HTMLElement>(SCROLL_BOXES) : []) {
    if (!range!.intersectsNode(box)) continue;
    const r = within(range!, box).getClientRects()[0];
    if (!r) continue;
    const v = visible(box);
    if (r.left < v.left || r.right > v.right) box.scrollLeft += r.left - v.left - (box.clientWidth - Math.min(r.width, box.clientWidth)) / 2;
    if (r.top < v.top || r.bottom > v.bottom) box.scrollTop += r.top - v.top - (box.clientHeight - Math.min(r.height, box.clientHeight)) / 2;
  }
  reportPositions(id);
}

// The blocks holding text of these ranges, at these points, or around these elements, glow once.
function flash(ranges: FlashRange[], points: number[], within: Element[] = []): void {
  const glowing = new Set(within.map((e) => flashBlock(e) ?? e));
  const found = [...ranges.map(({ start, end }) => (end > start ? map?.toRange(start, end, document) : undefined)), ...points.map(pointAt)];
  for (const r of found) {
    if (!r) continue;
    for (const b of r.blocks) glowing.add(flashBlock(b) ?? b);
    for (const t of r.ranges.flatMap(textIn)) {
      const b = t.parentElement && flashBlock(t.parentElement);
      // A range over the block being edited holds the preview under it too.
      if (b && !b.closest(`.${REMOVED_CLASS}`) && !inPreview(b)) glowing.add(b);
    }
  }
  for (const b of glowing) {
    b.classList.remove(FLASH_CLASS);
    // Restarts the glow of a block still glowing.
    void (b as HTMLElement).offsetWidth;
    b.classList.add(FLASH_CLASS);
  }
}

// A diagram glows whole: its code, which the range holds until it's drawn, is hidden once it is.
function flashBlock(e: Element): Element | null {
  return e.closest(`.${MERMAID_CLASS}`) ?? e.closest(FLASH_BLOCKS);
}

// The text nodes holding some of range's text.
function textIn(range: Range): Text[] {
  const root = range.commonAncestorContainer;
  if (root.nodeType === Node.TEXT_NODE) return [root as Text];
  const out: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    if (range.intersectsNode(t) && t.data.trim()) out.push(t);
  }
  return out;
}

function svgElement<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

// A line of a passage's text: the box around its text there, and where it's clipped if it scrolls.
interface TextLine {
  left: number;
  top: number;
  right: number;
  bottom: number;
  clip?: Clip;
}

// Where text inside a scrolling element shows: the element's box, less a table's sticky header row and
// first column for the cells that scroll under them.
interface Clip {
  scroller: Element;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

// The lines of the ranges' text, in order, found from its text nodes alone: the fragments of the elements
// around them, such as inline code's padding, aren't text. Text in blocks, which are outlined whole, and
// in controls, which aren't the doc's, has none. A line inside a scrolling element is where its text is
// laid out, scrolled out of view or not.
function textLines(ranges: Range[], blocks: Element[], clipOf: (e: Element) => Clip | undefined): TextLine[] {
  const lines: TextLine[] = [];
  for (const [range, t] of ranges.flatMap((r) => textIn(r).map((t) => [r, t] as const))) {
    if (!map?.isText(t) || !t.parentElement || blocks.some((b) => b.contains(t))) continue;
    const part = document.createRange();
    part.selectNodeContents(t);
    if (t === range.startContainer) part.setStart(t, range.startOffset);
    if (t === range.endContainer) part.setEnd(t, range.endOffset);
    const clip = clipOf(t.parentElement);
    for (const r of part.getClientRects()) {
      if (r.width === 0 || r.height === 0) continue;
      // On the same line: mostly level with it, and next to it rather than across a table cell's padding.
      const same = lines.find((l) => {
        const half = Math.min(l.bottom - l.top, r.height) / 2;
        const level = Math.min(l.bottom, r.bottom) - Math.max(l.top, r.top) >= half;
        const near = Math.max(l.left, r.left) - Math.min(l.right, r.right) <= half;
        return l.clip === clip && level && near;
      });
      if (!same) lines.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, clip });
      else Object.assign(same, { left: Math.min(same.left, r.left), top: Math.min(same.top, r.top), right: Math.max(same.right, r.right), bottom: Math.max(same.bottom, r.bottom) });
    }
  }
  return lines;
}

// The highlight whose strokes were asked to pulse once, so the eye lands on them,
// and when. PULSE_MS is frame.css's shit-pulse.
const PULSE_CLASS = 'pulse';
const PULSE_MS = 900;
let pulse: { id: string; at: number } | undefined;

// The highlights reported where they are but never drawn.
const UNDRAWN: ReadonlySet<HighlightKind> = new Set(['resolved', 'passage', 'point']);

// Marks each painted passage but the undrawn with marker strokes, a stroke per line of its text, in a
// layer over the doc. Opaque backgrounds (table cells,
// code, a full-screen block) would hide a layer under the text. Strokes in a scrolling element are clipped
// to it, and those in a full-screen block are drawn in a layer of its own, which is above the doc's.
function drawStrokes(): void {
  for (const l of article.querySelectorAll(`.${STROKES_CLASS}`)) l.remove();
  strokesLayer.replaceChildren();
  const screen = article.querySelector('.fullscreen');
  if (screen) screen.append(svgElement('svg', { class: STROKES_CLASS, 'aria-hidden': 'true' }));
  const draw = strokeDrawer((layer) => layer);
  const pulsed = pulse && performance.now() - pulse.at < PULSE_MS ? pulse : undefined;
  drawnOf.clear();
  for (const p of painted) {
    if (UNDRAWN.has(p.kind)) continue;
    const kind = p.id === pulsed?.id ? `${p.kind} ${PULSE_CLASS}` : p.kind;
    const lines = draw(p.at.ranges, p.at.blocks, kind, (i) => strokes(p.seed, i, p.kind !== 'thread'), p.conflict);
    drawnOf.set(p.id, [...lines.map((l) => l.stroke), ...p.at.blocks]);
  }
  markOutlined();
  for (const o of overlaps) draw(o.at.ranges, o.at.blocks, `overlap depth-${o.depth}`, (i, _, width) => overlapStrokes(o.depth, i, width));
  // Strokes drawn again mid-pulse go on with it rather than start it over.
  for (const s of document.querySelectorAll<SVGElement>(`.${STROKES_CLASS} .${PULSE_CLASS}`)) {
    s.style.setProperty('--pulse-delay', `${pulsed!.at - performance.now()}ms`);
  }
  drawGlows(draw);
  drawFollowed(draw);
  drawSelection();
}

// The highlight the viewer has outlined in ink (messages.ts, 'outline'), and what is drawn of each: its strokes and
// its blocks. Marked on those rather than drawn with them, so a hover paints and reports nothing anew.
const OUTLINED_ATTR = 'data-outlined';
let outlined: string | null = null;
const drawnOf = new Map<string, Element[]>();
function markOutlined(): void {
  for (const e of document.querySelectorAll(`[${OUTLINED_ATTR}]`)) e.removeAttribute(OUTLINED_ATTR);
  for (const e of (outlined !== null && drawnOf.get(outlined)) || []) e.setAttribute(OUTLINED_ATTR, '');
}

// The words glowing, and since when. GLOW_MS is frame.css's shit-glow. Their strokes' class isn't
// tokens.css's glow, which colours an element's background.
const GLOW_CLASS = 'word-glow';
const GLOW_MS = 1000;
let glow: { words: FlashRange[]; at: number } | undefined;

function drawGlows(draw: ReturnType<typeof strokeDrawer>): void {
  if (!glow || performance.now() - glow.at >= GLOW_MS) return;
  // Diagrams glow as blocks (glowWords).
  const diagrams = Array.from(article.querySelectorAll(`.${MERMAID_CLASS}`));
  glow.words.forEach((w, i) => {
    const r = map?.toRange(w.start, w.end, document);
    if (r) draw(r.ranges, [...r.blocks, ...diagrams], GLOW_CLASS, (line) => strokes(`glow ${i}`, line, false));
  });
  for (const s of document.querySelectorAll<SVGElement>(`.${STROKES_CLASS} .${GLOW_CLASS}`)) {
    s.style.setProperty('--glow-delay', `${glow.at - performance.now()}ms`);
  }
}

document.addEventListener('animationend', (e) => {
  if (e.animationName.startsWith('shit-glow')) (e.target as Element).remove();
});

// The linked passage the page went to, which lights up (followed.ts): since when, once a frame showed it, so one
// opened in a background tab waits to be seen, and how long its marker takes, kept when it's laid out again.
const FOLLOWED_CLASS = 'followed';
const FOLLOWED_ATTR = 'data-followed';
let followed: { id: string; still: boolean; since?: number; sweep?: number } | undefined;
// What is drawn of it: each line's width, the clip its strokes show through and their box, and the borders.
let followedLines: { width: number; clip: SVGRectElement; box: { x: number; width: number } }[] = [];
let followedBorders: (SVGElement | HTMLElement)[] = [];
let followedFrame = 0;

function follow(id: string): void {
  followed = { id, still: matchMedia('(prefers-reduced-motion: reduce)').matches };
  drawStrokes();
  if (!followedFrame) followedFrame = requestAnimationFrame(followOn);
}

function followOn(): void {
  followedFrame = 0;
  if (!followed) return;
  followed.since ??= performance.now();
  const moment = followedMoment();
  if (moment) {
    showFollowed(moment);
    followedFrame = requestAnimationFrame(followOn);
  } else {
    followed = undefined;
    drawStrokes();
  }
}

function followedMoment(): Moment | undefined {
  return followed && momentAt(followed.since === undefined ? 0 : performance.now() - followed.since, followed.sweep ?? 0, followed.still);
}

// Its strokes, a clip and a border over each, in the group that clips them to a scrolling block. It isn't
// dropped while the passage has no place, as between a new version and the passages in it.
function drawFollowed(draw: ReturnType<typeof strokeDrawer>): void {
  for (const b of article.querySelectorAll<HTMLElement>(`[${FOLLOWED_ATTR}]`)) {
    b.removeAttribute(FOLLOWED_ATTR);
    b.style.removeProperty('--border');
  }
  followedLines = [];
  followedBorders = [];
  const h = followed && highlights.find((h) => h.id === followed!.id && h.kind === 'passage');
  const at = h && litAt(h);
  if (!at) return;
  const passes = (line: number) => strokes(h.id, line, true);
  draw(at.ranges, at.blocks, FOLLOWED_CLASS, passes).forEach(({ line, box, stroke }, i) => {
    const id = `shit-clip-${clipIds++}`;
    const clip = svgElement('rect', { y: box.top, height: box.height });
    const clipPath = svgElement('clipPath', { id });
    clipPath.append(clip);
    const shown = svgElement('g', { 'clip-path': `url(#${id})` });
    const border = svgElement('g', { class: 'followed-border' });
    const outline = stroke.cloneNode() as SVGSVGElement;
    outline.setAttribute('class', 'marker');
    outline.append(svgElement('path', { d: passes(i)[0] }));
    border.append(outline);
    stroke.replaceWith(clipPath, shown, border);
    shown.append(stroke);
    followedBorders.push(border);
    // Swept over the part a scrolling block shows: over the rest, the marker would seem to stop.
    const { left, right, top, bottom } = line.clip ?? line;
    const cut = { left: Math.max(0, left - line.left), right: Math.max(0, line.right - right) };
    const width = line.right - line.left - cut.left - cut.right;
    if (width <= 0 || line.bottom <= top || line.top >= bottom) return;
    followedLines.push({ width, clip, box: { x: box.left + cut.left, width: box.width - cut.left - cut.right } });
  });
  for (const b of at.blocks as HTMLElement[]) followedBorders.push(b);
  followed!.sweep ??= sweepTime(
    followedLines.map((l) => l.width),
    article.getBoundingClientRect().width,
  );
  const moment = followedMoment();
  if (moment) showFollowed(moment);
}

function showFollowed(moment: Moment): void {
  const spans = lineSpans(
    followedLines.map((l) => l.width),
    moment,
  );
  followedLines.forEach(({ clip, box }, i) => {
    clip.setAttribute('x', String(box.x + spans[i].from * box.width));
    clip.setAttribute('width', String((spans[i].to - spans[i].from) * box.width));
  });
  for (const b of followedBorders) {
    b.style.setProperty('--border', `${moment.border}px`);
    if (b instanceof HTMLElement) b.toggleAttribute(FOLLOWED_ATTR, moment.border > 0);
  }
}

// Where a linked passage's text is, and what of it is lit whole: a diagram, or what holds source that draws no
// text, such as an image's.
function litAt(h: SourceHighlight): Pick<RenderedRange, 'ranges' | 'blocks'> | undefined {
  const r = map?.toRange(h.start, h.end, document);
  if (!r) {
    const holder = holding(h);
    return holder && { ranges: [], blocks: [holder] };
  }
  const diagrams = r.ranges.flatMap(textIn).flatMap((t) => t.parentElement?.closest(`.${MERMAID_CLASS}`) ?? []);
  // One not drawn yet is its code: once drawn, it's in blocks. The box it scrolls in would cut off a border around it.
  const whole = [...r.blocks.map((b) => b.closest('.diagram-view') ?? b), ...diagrams.filter((d) => !r.blocks.some((b) => d.contains(b)))];
  return { ranges: r.ranges, blocks: [...new Set(whole)] };
}

// A block passage, outlined whole, pulses its outline (frame.css). Redraws don't touch the block, so its
// pulse runs on; dropping the attribute and reading layout before setting it again starts a new one.
const PULSE_ATTR = 'data-pulse';
function pulseStrokes(id: string): void {
  pulse = { id, at: performance.now() };
  drawStrokes();
  for (const b of article.querySelectorAll(`[${PULSE_ATTR}]`)) b.removeAttribute(PULSE_ATTR);
  const outlined = painted.find((p) => p.id === id)?.at.blocks ?? [];
  if (outlined.length) void article.offsetWidth;
  for (const b of outlined) b.setAttribute(PULSE_ATTR, '');
}

// The selection is drawn as a thread's passage is, from a seed of its own,
// in a group of each layer, so a drag redraws it alone. Its blocks
// (diagrams, images) are outlined as a thread's are. Removed text maps to no source, so it shows none.
const SELECTION_CLASS = 'selection';
const SELECTED = 'data-selected';
const selectionSeed = selectionSeeds();
function drawSelection(): void {
  for (const g of document.querySelectorAll(`.${STROKES_CLASS} > .${SELECTION_CLASS}`)) g.remove();
  for (const b of article.querySelectorAll(`[${SELECTED}]`)) b.removeAttribute(SELECTED);
  const sel = document.getSelection();
  const seed = selectionSeed(!sel || sel.rangeCount === 0 || sel.isCollapsed);
  if (!seed || !map || seq < 0) {
    placeHandles();
    return;
  }
  const range = sel!.getRangeAt(0);
  const s = selectedSource(sel!);
  const mapped = s && map.toRange(s.start, s.end, document);
  const blocks = mapped ? [...mapped.blocks] : [];
  for (const img of article.querySelectorAll('img')) {
    if (range.intersectsNode(img) && !img.closest(`.${REMOVED_CLASS}`) && !blocks.some((b) => b.contains(img))) blocks.push(standIn(img));
  }
  for (const b of blocks) b.setAttribute(SELECTED, '');
  const backward = range.startContainer !== sel!.anchorNode || range.startOffset !== sel!.anchorOffset;
  const clipOf = clipper();
  const draw = strokeDrawer((layer) => {
    let g = layer.querySelector<SVGGElement>(`:scope > .${SELECTION_CLASS}`);
    if (!g) layer.append((g = svgElement('g', { class: SELECTION_CLASS })));
    return g;
  }, clipOf);
  draw([range], blocks, SELECTION_CLASS, (i, count) => strokes(seed, selectionLine(i, count, backward), false));
  placeHandles(s ? range : undefined, clipOf);
}

// Handles at the selection's ends adjust it by words, with a mouse or trackpad;
// on a touch screen the platform's do. They take pointer events, unlike the
// strokes, and stay in a layer of their own across redraws, so a dragged one keeps its pointer capture.
// The layer is above a block shown full screen, where only the handles of ends inside the block show.
const HANDLE = { width: 24, knob: 12 };
const finePointer = matchMedia('(pointer: fine)');
const handlesLayer = document.createElement('div');
handlesLayer.className = 'handles';
handlesLayer.setAttribute('aria-hidden', 'true');
handlesLayer.style.setProperty('--knob', `${HANDLE.knob}px`);
const handles = [newHandle(), newHandle()];
handlesLayer.append(...handles);
document.body.append(handlesLayer);
finePointer.addEventListener('change', () => {
  selectionMoved();
  reportSelection();
});
// The handle being dragged, and the selection's other end, which stays.
let handleDrag: { handle: HTMLElement; node: Node; offset: number } | undefined;

// Shows the handles at range's ends, or hides them without one. None show while the selection is being
// made by a drag, but the dragged handle never hides, which would lose its capture. A handle dragged past
// the other end is drawn at the other end, and keeps the drag through its capture.
function placeHandles(range?: Range, clipOf?: (e: Element) => Clip | undefined): void {
  const show = finePointer.matches && (handleDrag || !pressed?.down);
  const origin = handlesLayer.getBoundingClientRect();
  for (const [h, side] of [
    [handles[0], 'start'],
    [handles[1], 'end'],
  ] as const) {
    const at = range && show ? handleAt(range, side, clipOf) : undefined;
    if (!at) {
      if (h !== handleDrag?.handle) h.hidden = true;
      continue;
    }
    const { box, clip } = at;
    h.className = `handle ${side}`;
    Object.assign(h.style, {
      left: `${box.left - origin.left}px`,
      top: `${box.top - origin.top}px`,
      width: `${box.width}px`,
      height: `${box.height}px`,
    });
    // Inside a scrolling block it moves with the text and is clipped to what the block shows.
    h.style.clipPath = clip
      ? `inset(${Math.max(0, clip.top - box.top)}px ${Math.max(0, box.left + box.width - clip.right)}px ${Math.max(0, box.top + box.height - clip.bottom)}px ${Math.max(0, clip.left - box.left)}px)`
      : '';
    h.hidden = false;
  }
}

// The box of the handle at range's start or end, and the clip of its text, or nothing where none shows.
function handleAt(range: Range, side: 'start' | 'end', clipOf?: (e: Element) => Clip | undefined): { box: DOMRect; clip?: Clip } | undefined {
  const c = endChar(range, side === 'end', (char) => Array.from(char.getClientRects()).find((r) => r.height > 0 && char.toString().trim()));
  const screen = article.querySelector('.fullscreen');
  if (!c || (screen && !screen.contains(c.text))) return undefined;
  const x = side === 'start' ? c.rect.left : c.rect.right;
  const box = new DOMRect(x - HANDLE.width / 2, c.rect.top - (side === 'start' ? HANDLE.knob : 0), HANDLE.width, c.rect.height + HANDLE.knob);
  return { box, clip: clipOf?.(c.text.parentElement!) };
}

// The parts of the handles at range's ends that show and take the pointer, for the viewer to keep its
// Comment button off them. With a fine pointer, whether or not they show yet: they do once a drag that
// makes the selection is released.
function handleBoxes(range: Range): Rect[] {
  if (!finePointer.matches) return [];
  const clipOf = clipper();
  const boxes: Rect[] = [];
  for (const side of ['start', 'end'] as const) {
    const at = handleAt(range, side, clipOf);
    if (!at) continue;
    const { box, clip } = at;
    const [left, top] = [Math.max(box.left, clip?.left ?? -Infinity), Math.max(box.top, clip?.top ?? -Infinity)];
    const [right, bottom] = [Math.min(box.right, clip?.right ?? Infinity), Math.min(box.bottom, clip?.bottom ?? Infinity)];
    if (right > left && bottom > top) boxes.push(toRect(new DOMRect(left, top, right - left, bottom - top)));
  }
  return boxes;
}

function newHandle(): HTMLElement {
  const h = document.createElement('div');
  h.className = 'handle';
  h.hidden = true;
  h.addEventListener('pointerdown', (e) => {
    const range = document.getSelection()?.rangeCount ? document.getSelection()!.getRangeAt(0) : undefined;
    if (e.button !== 0 || !range) return;
    // No native selection starts.
    e.preventDefault();
    handleDrag = h.classList.contains('start')
      ? { handle: h, node: range.endContainer, offset: range.endOffset }
      : { handle: h, node: range.startContainer, offset: range.startOffset };
    h.setPointerCapture(e.pointerId);
  });
  h.addEventListener('pointermove', (e) => {
    if (handleDrag?.handle === h) moveHandle(e.clientX, e.clientY);
  });
  const release = () => {
    if (handleDrag?.handle !== h) return;
    handleDrag = undefined;
    selectionMoved();
  };
  h.addEventListener('pointerup', release);
  h.addEventListener('lostpointercapture', release);
  return h;
}

// Moves the dragged end to the word boundary nearest the point, keeping the other as the anchor, and
// reports the selection at once: the strokes and the Comment button follow the drag.
function moveHandle(x: number, y: number): void {
  const drag = handleDrag!;
  // A new render replaced the doc.
  if (!drag.node.isConnected) return;
  const at = docPointAt(x, y);
  if (!at || (at.node === drag.node && at.offset === drag.offset)) return;
  document.getSelection()!.setBaseAndExtent(drag.node, drag.offset, at.node, at.offset);
  selectionMoved();
  reportSelection();
}

// The word boundary in the doc's text nearest a point of the frame. Over the source view's line numbers,
// generated content, the caret is at the start of the line there. A point outside the frame, where a
// captured drag goes on, counts as the nearest point inside it.
function docPointAt(x: number, y: number): { node: Text; offset: number } | undefined {
  x = Math.min(Math.max(x, 0), window.innerWidth - 1);
  y = Math.min(Math.max(y, 0), window.innerHeight - 1);
  // The handles would be found under the point instead of the doc.
  handlesLayer.style.visibility = 'hidden';
  const caret = caretAt(x, y);
  handlesLayer.style.removeProperty('visibility');
  if (!(caret?.node instanceof Text) || !map?.isText(caret.node)) return undefined;
  return { node: caret.node, offset: nearestWordBoundary(caret.node.data, caret.offset) };
}

function caretAt(x: number, y: number): { node: Node; offset: number } | undefined {
  if ('caretPositionFromPoint' in document) {
    const p = document.caretPositionFromPoint(x, y);
    return p ? { node: p.offsetNode, offset: p.offset } : undefined;
  }
  const r = (document as Document).caretRangeFromPoint(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : undefined;
}

// Where the text in an element is clipped, if it's in a scrolling one. Each draw gets one, since where
// scrolling elements are and how they're clipped holds until the layout changes.
function clipper(): (e: Element) => Clip | undefined {
  const scrollers = new Map<Element, Element | undefined>();
  const scrollerOf = (e: Element): Element | undefined => {
    if (e === article || !article.contains(e)) return undefined;
    if (!scrollers.has(e)) {
      const s = getComputedStyle(e);
      scrollers.set(e, s.overflowX !== 'visible' || s.overflowY !== 'visible' ? e : scrollerOf(e.parentElement!));
    }
    return scrollers.get(e);
  };
  const sticky = (e: Element | null | undefined): e is Element => !!e && getComputedStyle(e).position === 'sticky';
  const clips = new Map<string, Clip>();
  const scrollerIds = new Map<Element, number>();
  return (e: Element): Clip | undefined => {
    const scroller = scrollerOf(e);
    if (!scroller) return undefined;
    const cell = e.closest('td, th');
    const first = cell && scroller.contains(cell) ? cell.parentElement!.firstElementChild : undefined;
    const header = cell && scroller.contains(cell) ? cell.closest('table')!.tHead?.querySelector('th') : undefined;
    const underColumn = first !== cell && sticky(first);
    const underHeader = !!header && !cell!.closest('thead') && sticky(header);
    if (!scrollerIds.has(scroller)) scrollerIds.set(scroller, scrollerIds.size);
    const key = `${scrollerIds.get(scroller)} ${underColumn} ${underHeader}`;
    if (!clips.has(key)) {
      const v = visible(scroller);
      const left = underColumn ? Math.max(v.left, first!.getBoundingClientRect().right) : v.left;
      const top = underHeader ? Math.max(v.top, header.getBoundingClientRect().bottom) : v.top;
      clips.set(key, { scroller, left, top, right: v.right, bottom: v.bottom });
    }
    return clips.get(key);
  };
}

// Draws marker strokes, a stroke per line of a passage's text, in the doc's layer or a full-screen block's,
// in what into gives for the layer. Each call to drawStrokes or drawSelection gets one.
let clipIds = 0;
function strokeDrawer(into: (layer: SVGSVGElement) => SVGElement, clipOf = clipper()) {
  const screen = article.querySelector('.fullscreen');
  const screenLayer = screen?.querySelector<SVGSVGElement>(`:scope > .${STROKES_CLASS}`);

  const origins = new Map<SVGSVGElement, DOMRect>();
  const groups = new Map<Clip, SVGGElement>();
  const parentFor = (layer: SVGSVGElement, origin: DOMRect, c?: Clip): SVGElement => {
    const parent = into(layer);
    if (!c) return parent;
    let g = groups.get(c);
    if (!g) {
      const id = `shit-clip-${clipIds++}`;
      const clip = svgElement('clipPath', { id });
      clip.append(svgElement('rect', { x: c.left - origin.left, y: c.top - origin.top, width: Math.max(0, c.right - c.left), height: Math.max(0, c.bottom - c.top) }));
      g = svgElement('g', { 'clip-path': `url(#${id})` });
      parent.append(clip, g);
      groups.set(c, g);
    }
    return g;
  };

  // kind is the strokes' class; passes gives the paths of the stroke on the i-th of count lines, whose box
  // is width px wide. hatch: each line is hatched too, over the stroke, in px so the hatch keeps its angle.
  // Returns what it drew, line by line.
  return (ranges: Range[], blocks: Element[], kind: string, passes: (i: number, count: number, width: number) => string[], hatch = false) => {
    const lines = textLines(ranges, blocks, clipOf);
    return lines.map((line, i) => {
      const inScreen = screenLayer && line.clip && screen!.contains(line.clip.scroller);
      const layer = inScreen ? screenLayer : strokesLayer;
      if (!origins.has(layer)) origins.set(layer, layer.getBoundingClientRect());
      const origin = origins.get(layer)!;
      const box = strokeBox({ left: line.left - origin.left, top: line.top - origin.top, width: line.right - line.left, height: line.bottom - line.top });
      const stroke = svgElement('svg', {
        class: `marker ${kind}`,
        x: box.left,
        y: box.top,
        width: box.width,
        height: box.height,
        viewBox: `0 0 ${BOX.width} ${BOX.height}`,
        preserveAspectRatio: 'none',
      });
      for (const d of passes(i, lines.length, box.width)) stroke.append(svgElement('path', { d }));
      const parent = parentFor(layer, origin, line.clip);
      parent.append(stroke);
      if (hatch && !hatchDefs.isConnected) document.body.append(hatchDefs);
      if (hatch) parent.append(svgElement('rect', { class: `${HATCH_CLASS} ${kind}`, x: box.left, y: box.top, width: box.width, height: box.height }));
      return { line, box, stroke };
    });
  };
}

// A removed key's row in a group of the properties has no box but its cells'.
function boxOf(e: Element): DOMRect {
  const own = e.getBoundingClientRect();
  if (own.height > 0) return own;
  const range = document.createRange();
  range.selectNodeContents(e);
  return range.getBoundingClientRect();
}

// revealed names the reveal these positions answer.
function reportPositions(revealed?: string): void {
  if (seq < 0) return;
  keepPlace();
  // The viewer has the height the positions are laid out in before them: a render's first positions
  // take its placeholder out for the doc. Reported here rather than left to the resize observer, which
  // misses a height that changes and changes back within a task.
  reportHeight();
  drawStrokes();
  const positions: HighlightPosition[] = painted.map(({ id, at, point }) => ({ id, rects: point ? pointRects(point) : rects(at.ranges) }));
  const drawn: HTMLElement[] = [];
  const mark = (kind: string, rs: Rect[]) => {
    if (rs.length === 0) return;
    const top = Math.min(...rs.map((r) => r.top));
    const m = document.createElement('div');
    m.className = `shit-mark ${kind}`;
    m.style.top = `${top}px`;
    m.style.height = `${Math.max(...rs.map((r) => r.top + r.height)) - top}px`;
    drawn.push(m);
  };
  for (const c of shownChanges) {
    const added = c.added ? rects(c.added.ranges) : [];
    const removed = c.removed.map((e) => toRect(boxOf(e)));
    for (const r of c.added?.ranges ?? []) mark('added', rects([r]));
    for (const r of removed) mark('removed', [r]);
    positions.push({ id: c.id, rects: [...added, ...removed] });
  }
  marks.replaceChildren(...drawn);
  layoutAdds();
  reportHover();
  reportPointed();
  post({ kind: 'positions', seq, positions, ...(revealed !== undefined && { revealed }) });
}

// Scrolling and zooming within a block move highlights and the selection many times a frame; they're
// reported once.
let positionsFrame = 0;
function positionsMoved(): void {
  if (positionsFrame) return;
  positionsFrame = requestAnimationFrame(() => {
    positionsFrame = 0;
    reportPositions();
    reportSelection();
  });
}

let lastHeight = -1;
function reportHeight(force = false): void {
  if (fullscreen) return;
  const height = Math.min(Math.ceil(document.body.getBoundingClientRect().height), MAX_HEIGHT);
  if (height === lastHeight && !force) return;
  lastHeight = height;
  post({ kind: 'height', height });
}

// The owner's place, kept across every re-layout of the doc they didn't cause: a diagram drawn late, a
// removed passage closing.
// The viewer scrolls the window by as much as it moved.

// The view as the viewer last sent it, and the moves of the place sent since that it hadn't taken then.
let viewSent: { top: number; bottom: number } | undefined;
let moves: { id: number; by: number }[] = [];
let moveIds = 0;

// The view once the viewer has scrolled by the moves still to come.
function currentView(): { top: number; bottom: number } | undefined {
  if (!viewSent) return undefined;
  const by = moves.reduce((sum, m) => sum + m.by, 0);
  return { top: viewSent.top + by, bottom: viewSent.bottom + by };
}

// Whether what's drawn between top and bottom is in the view, where the owner reads; anywhere while the
// view isn't known.
function inView(top: number, bottom: number): boolean {
  const v = currentView();
  return !v || (bottom >= v.top && top <= v.bottom);
}

// The line at the view's top, or the box of the diagram or table there: a point of the doc, its source
// offset, which finds it again in a doc drawn anew (the source view's, as a removed passage leaves), and
// how far from the frame's top it's drawn. between says the offset is where the text after a change starts,
// which may be a block with no text, rather than a character of the text. box says the place is the top of
// the block holding that point.
let place: { node: Node; offset: number; source: number; top: number; between?: boolean; box?: boolean } | undefined;

function setView(top: number, bottom: number, moved: number): void {
  if (fullscreen) return;
  // A re-layout not kept yet is kept from where the view was.
  keepPlace();
  const before = currentView();
  const held = atField || fieldHolds();
  const height = bottom - top;
  const shorter = !!viewSent && height < viewSent.bottom - viewSent.top;
  // The doc moved under a mouse that didn't.
  if (viewSent && viewSent.top !== top) stopPointing();
  viewSent = { top, bottom };
  moves = moves.filter((m) => m.id > moved);
  // The text after a change stays the place until the owner scrolls or another version arrives, as does what
  // held it while passages leave: the view's top may be in the changed text, where a diagram drawn late would
  // move what follows. So does a box: a diagram not drawn again yet may end above the view's top.
  if (!(place && (place.between || place.box || passing()) && before && !scrolled(before, currentView()!))) readPlace();
  atField = fieldHolds() || (held && !!before && Math.abs(currentView()!.top - before.top) < 1);
  const typing = !!field && field.ui.focused();
  roomiest = typing ? Math.max(roomiest, height) : height;
  // The keyboard opened over the field, or grew. Not once the owner scrolled away from it.
  if (typing && held && shorter && roomiest - height > KEYBOARD_MIN) showField();
}

// Whether the owner is at the field: it's in the view, or was until the view's bottom rose past it, as when
// the browser's toolbar shows before the keyboard. Scrolling away from it ends it.
let atField = false;

// The tallest the view has been since the field took the focus: as tall as without the keyboard.
let roomiest = 0;

// The room kept around what the field needs in view, for its focus ring.
const FIELD_MARGIN = 8;

// Asks the viewer to scroll to what the owner needs of the field, where the view doesn't show it all. Not
// with a fine pointer, as on a desktop: no keyboard covers the page there, and the browser keeps the line
// typed on in view.
function showField(): void {
  if (!finePointer.matches) bringField();
}

function bringField(): void {
  if (!field) return;
  keepPlace();
  const v = currentView();
  if (!v) return;
  const needed = field.ui.needed(v.bottom - v.top - 2 * FIELD_MARGIN);
  const [top, bottom] = [needed.top - FIELD_MARGIN, needed.bottom + FIELD_MARGIN];
  if (top >= v.top && bottom <= v.bottom) return;
  // The page is as tall as the scroll needs before it's asked.
  reportHeight();
  post({ kind: 'edit-show', id: field.id, top, bottom });
}

// The field the owner went back to, until it's drawn: the rendered editor may still be loading.
let revealing: number | undefined;

function revealField(id: number): void {
  revealing = id;
  if (field?.id !== id || waiting) return;
  revealing = undefined;
  field.ui.focus();
  bringField();
}

// Scrolling moves both ends of the view; a bar or sheet coming or going, only the end it covers.
function scrolled(from: { top: number; bottom: number }, to: { top: number; bottom: number }): boolean {
  return Math.abs(to.top - from.top) >= 1 && Math.abs(to.bottom - from.bottom) >= 1;
}

// Reads the place in the view, as the owner's own moves leave it.
function readPlace(): void {
  place = undefined;
  const v = currentView();
  // At the doc's top, the place is its first line, which nothing moves.
  if (!v || !map || fullscreen || seq < 0) return;
  if (field?.ui.box.isConnected) {
    const r = field.ui.box.getBoundingClientRect();
    if (inView(r.top, r.bottom)) {
      place = { node: field.ui.box, offset: 0, source: field.start, top: r.top };
      return;
    }
  }
  // The preview grows and shrinks as the owner types: with its end at the view's top, the place is what
  // follows it.
  const under = field?.preview?.box.getBoundingClientRect();
  let block = under && under.top <= v.top && under.bottom > v.top ? following(field!.preview!.box) : blockAt(v.top);
  // A passage leaving closes above the text after it, which stays where it is.
  while (block && leaving.includes(block)) block = block.nextElementSibling ?? undefined;
  if (!block) return;
  let at: { node: Node; offset: number } = { node: block, offset: 0 };
  let box = block.matches(`.${MERMAID_CLASS}, ${SCROLL_BOXES}`) || !!block.querySelector(SCROLL_BOXES);
  if (!box) {
    const r = block.getBoundingClientRect();
    const [x, y] = [r.left + r.width / 2, Math.max(v.top, r.top) + 1];
    const caret = docPointAt(x, y) ?? textAfterStruck(x, y);
    if (caret && block.contains(caret.node)) at = caret;
    // The character there: past a short line's last one, its offset is the next block's start too.
    if (at.node instanceof Text && at.node.length > 0 && at.offset >= at.node.length) at = { node: at.node, offset: at.node.length - 1 };
    // On the properties' line or heading, whose top their first text isn't at.
    if (at.node === properties?.node) box = true;
    at = inCardAlone(at);
  }
  const source = map.offsetAt(at.node, at.offset);
  const top = drawnAt(at.node, at.offset);
  if (source !== undefined && top !== undefined) place = { ...at, source, top, box };
}

// A value of the open card that the byline or the tags show too would be found again there: its key, which only the
// card shows, is in the same row.
function inCardAlone(at: { node: Node; offset: number }): { node: Node; offset: number } {
  const key = at.node.parentElement?.closest(`.${CARD_CLASS} dl > div`)?.querySelector('dt')?.firstChild;
  const source = key ? map!.offsetAt(at.node, at.offset) : undefined;
  if (!key || source === undefined || map!.toPoint(source, document)?.range.startContainer === at.node) return at;
  return { node: key, offset: 0 };
}

// The doc's text after the struck text at a point of the frame, which is about to go.
function textAfterStruck(x: number, y: number): { node: Text; offset: number } | undefined {
  const run = struck.length > 0 ? caretAt(x, y)?.node.parentElement?.closest(`.${STRUCK_CLASS}`) : undefined;
  const next = run && map?.textsIn().find((u) => run.compareDocumentPosition(u.node) & Node.DOCUMENT_POSITION_FOLLOWING);
  return next ? { node: next.node, offset: 0 } : undefined;
}

// The element of the doc drawn after e: its next sibling, or an ancestor's, past those hidden under the
// field and passages shown as removed.
function following(e: Element): Element | undefined {
  for (let at: Element | null = e; at && at !== article; at = at.parentElement) {
    for (let next = at.nextElementSibling; next; next = next.nextElementSibling) {
      if (!next.hasAttribute(EDITED) && !next.classList.contains(REMOVED_CLASS)) return next;
    }
  }
  return undefined;
}

// The first of the doc's blocks, or the source view's lines, whose bottom is below y. Passages shown as
// removed aren't the doc's, but those leaving are where they were until they're gone. Nor are the preview
// and the blocks hidden under the field, which have no box.
function blockAt(y: number): Element | undefined {
  const blocks = Array.from(article.children).filter(
    (e) => (!e.classList.contains(REMOVED_CLASS) || leaving.includes(e)) && !e.hasAttribute(EDITED) && e !== field?.preview?.box,
  );
  let [lo, hi] = [0, blocks.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid].getBoundingClientRect().bottom > y) hi = mid;
    else lo = mid + 1;
  }
  return blocks[lo];
}

// The point of the doc a place at a source offset holds: the character there, which may end a block; or,
// between blocks, the block after it. For a box, the block of the doc holding that point, whose top is drawn
// above its first character.
function placeAt(at: number, between = false, box = false): { node: Node; offset: number } | undefined {
  const r = between ? pointAt(at) : map?.toPoint(at, document);
  if (!r) return undefined;
  const point = r.blocks[0] ? { node: r.blocks[0], offset: 0 } : { node: r.range.startContainer, offset: r.range.startOffset };
  const block = box ? Array.from(article.children).find((c) => c.contains(point.node)) : undefined;
  return block ? { node: block, offset: 0 } : point;
}

// How far from the frame's top the line of the character at a point of the doc's text is drawn, or a
// block's top: the same height for a block's first line, so a place can move from text to a block.
function drawnAt(node: Node, offset: number): number | undefined {
  if (!(node instanceof Text)) return node instanceof Element ? standIn(node).getBoundingClientRect().top : undefined;
  if (node.length === 0) return undefined;
  const char = document.createRange();
  char.setStart(node, Math.min(offset, node.length - 1));
  char.setEnd(node, Math.min(offset, node.length - 1) + 1);
  const r = char.getClientRects()[0];
  if (!r) return undefined;
  // The character's box is its font's, centred in the line's height.
  const line = node.parentElement ? parseFloat(getComputedStyle(node.parentElement).lineHeight) : NaN;
  return Number.isNaN(line) ? r.top : r.top - (line - r.height) / 2;
}

// How far the place moved since it was drawn where it was.
function placeMoved(): number {
  if (!place || fullscreen) return 0;
  if (!place.node.isConnected) {
    const at = placeAt(place.source, place.between, place.box);
    if (!at) {
      place = undefined;
      return 0;
    }
    Object.assign(place, at);
  }
  return (drawnAt(place.node, place.offset) ?? place.top) - place.top;
}

// Tells the viewer how far the place moved, if it did.
function keepPlace(): void {
  const by = placeMoved();
  if (place && Math.abs(by) >= 0.5) {
    place.top += by;
    moves.push({ id: ++moveIds, by });
    // With the move, so the page is as tall as the scroll needs.
    lastHeight = Math.min(Math.ceil(document.body.getBoundingClientRect().height), MAX_HEIGHT);
    post({ kind: 'place', id: moveIds, by, height: lastHeight });
  }
  // What the owner reads is below it now. In full screen the block is drawn over the window, not where
  // it is in the doc.
  if (!fullscreen && place?.box && endsAboveView(place.node as HTMLElement)) readPlace();
}

// Whether a box's block is drawn and ends above the view. A diagram not drawn yet is shorter than it will be.
function endsAboveView(block: HTMLElement): boolean {
  const v = currentView();
  if (!v || block.getBoundingClientRect().bottom > v.top) return false;
  const diagrams = [block, ...block.querySelectorAll<HTMLElement>(`.${MERMAID_CLASS}`)].filter((e) => e.matches(`.${MERMAID_CLASS}`));
  return diagrams.every((d) => failures.has(d) || !!d.querySelector(`.${DIAGRAM_CLASS} svg`));
}

// The field a block of the doc turns into for the owner to edit it, where the viewer says,
// and the blocks it stands in for, hidden while it's open. Only while the
// doc shown takes edits.
let editsOn = false;
// No block opens but the field open already.
let editsHeld = false;
// The viewer's bar holds the field's Cancel and Save.
let editBar = false;
// The rendered draft shows under the field.
let previewOn = false;
// marginBottom is what keeps the doc after the field where it was after the blocks it stands in for.
let field: { id: number; ui: Field; start: number; end: number; hidden: Element[]; marginBottom: string; preview?: Preview } | undefined;

// The rendered editor, loaded with the first block that opens in it, and the field waiting for it meanwhile,
// with what a render kept of the field it replaces.
let rendered: typeof import('./renderedText') | undefined;
let loadingRendered: Promise<void> | undefined;
let waiting: { open: EditOpen; kept?: FieldAsIs } | undefined;

function awaitRendered(open: EditOpen, kept?: FieldAsIs): void {
  waiting = { open, kept: kept ?? waiting?.kept };
  loadingRendered ??= import('./renderedText').then(
    (m) => {
      rendered = m;
      const w = waiting;
      waiting = undefined;
      if (w) openField(w.open, w.kept);
    },
    (err: unknown) => {
      console.error('loading the rendered editor failed', err);
      loadingRendered = undefined;
      // Its source, rather than no field.
      const w = waiting;
      waiting = undefined;
      if (w) openField({ ...w.open, rendered: false }, w.kept);
    },
  );
}

// What a render keeps of the field: where it's drawn, whether it holds the place, and the owner's focus and
// caret in it.
interface FieldAsIs {
  top?: number;
  held: boolean;
  focused: boolean;
  putCaretBack: () => void;
}

function fieldAsIs(f: NonNullable<typeof field>): FieldAsIs {
  return {
    top: f.ui.box.isConnected ? f.ui.box.getBoundingClientRect().top : undefined,
    held: fieldHolds(),
    focused: f.ui.focused(),
    putCaretBack: f.ui.keepCaret(),
  };
}

// The field is the place while it's in the view; away from it, the owner reads elsewhere, and the view's
// top line is.
function fieldHolds(): boolean {
  return !!field && place?.node === field.ui.box;
}

function inField(n: EventTarget | Node | null | undefined): boolean {
  return !!field && n instanceof Node && field.ui.box.contains(n);
}

function inPreview(n: Node | null | undefined): boolean {
  return !!n && !!field?.preview?.box.contains(n);
}

// Shows the preview under the field, drawing its draft, or takes it away. A field edited as the doc reads has
// none: it is what the preview would show.
function layoutPreview(): void {
  if (!field) return;
  const box = field.ui.box;
  if (!previewOn || field.ui.rendered) {
    field.preview?.box.remove();
    field.preview = undefined;
    box.style.marginBottom = field.marginBottom;
    return;
  }
  field.preview ??= createPreview(document, (put) => {
    keepPlace();
    put();
    reportImages();
    keepPlace();
    reportPositions();
  });
  box.style.marginBottom = '0';
  field.preview.box.style.marginBottom = field.marginBottom;
  if (box.nextElementSibling !== field.preview.box) box.after(field.preview.box);
  drawPreview();
}

function drawPreview(): void {
  field?.preview?.show(previewSource(source, { start: field.start, end: field.end }, field.ui.markdown()), field.start === 0);
}

// The element in a list that what a point of the source goes before is drawn as: the item that starts
// there, or the block within an item.
function inListAt(list: TopBlock, at: number): Element | undefined {
  const r = map?.toRange(at, list.end, document)?.range;
  if (!r) return undefined;
  const e = r.startContainer instanceof Element ? r.startContainer : r.startContainer.parentElement;
  const item = e?.closest('li');
  if (!item || !list.node.contains(item)) return undefined;
  const before = map?.toRange(list.start, at, document)?.range.endContainer;
  if (!before || !item.contains(before)) return item;
  return Array.from(item.children).find((c) => c.contains(r.startContainer)) ?? item;
}

// The doc's elements a field at a range of the source stands in for: the top-level blocks the range
// holds, or the list item it is; for an empty range, new text or a removed block, and for one that renders
// nothing, none, and the block it goes before, as insertionBack (editor/blockAt.ts) puts a removed block's
// text. In the source view, the range's lines, and for an empty one the line it goes before.
function fieldBlocks(start: number, end: number): { hidden: Element[]; before?: Element } | undefined {
  if (view === 'source') {
    if (start === end) return { hidden: [], before: rows.find((r) => r.start >= start)?.node };
    const hidden = rows.filter((r) => r.start < end && r.end >= start).map((r) => r.node);
    return hidden.length > 0 ? { hidden } : undefined;
  }
  if (start === end) {
    const list = topBlocks.find((b) => b.start < start && start < b.end && b.node.matches('ul, ol'));
    return { hidden: [], before: (list && inListAt(list, start)) ?? topBlocks.find((b) => b.start >= start)?.node };
  }
  const top = topBlocks.filter((b) => b.start < end && start < b.end);
  if (top.length > 1 || (top.length === 1 && start <= top[0].start && top[0].end <= end)) return { hidden: top.map((b) => b.node) };
  // Inside a top-level block, or out of them, as a footnote is: the list item, or the top-level block,
  // holding the range's text.
  const r = map?.toRange(start, end, document)?.range.commonAncestorContainer;
  const e = r instanceof Element ? r : r?.parentElement;
  const item = e?.closest('li');
  if (item && article.contains(item)) return { hidden: [item] };
  const block = top[0]?.node ?? (e && Array.from(article.children).find((c) => c.contains(e)));
  // Source that renders nothing, as a link definition, whose field the source view opens: it goes where
  // it would be.
  return block ? { hidden: [block] } : { hidden: [], before: topBlocks.find((b) => b.start >= end)?.node };
}

// Turns the block at open's range into the field, or lays out the field open there anew after a render,
// keeping what was typed, the caret and focus. In the view, the block's top holds the owner's place: what
// they read doesn't move as the field opens, grows or closes, nor as a version lays the doc out anew.
function openField(open: EditOpen, kept?: FieldAsIs): void {
  const at = editsOn && open.end <= source.length ? fieldBlocks(open.start, open.end) : undefined;
  if (!at) {
    waiting = undefined;
    dropField();
    return;
  }
  // The page decides which editor; only the rendered view draws the doc as it reads. Turning a source field
  // rendered, the page decided on the draft it had, and what was typed since may not come back as it was.
  const fromSource = field?.id === open.id && !field.ui.rendered;
  const target = targetOf(open);
  const asRendered = !!open.rendered && view === 'rendered' && (!fromSource || !rendered || rendered.stillOpens(source, target, field!.ui.markdown()));
  if (asRendered && !rendered) {
    awaitRendered(open, kept ?? (field?.id === open.id ? fieldAsIs(field) : undefined));
    return;
  }
  waiting = undefined;
  keepPlace();
  const again = field?.id === open.id ? (kept ?? fieldAsIs(field)) : undefined;
  // A new item written as it reads goes in its list, right after the item before it.
  const itemBefore = asRendered && open.marker !== undefined ? newItemAfter(open.start, open.marker) : undefined;
  const first = at.hidden[0] ?? (itemBefore ? undefined : at.before);
  const topNow = () => (itemBefore ? itemBefore.getBoundingClientRect().bottom : first?.getBoundingClientRect().top) ?? article.getBoundingClientRect().bottom;
  // Where the owner sees it, before another field open goes, unless that one hides it.
  const seenAt = !again && field && !(itemBefore ?? first)?.closest(`[${EDITED}]`) ? topNow() : undefined;
  if (!again) dropField();
  const top = again?.top ?? seenAt ?? topNow();
  const holds = again ? again.held : inView(top, at.hidden.at(-1)?.getBoundingClientRect().bottom ?? top);
  // A list item edited as it reads is an item of its list, which keeps its number and those after it.
  const item = itemBefore ?? (asRendered && at.hidden[0]?.tagName === 'LI' ? at.hidden[0] : undefined);
  const tag = item ? 'LI' : 'DIV';
  let swapped = false;
  if (field && again) {
    field.ui.box.remove();
    field.preview?.box.remove();
    for (const e of field.hidden) e.removeAttribute(EDITED);
    // The view was switched, or a conflict came back to settle by hand: the other editor takes what was
    // typed so far, which the page may not have yet.
    if (field.ui.rendered !== asRendered || field.ui.box.tagName !== tag) {
      field.ui = fieldUi(open, asRendered, tag, field.ui.markdown());
      swapped = true;
    }
  } else {
    field = { id: open.id, ui: fieldUi(open, asRendered, tag, open.draft ?? open.text), start: open.start, end: open.end, hidden: [], marginBottom: '' };
  }
  const f = field!;
  f.start = open.start;
  f.end = open.end;
  f.hidden = at.hidden;
  f.ui.setBlock(open.block);
  f.ui.setBar(editBar);
  f.ui.setPreview(previewOn);
  f.ui.setState(open.state ?? 'editing', open.reason);
  f.ui.setConflict(open.conflict);
  // With the blocks' outer margins, so it starts where they did.
  const box = f.ui.box;
  box.style.marginTop = at.hidden[0] ? getComputedStyle(at.hidden[0]).marginTop : '';
  f.marginBottom = at.hidden.length ? getComputedStyle(at.hidden[at.hidden.length - 1]).marginBottom : '';
  // New text written as it reads has the margins of the blocks typed in it.
  box.toggleAttribute('data-new', asRendered && !open.block);
  if (item) {
    // A tight list's items hold no paragraph, whose margins the editor's would add.
    box.toggleAttribute('data-tight', !item.querySelector(':scope > p'));
    // The outline takes in the item's marker, in the list's indentation.
    box.style.setProperty('--list-indent', getComputedStyle(item.parentElement!).paddingLeft);
  }
  if (itemBefore) itemBefore.after(box);
  else if (first) first.before(box);
  else article.append(box);
  hideUnder(box, at.hidden);
  f.ui.fit();
  // A tap's selection held would take the caret back.
  tapped = false;
  tapSelection = undefined;
  if (!again) {
    if (!open.unfocused) f.ui.focus();
    f.ui.caretToEnd();
  } else if (swapped) {
    // The keyboard stays as it was.
    if (again.focused) f.ui.focus();
    f.ui.caretToEnd();
  } else if (again.focused) {
    f.ui.focus();
    again.putCaretBack();
  }
  if (holds) place = { node: box, offset: 0, source: open.start, top };
  // Once the place is the field: a draft with no diagram draws at once, which keeps the place, and the block
  // it held, now hidden, would measure at the frame's top.
  layoutPreview();
  keepPlace();
  reportPositions();
  reportSelection();
  if (revealing === open.id) revealField(open.id);
}

// What open is a field of: a block, or new text.
function targetOf(open: EditOpen): EditTarget {
  return open.block ? { kind: open.block, range: { start: open.start, end: open.end } } : { kind: 'new text', marker: open.marker };
}

// The list item element a new item with marker goes right after, at the source offset where it ends.
function newItemAfter(at: number, marker: string): HTMLElement | undefined {
  const range = itemEndingAt(source, at, /^[ \t]*/.exec(marker)![0]);
  const shown = range && fieldBlocks(range.start, range.end)?.hidden;
  if (shown?.length !== 1) return undefined;
  // A list of one item is that list's block.
  const item = shown[0].matches('ul, ol') ? shown[0].lastElementChild : shown[0];
  return item instanceof HTMLElement && item.tagName === 'LI' ? item : undefined;
}

// The field of open, in the rendered editor or as source, holding text.
function fieldUi(open: EditOpen, asRendered: boolean, tag: string, text: string): Field {
  const id = open.id;
  const createText = asRendered ? rendered!.renderedText(rendered!.blockOf(source, targetOf(open), text)) : createSourceText;
  const hooks: FieldHooks = {
    typed: showField,
    blurred: () => (fieldBlurred = true),
    draft: (t) => {
      post({ kind: 'edit-draft', id, text: t });
      drawPreview();
    },
    preview: (on) => post({ kind: 'edit-preview', id, on }),
    save: (t) => post({ kind: 'edit-save', id, text: t }),
    cancel: () => post({ kind: 'edit-cancel', id }),
    escape: () => post({ kind: 'edit-escape', id }),
    keepMine: () => post({ kind: 'edit-keep-mine', id }),
    takeTheirs: () => post({ kind: 'edit-take-theirs', id }),
  };
  const ui = createField(document, createText, hooks, tag.toLowerCase());
  ui.setText(text);
  return ui;
}

// Puts the field's blocks back, the first where the field was.
function closeField(): void {
  waiting = undefined;
  if (!field) return;
  keepPlace();
  const held = fieldHolds();
  const box = field.ui.box;
  const top = box.isConnected ? box.getBoundingClientRect().top : undefined;
  const next = field.hidden[0] ?? (field.preview?.box ?? box).nextElementSibling;
  const start = field.start;
  dropField();
  if (held && top !== undefined && next?.isConnected) place = { node: next, offset: 0, source: start, top };
  keepPlace();
  readPlace();
  reportPositions();
}

function dropField(): void {
  if (!field) return;
  field.ui.box.remove();
  field.preview?.box.remove();
  for (const e of field.hidden) e.removeAttribute(EDITED);
  field = undefined;
  atField = false;
}

// The field's last words reach the viewer as the page is hidden, before a phone's browser may be killed, for
// the viewer to keep as the draft.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') field?.ui.flush();
});

// Whether the field had the focus as it last left the frame, for edit-focus. As it leaves, the field blurs
// and the window right after it, in the same task, by when the document no longer says what had it. A
// blur followed by one of the events below kept the focus in the frame: a press in the doc blurs the field
// on its mousedown, and a drag or a context menu can take its mouseup. A timer to forget the blur could
// fire after the focus left.
let leftFromField = false;
let fieldBlurred = false;
window.addEventListener('blur', () => {
  leftFromField = fieldBlurred;
  fieldBlurred = false;
});
for (const type of ['focusin', 'mouseup', 'dragstart', 'contextmenu']) document.addEventListener(type, () => (fieldBlurred = false), true);

// The gaps between the blocks of a doc that takes edits: the viewer opens a field at the one pressed, for new
// text.
const adds = setupAddHere(
  document,
  (offset) => post({ kind: 'add', seq, offset }),
  (got) => reportHover(got ? 'focus' : undefined),
);

function layoutAdds(): void {
  const fresh = field && field.hidden.length === 0 ? [field.ui.box, ...(field.preview ? [field.preview.box] : [])] : [];
  adds.layout(editsOn && !editsHeld && !fullscreen ? drawnBlocks() : undefined, article, frontmatterEnd(source), fresh);
}

// The top-level blocks, with the field in place of those it stands in for.
function drawnBlocks(): TopBlock[] {
  const blocks = view === 'source' ? sourceTop : topBlocks;
  if (!field) return blocks;
  const { ui, hidden } = field;
  const out: TopBlock[] = [];
  for (const b of blocks) {
    const last = out.at(-1);
    if (!hidden.includes(b.node)) out.push(b);
    else if (last?.node === ui.box) out[out.length - 1] = { ...last, end: b.end };
    else out.push({ ...b, node: ui.box });
  }
  return out;
}

// The mouse over the doc, unless a button is held, as while selecting; and the block last under it, which
// stays the one hovered over what is in no block and no gap, as between a list's items.
let mouse: { x: number; y: number } | undefined;
let hovered: { seq: number; offset: number } | undefined;
let lastHover = hoverKey(null, null, null);
let lastMoved: Pointer | undefined;

function hoverKey(block: FrameBlock | null, gap: FrameGap | null, focused: FrameGap | null): string {
  return JSON.stringify([block || gap || focused ? seq : undefined, block, gap, focused]);
}

// The offset past a source line's indentation, which may come before the block the line is in.
function pastIndent(start: number, end: number): number {
  return selectionStart(source, { start, end });
}

// The source view's line e is in.
function rowAt(e: Element | null | undefined): SourceRow | undefined {
  const node = e?.closest(`.${LINE_CLASS}`);
  return node ? rows.find((r) => r.node === node) : undefined;
}

// A source offset in the block Edit opens that e is in: a top-level block, or the innermost list item.
function blockOffset(e: Element | null): number | undefined {
  if (!e || !article.contains(e) || e.closest(`.${REMOVED_CLASS}`) || inField(e) || inPreview(e)) return undefined;
  if (view === 'source') {
    const row = rowAt(e);
    const block = row && blockOpenedAt(source, pastIndent(row.start, row.end));
    return block && 'kind' in block ? block.range.start : undefined;
  }
  const top = topBlocks.find((b) => b.node.contains(e));
  if (top && !top.node.matches('ul, ol')) return top.start;
  // A footnote is a list item too, in no top-level block.
  const item = e.closest('li');
  if (!item) return undefined;
  const range = document.createRange();
  range.selectNodeContents(item);
  return map?.toSource(range)?.start;
}

// The box of the block Edit opens at a source offset: all that its field would stand in for.
function blockRect(offset: number): Rect | undefined {
  const block = blockOpenedAt(source, offset);
  const drawn = 'kind' in block ? (fieldBlocks(block.range.start, block.range.end)?.hidden ?? []) : [];
  if (drawn.length === 0) return undefined;
  const rs = drawn.map((e) => e.getBoundingClientRect());
  const [left, top] = [Math.min(...rs.map((r) => r.left)), Math.min(...rs.map((r) => r.top))];
  const height = Math.max(...rs.map((r) => r.bottom)) - top;
  const thin = Math.max(0, REACH - height);
  return toRect(new DOMRect(left, top - thin / 2, Math.max(...rs.map((r) => r.right)) - left, height + thin));
}

// The offset of the block at y that is too thin for the mouse to be over it, as a thematic break's line.
function thinBlockAt(y: number): number | undefined {
  return drawnBlocks().find((b) => {
    const r = b.node.getBoundingClientRect();
    return r.height < REACH && Math.abs(y - (r.top + r.bottom) / 2) <= REACH / 2;
  })?.start;
}

// Reports the block or the gap under the mouse, and the gap with the focus, when one changes or moves, for the
// viewer to draw its pencil or "+" beside it. moved: the owner moved that one, rather than the doc under it.
function reportHover(moved?: Pointer): void {
  if (seq < 0) return;
  const under = mouse && document.elementFromPoint(mouse.x, mouse.y);
  const off = !mouse || !editsOn || editsHeld || fullscreen || inField(under) || inPreview(under);
  const gap = (mouse && !off && adds.at(mouse.y)) || null;
  if (!mouse || off || gap) hovered = undefined;
  else {
    // Beside the text, as on the way to the pencil, the block level with the mouse: what's at the doc's
    // right edge, which every list item reaches.
    const offset =
      blockOffset(under ?? null) ??
      blockOffset(document.elementFromPoint(article.getBoundingClientRect().right - 1, mouse.y)) ??
      thinBlockAt(mouse.y);
    if (offset !== undefined) hovered = { seq, offset };
    else if (hovered?.seq !== seq) hovered = undefined;
  }
  const rect = hovered && blockRect(hovered.offset);
  const block = hovered && rect ? { offset: hovered.offset, rect } : null;
  const focused = adds.focused() ?? null;
  const key = hoverKey(block, gap, focused);
  // The mouse may move again over what it was over when the focus moved.
  if (key === lastHover && (!moved || moved === lastMoved)) return;
  lastHover = key;
  lastMoved = moved ?? lastMoved;
  post({ kind: 'hover', seq, block, gap, focused, ...(moved && { moved }) });
}

// A mouse, not touch: a phone edits and adds from the tap's options, which the viewer draws.
function mouseAt(at: { x: number; y: number } | undefined): void {
  mouse = at;
  reportHover(at && 'mouse');
}

// Whether the mouse is over the frame, and where it points at a highlight: nowhere from a press or a scroll until it
// moves again, as a point kept through a scroll isn't where the mouse is, and what comes under a still mouse isn't
// what the owner points at.
let mouseInside = false;
let pointing: { x: number; y: number } | undefined;
let lastPointed = pointedKey(null, null);

function pointedKey(id: string | null, line: Rect | null): string {
  return JSON.stringify([id === null ? undefined : seq, mouseInside, id, line]);
}

function reportPointed(): void {
  if (seq < 0) return;
  const hit = pointing && !fullscreen ? openedAt(pointing.x, pointing.y, document.elementFromPoint(pointing.x, pointing.y)) : undefined;
  const id = hit?.id ?? null;
  const line = hit ? toRect(hit.line) : null;
  const key = pointedKey(id, line);
  if (key === lastPointed) return;
  lastPointed = key;
  post({ kind: 'pointed', seq, over: mouseInside, id, line });
}

function stopPointing(): void {
  pointing = undefined;
  reportPointed();
}

function mouseGone(): void {
  mouseInside = false;
  mouseAt(undefined);
  stopPointing();
}

document.addEventListener(
  'pointermove',
  (e) => {
    mouseInside = e.pointerType === 'mouse';
    pointing = mouseInside && e.buttons === 0 ? { x: e.clientX, y: e.clientY } : undefined;
    mouseAt(pointing);
    reportPointed();
  },
  { passive: true },
);
document.addEventListener('pointerdown', stopPointing, true);
document.addEventListener('scroll', stopPointing, { capture: true, passive: true });
document.documentElement.addEventListener('pointerleave', mouseGone);

// The source offset of the selection, or of the caret a click leaves, for the edit shortcut.
function caretOffset(): number | undefined {
  const sel = document.getSelection();
  if (!map || !sel || sel.rangeCount === 0 || !article.contains(sel.anchorNode)) return undefined;
  const range = sel.getRangeAt(0);
  if (!range.collapsed) {
    const s = selectedSource(sel);
    return s && selectionStart(source, s);
  }
  const { startContainer: node, startOffset: at } = range;
  // After a block's last character, whose end is no longer in the block.
  const offset = map.offsetAt(node, node instanceof Text && at > 0 && at === node.length ? at - 1 : at);
  const row = view === 'source' ? rowAt(node instanceof Element ? node : node.parentElement) : undefined;
  return offset !== undefined && row && offset >= row.start ? pastIndent(offset, row.end) : offset;
}

// Where each range and point is from the view once the place is kept, and its box. A range with no text
// shown is where the element holding it is, or else where its start is. One rendered in several places is
// at the first of them in the view, or else at the first.
function sides(id: number, ranges: SourceRange[], points: number[]): void {
  keepPlace();
  const v = currentView();
  const placeOf = (r: Range): { side: ViewSide; box: Rect | null } => {
    const rs = clientRects(r).filter((c) => c.height > 0);
    if (rs.length === 0) return { side: 'in', box: null };
    const top = Math.min(...rs.map((c) => c.top));
    const bottom = Math.max(...rs.map((c) => c.bottom));
    const left = Math.min(...rs.map((c) => c.left));
    const box = toRect(new DOMRect(left, top, Math.max(...rs.map((c) => c.right)) - left, bottom - top));
    return { side: !v ? 'in' : bottom <= v.top ? 'above' : top >= v.bottom ? 'below' : 'in', box };
  };
  const where = (ranges: Range[] = []): ReturnType<typeof placeOf> => {
    const places = ranges.map(placeOf).filter((p) => p.box);
    return places.find((p) => p.side === 'in') ?? places[0] ?? { side: 'in', box: null };
  };
  const drawn = (r: SourceRange): Range[] | undefined => {
    if (r.end <= r.start) return pointAt(r.start)?.ranges;
    const text = map?.toRange(r.start, r.end, document);
    if (text) return text.ranges;
    const holder = holding(r);
    if (!holder) return pointAt(r.start)?.ranges;
    const whole = document.createRange();
    whole.selectNode(holder);
    return [whole];
  };
  const rs = ranges.map((r) => where(drawn(r)));
  const ps = points.map((p) => where(pointAt(p)?.ranges));
  post({ kind: 'sides', seq, id, ranges: rs.map((w) => w.side), points: ps.map((w) => w.side), boxes: [...rs, ...ps].map((w) => w.box) });
}

// Where a range of the source is drawn, as a selection's box is.
function rangeBounds(id: number, start: number, end: number): void {
  const r = map?.toRange(start, end, document);
  post({ kind: 'bounds', seq, id, rect: r ? bounds(r.ranges) : null });
}

function anchorBounds(id: number, fragment: string, line?: number): void {
  // Another link was followed.
  if (followed) {
    followed = undefined;
    drawStrokes();
  }
  let target: Element | undefined;
  if (line === undefined) target = anchorTarget(fragment);
  else if (view === 'source' && rows[line - 1]) {
    markedLine = line;
    markRow();
    target = rows[line - 1].node;
  }
  post({ kind: 'anchor', seq, id, rect: target && target.getClientRects().length > 0 ? toRect(target.getBoundingClientRect()) : null });
}

function markRow(): void {
  for (const r of rows) r.node.removeAttribute('aria-current');
  rows[markedLine - 1]?.node.setAttribute('aria-current', 'true');
}

// What a link's fragment names in the doc shown: the element with that id, a heading's under the prefix
// GitHub gives it or one the doc gave as it wrote it, or the anchor of that name; in the source view, the
// line a heading of that id starts on. Never one in a passage shown as removed, or in a field's preview.
function anchorTarget(fragment: string): Element | undefined {
  if (!fragment) return undefined;
  const ids = [ID_PREFIX + fragment, fragment];
  if (view === 'source') {
    const heading = headingAnchors(source).find((h) => ids.includes(h.id));
    return heading && rows.find((r) => r.end >= heading.start)?.node;
  }
  const named = Array.from(article.querySelectorAll('[id], a[name]')).filter((e) => !e.closest(`.${REMOVED_CLASS}`) && !inPreview(e));
  for (const id of ids) {
    const e = named.find((e) => e.id === id) ?? named.find((e) => e.tagName === 'A' && e.getAttribute('name') === id);
    if (e) return e;
  }
  return undefined;
}

// Reported when it changes and when it moves, for the viewer to draw its Comment button at it.
let lastSelection = '';
function reportSelection(): void {
  if (seq < 0) return;
  const sel = document.getSelection();
  let selection: FrameSelection | null = null;
  // Not the word the browser selected at a tap (tapped), which is dropped once its selectionchange comes:
  // that is a frame later, and a report due before it would carry the word. Text in the editor's field
  // maps to no source, so it is never reported.
  if (map && sel && sel.rangeCount > 0 && !sel.isCollapsed && !tapped) {
    const range = sel.getRangeAt(0);
    const s = selectedSource(sel);
    if (s) selection = { ...s, rect: bounds([range]), focus: focusEdge(sel, range), handles: handleBoxes(range) };
  }
  const key = JSON.stringify([seq, selection]);
  if (key === lastSelection) return;
  lastSelection = key;
  post({ kind: 'selection', seq, selection });
}

// Selects the source range as a person would, for the viewer to show its Comment button there. A range
// outside the doc, or covering nothing shown, is ignored.
function select(start: number, end: number): void {
  openPropertiesFor({ start, end });
  const r = end <= source.length ? map?.toRange(start, end, document) : undefined;
  const sel = document.getSelection();
  if (!r || !sel) return;
  tapped = false;
  tapSelection = undefined;
  sel.removeAllRanges();
  // A new selection, though it never shows collapsed: selectionchange comes once both changes are made.
  selectionSeed(true);
  // Not on to where it's rendered again.
  sel.addRange(r.ranges[0]);
  selectionMoved();
  reportSelection();
}

// Once Comment is pressed on the selection, its draft's highlight takes its place.
function collapse(): void {
  tapSelection = undefined;
  document.getSelection()?.removeAllRanges();
  selectionMoved();
  reportSelection();
}

let diagrams = 0;

// The doc's diagrams in this render, with their source: not those of passages shown as removed, nor the
// doc's raw HTML posing as one.
let diagramSources = new Map<HTMLElement, SourceRange>();
// This render's diagrams that failed to draw, with where their action shows and what it is, and the
// sources of the doc's that drew.
let failures = new Map<HTMLElement, ShownFailure>();
let drawnSources: SourceRange[] = [];
// The diagrams drawn in passages shown as removed, which have no controls to size them.
let removedDiagrams: SVGSVGElement[] = [];
// What the viewer offers on each failed block, by id.
let problems = new Map<string, BlockProblem>();
let failureIds = 0;

// Draws the diagrams not drawn yet, such as those in passages shown as removed since, then reports
// which failed and which drew.
async function drawDiagrams(at: number): Promise<void> {
  const pending = Array.from(article.querySelectorAll<HTMLElement>(`.${MERMAID_CLASS}:not([data-drawn])`));
  for (const b of pending) b.setAttribute('data-drawn', '');
  const m = pending.length > 0 ? await loadMermaid() : undefined;
  for (const block of pending) {
    if (at !== seq) return;
    try {
      const code = block.querySelector<HTMLElement>(':scope > pre')!;
      const { svg } = await m!.render(`mermaid-${diagrams++}`, code.textContent ?? '');
      if (at !== seq) return;
      const diagram = block.querySelector(`.${DIAGRAM_CLASS}`)!;
      diagram.innerHTML = svg;
      // At its own size rather than shrunk to fit, where it would be unreadable on a phone: a wide
      // diagram scrolls within its box instead, and zooms.
      const drawn = diagram.querySelector('svg');
      if (!drawn) continue;
      if (!block.closest(`.${REMOVED_CLASS}`)) {
        blocks?.drawn(block, drawn);
        const source = diagramSources.get(block);
        if (source) drawnSources.push(source);
        continue;
      }
      // A removed diagram gets no controls: it only shows what was there.
      drawn.style.maxWidth = 'none';
      removedDiagrams = [...removedDiagrams.filter((d) => d.isConnected), drawn];
      sizeDiagram(drawn);
      block.querySelector<HTMLElement>(':scope > .diagram-view')!.hidden = false;
      code.hidden = true;
    } catch (err) {
      if (at !== seq) return;
      console.warn('drawing a Mermaid diagram failed', err);
      showFailure(block, err);
    }
  }
  if (at !== seq) return;
  const failed = [...failures].filter(([b]) => b.isConnected).map(([, f]) => f.failure);
  post({ kind: 'blocks', seq, failed, drawn: drawnSources });
}

// The text size chosen on the device. The doc's text follows the root; the diagrams drawn, sized in px for
// the root they were drawn under, are sized again. The doc's height changes with it, so the resize
// observer reports where everything is afterwards. The owner chose it, so it moves the doc, and the place
// is read again in the doc it lays out.
function setTextSize(size: TextSize): void {
  applyTextSize(document, size);
  field?.ui.fit();
  blocks?.rescale();
  for (const d of removedDiagrams) sizeDiagram(d);
  for (const d of field?.preview?.box.querySelectorAll<SVGSVGElement>(`.${DIAGRAM_CLASS} > svg`) ?? []) sizeDiagram(d);
  readPlace();
}

// The default's, breakpoints included, until the viewer says otherwise.
applyTextSize(document, 'default');

// A diagram that failed keeps its code shown, with the error under it. Under that, the viewer's offer: Send
// to agent, that it was sent, or why shit refused it.
function showFailure(block: HTMLElement, err: unknown): void {
  block.classList.add('mermaid-error');
  const { box, action, error } = failureBox(document, err);
  block.append(box);
  // One in a passage shown as removed isn't in the doc shown, so it has no source there.
  const source = block.closest(`.${REMOVED_CLASS}`) ? undefined : diagramSources.get(block);
  const failure: RenderFailure = { id: `block-${failureIds++}`, block: 'mermaid', error, ...(source && { source }) };
  failures.set(block, { failure, action });
  showProblem(failures.get(block)!);
}

function setProblems(ps: BlockProblem[]): void {
  problems = new Map(ps.map((p) => [p.id, p]));
  for (const f of failures.values()) showProblem(f);
}

interface ShownFailure {
  failure: RenderFailure;
  action: HTMLElement;
  shown?: BlockProblem;
}

// Shows what the viewer offers on a failed block. A button pressed stays disabled until the viewer
// answers with what it offers now.
function showProblem(f: ShownFailure): void {
  const problem = problems.get(f.failure.id);
  const state = problem?.state;
  const pressed = f.action.querySelector('button')?.disabled;
  if (state === f.shown?.state && problem?.message === f.shown?.message && !pressed) return;
  f.shown = problem;
  if (state === 'offer') {
    const send = document.createElement('button');
    send.type = 'button';
    send.textContent = 'Send to agent';
    send.addEventListener('click', () => {
      if (send.disabled) return;
      send.disabled = true;
      post({ kind: 'send-problem', seq, id: f.failure.id });
    });
    f.action.replaceChildren(send);
  } else if (state === 'sent') {
    const sent = document.createElement('p');
    sent.className = 'sent';
    sent.textContent = 'Sent to the agent';
    f.action.replaceChildren(sent);
  } else if (state === 'refused') {
    const refused = document.createElement('p');
    refused.className = 'refused';
    refused.textContent = `Not sent to the agent: ${problem?.message ?? 'shit refused it.'}`;
    f.action.replaceChildren(refused);
  } else f.action.replaceChildren();
}

window.addEventListener('message', (e) => {
  if (e.source !== window.parent) return;
  const m = parseToFrame(e.data);
  if (!m) return;
  if (m.kind === 'render') render(m.seq, m.source, m.view, m.highlights, m.changes, m.edits, m.flash, m.edit);
  else if (m.kind === 'text-size') setTextSize(m.size);
  else if (m.kind === 'view') setView(m.top, m.bottom, m.moved);
  else if (m.kind === 'mouse-left') mouseGone();
  else if (m.kind === 'images') setImages(m.reset, m.images, showImage);
  else if (m.seq !== seq) return;
  else if (m.kind === 'sides') sides(m.id, m.ranges, m.points);
  else if (m.kind === 'bounds') rangeBounds(m.id, m.start, m.end);
  else if (m.kind === 'anchor') anchorBounds(m.id, m.fragment, m.line);
  else if (m.kind === 'highlight') {
    highlights = m.highlights;
    paint();
  } else if (m.kind === 'reveal') reveal(m.id, m.again);
  else if (m.kind === 'flash') arrive(m);
  else if (m.kind === 'pulse') {
    if (highlights.some((h) => h.id === m.id && h.kind === 'passage')) follow(m.id);
    else pulseStrokes(m.id);
  }
  else if (m.kind === 'outline') {
    outlined = m.id;
    markOutlined();
  }
  else if (m.kind === 'select') select(m.start, m.end);
  else if (m.kind === 'collapse') collapse();
  else if (m.kind === 'problems') setProblems(m.problems);
  else if (m.kind === 'tap-selects') tapSelects = m.selects;
  else if (m.kind === 'edits') {
    editsOn = m.on;
    editBar = !!m.bar;
    previewOn = !!m.preview;
    editsHeld = !!m.held;
    if (!m.on) closeField();
    else if (field) {
      field.ui.setBar(editBar);
      field.ui.setPreview(previewOn);
      keepPlace();
      layoutPreview();
      keepPlace();
      reportPositions();
    }
    layoutAdds();
    reportHover();
  } else if (m.kind === 'edit-open') openField(m);
  else if (m.kind === 'edit-press-save') {
    if (field?.id === m.id) field.ui.save();
  } else if (m.kind === 'edit-reveal') revealField(m.id);
  else if (m.kind === 'edit-flush') {
    const reported = field?.id !== m.id || field.ui.flush();
    post({ kind: 'edit-flushed', id: m.id, long: !reported });
  }
  else if (m.kind === 'edit-focus') {
    if (field?.id === m.id && leftFromField) field.ui.focus();
  }
  else if (m.kind === 'edit-strip') {
    if (waiting?.open.id === m.id) waiting.open = { ...waiting.open, state: m.state, reason: m.reason, conflict: m.conflict };
    if (field?.id === m.id) {
      field.ui.setState(m.state, m.reason);
      // The passage now shows above the field, which grows by it.
      field.ui.setConflict(m.conflict);
      keepPlace();
      reportPositions();
    }
  } else if (m.kind === 'edit-close') {
    if (waiting?.open.id === m.id) waiting = undefined;
    if (field?.id === m.id) closeField();
  } else {
    // Show changes, which the owner chose, moves the doc: the place is read again once it's laid out.
    place = undefined;
    changes = m.changes;
    paintChanges();
    paint();
    readPlace();
    reportImages();
    void drawDiagrams(seq);
  }
});

// A pointer that moved farther than this between press and release dragged (selected, panned) rather
// than clicked.
const DRAG = 4;
// A touch held this long is a long press, which selects rather than taps: Android's long-press timeout.
const LONG_PRESS = 400;
// down holds until it's released: until then a selection is being made. released is what was selected
// then; held, whether it was a long press or cancelled.
let pressed: { x: number; y: number; at: number; selected: unknown[]; down: boolean; released: unknown[]; held: boolean; touch: boolean } | undefined;
// A tap on a highlight opens its thread and offers no Comment, nor does a tap on the doc where the viewer
// wants nothing selected (one that closes a thread on a phone), so until the next press, a selection the
// browser makes of the word tapped is dropped.
let tapped = false;
document.addEventListener(
  'pointerdown',
  (e) => {
    const now = selected();
    pressed = { x: e.clientX, y: e.clientY, at: e.timeStamp, selected: now, down: true, released: now, held: false, touch: e.pointerType === 'touch' };
    tapped = false;
    tapSelection = undefined;
    selectionMoved();
  },
  true,
);
for (const type of ['pointerup', 'pointercancel']) {
  document.addEventListener(
    type,
    (e) => {
      if (pressed) Object.assign(pressed, { down: false, released: selected(), held: type === 'pointercancel' || e.timeStamp - pressed.at >= LONG_PRESS });
      selectionMoved();
    },
    true,
  );
}

const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

// What's selected, to tell a selection the click made from one it was made in, such as the passage
// just commented on.
function selected(): unknown[] {
  const s = document.getSelection();
  return !s || s.isCollapsed ? [] : [s.anchorNode, s.anchorOffset, s.focusNode, s.focusOffset];
}

// Links open through the viewer, which scrolls to a fragment of this doc (anchorTarget) and follows only
// links to the review's markdown docs.
document.addEventListener(
  'click',
  (e) => {
    const target = e.target instanceof Element ? e.target : null;
    // Show image is its own, in a link or not.
    if (target?.closest(`.${IMAGE_CLASS} button`)) return;
    const a = target?.closest('a[href]');
    if (!a) {
      highlightClicked(e, target);
      return;
    }
    e.preventDefault();
    post({ kind: 'link', href: a.getAttribute('href')! });
  },
  true,
);

// Where a click is a control's or the edit field's, which opens no thread.
function overControls(target: Element | null): boolean {
  return !!target?.closest('button, .block-toolbar') || inField(target) || inPreview(target);
}

// The painted highlight whose thread a click at x, y on target opens, which the mouse there points at too: the
// shortest, of those as short a new comment's draft or else the earliest; and the box of its line there.
function openedAt(x: number, y: number, target: Element | null): { id: string; line: DOMRect } | undefined {
  if (!target || overControls(target)) return undefined;
  const under = (r: DOMRect) => r.left <= x && x <= r.right && r.top <= y && y <= r.bottom;
  let hit: { p: (typeof painted)[number]; line: DOMRect } | undefined;
  for (const p of painted) {
    if (!p.opens || (hit && (p.length > hit.p.length || (p.length === hit.p.length && p.kind !== 'draft')))) continue;
    // A block shown full screen covers the rest of the doc, whose rects stay under it.
    const line = p.at.ranges.filter((r) => r.intersectsNode(target)).flatMap(clientRects).find(under);
    if (line) hit = { p, line };
  }
  return hit && { id: hit.p.id, line: hit.line };
}

// A single click or tap on painted highlights opens a thread (openedAt); one on none is a click on the doc, which lets go of the open thread, and on a touch screen
// selects what the viewer asks for (tapSelects). Not one that ends a
// selection, nor double and triple clicks, which select words and lines; keyboard clicks (detail 0) have
// no point. On a touch screen, the platform tells a tap from a pan, and a
// tap ends no selection: one made by the time the click comes is the browser's (Chrome on Android's Touch
// to Search selects the word tapped). Only a long press selects there, while the finger is down.
function highlightClicked(e: MouseEvent, target: Element | null): void {
  if (e.detail !== 1 || overControls(target)) return;
  if (pressed?.touch) {
    if (!same(pressed.released, pressed.selected)) return;
  } else {
    const now = selected();
    if (now.length > 0 && !same(now, pressed?.selected ?? [])) return;
    if (pressed && Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) > DRAG) return;
  }
  const hit = openedAt(e.clientX, e.clientY, target);
  if (!hit) {
    // A block shown full screen covers the doc: a click there isn't on it. One that lets go of a selection
    // lets go of only that, and a long press isn't a tap.
    if (!fullscreen && keptOverDiagram(target)) {
      collapse();
    } else if (!fullscreen && pressed?.selected.length === 0 && !(pressed.touch && pressed.held)) {
      post({ kind: 'doc-click' });
      if (pressed.touch && tapSelects === 'sentence') {
        if (view === 'source') selectInSource(e.clientX, e.clientY, target);
        else {
          const block = target && wholeBlockAt(target);
          if (block) selectTapped(block);
          else selectSentenceAt(e.clientX, e.clientY, target);
        }
      } else tapped = pressed.touch && tapSelects === 'nothing';
    }
    return;
  }
  post({ kind: 'highlight-click', id: hit.id });
  tapped = pressed?.touch === true;
}

// A diagram that pans takes no selection, so the browser keeps what's selected elsewhere when it's tapped.
function keptOverDiagram(target: Element | null): boolean {
  const view = target?.closest('.diagram-view.pannable');
  if (!view || !pressed?.touch || pressed.held || pressed.selected.length === 0 || !same(selected(), pressed.selected)) return false;
  return !document.getSelection()!.getRangeAt(0).intersectsNode(view);
}

// What the viewer wants a tap on the doc to leave selected (messages.ts, 'tap-selects').
let tapSelects: TapSelects = 'word';
// Blocks of prose, and those whose text isn't: a block's own text is what's inside it and not inside
// another of these, so a list item holds its text and not its nested list's or code's.
const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, td, th, dt, dd, blockquote, pre';
const SENTENCE_BLOCKS = new Set(['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TD', 'TH', 'DT', 'DD']);

// Selects the sentence of the paragraph, list item, heading or table cell at the point, which is the
// target's, as a long press selects a word. Nothing where the point is on no prose.
function selectSentenceAt(x: number, y: number, target: Element | null): void {
  const sel = document.getSelection();
  const caret = caretAt(x, y);
  const node = caret?.node;
  if (!sel || !target || !caret || !(node instanceof Text) || !map?.isText(node)) return;
  const block = node.parentElement?.closest(BLOCKS);
  if (!block || !SENTENCE_BLOCKS.has(block.tagName) || !block.contains(target)) return;
  const texts: Text[] = [];
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.parentElement?.closest(BLOCKS) === block && map.isText(n)) texts.push(n as Text);
  }
  const text = texts.map((t) => t.data).join('');
  let before = 0;
  for (const t of texts) {
    if (t === node) break;
    before += t.length;
  }
  if (!texts.includes(node)) return;
  const sentence = sentenceAt(text, before + caret.offset);
  if (!sentence) return;
  // The node and offset of a position in text; the end of one text at an end, the start of the next at a start.
  const locate = (at: number, end: boolean): [Text, number] => {
    let from = 0;
    for (const t of texts) {
      if (end ? at <= from + t.length : at < from + t.length) return [t, at - from];
      from += t.length;
    }
    const last = texts[texts.length - 1];
    return [last, last.length];
  };
  selectTapped({ from: locate(sentence.start, false), to: locate(sentence.end, true) });
}

interface Ends {
  from: [Node, number];
  to: [Node, number];
}

// What a tap on a line of the source view selects (tappedAt), at the point's character, or from the line's
// start where the point is on none, as on its number.
function selectInSource(x: number, y: number, target: Element | null): void {
  const row = rowAt(target);
  if (!row || !map) return;
  const caret = caretAt(x, y);
  const at = caret && row.node.contains(caret.node) ? map.offsetAt(caret.node, caret.offset) : undefined;
  const tapped = tappedAt(source, row, at ?? row.start);
  const r = tapped && map.toRange(tapped.start, tapped.end, document)?.range;
  if (r) selectTapped({ from: [r.startContainer, r.startOffset], to: [r.endContainer, r.endOffset] });
}

// What a tap on a code block or a diagram selects, the innermost one: the code's text, or the drawn
// diagram, which maps as a whole. Nothing elsewhere, nor in a passage shown as removed or the doc's raw HTML.
function wholeBlockAt(target: Element): Ends | undefined {
  const view = target.closest('.diagram-view');
  if (view && diagramSources.has(view.parentElement!)) {
    const diagram = view.querySelector(`:scope > .${DIAGRAM_CLASS}`)!;
    return { from: [diagram, 0], to: [diagram, diagram.childNodes.length] };
  }
  const pre = target.closest('pre');
  if (!pre || !map) return undefined;
  const texts: Text[] = [];
  const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (map.isText(n)) texts.push(n as Text);
  const last = texts.at(-1);
  return last && { from: [texts[0], 0], to: [last, last.length] };
}

// What a tap selected, which stays the selection for a moment, since Chrome on Android's Touch to Search
// selects the word tapped after the click too.
let tapSelection: (Ends & { until: number }) | undefined;
const TAP_HOLD = 300;

function selectTapped(ends: Ends): void {
  tapSelection = { ...ends, until: performance.now() + TAP_HOLD };
  selectEnds(ends);
}

function selectEnds({ from, to }: Ends): void {
  const sel = document.getSelection();
  if (!sel) return;
  // A new selection, though it never shows collapsed: selectionchange comes once both changes are made.
  sel.removeAllRanges();
  selectionSeed(true);
  sel.setBaseAndExtent(...from, ...to);
  selectionMoved();
  reportSelection();
}

// Puts the tap's selection back where the browser's own replaced it, shortly after the tap.
function keepTapped(sel: Selection | null): void {
  const s = tapSelection;
  if (!s) return;
  if (performance.now() >= s.until) tapSelection = undefined;
  else if (sel && (sel.anchorNode !== s.from[0] || sel.anchorOffset !== s.from[1] || sel.focusNode !== s.to[0] || sel.focusOffset !== s.to[1])) selectEnds(s);
}

// Not on animationcancel, which a glow restarted fires after it started again.
article.addEventListener('animationend', (e) => {
  if (FLASH_ANIMATIONS.has(e.animationName) && e.target instanceof Element) e.target.classList.remove(FLASH_CLASS);
});

let selectionTimer: ReturnType<typeof setTimeout> | undefined;
document.addEventListener('selectionchange', () => {
  const sel = document.getSelection();
  if (tapped && sel && !sel.isCollapsed) sel.removeAllRanges();
  keepTapped(sel);
  clearTimeout(selectionTimer);
  selectionTimer = setTimeout(reportSelection, 50);
  selectionMoved();
});

// The selection's strokes follow a drag as it moves, once a frame, rather than after the report's wait.
let selectionFrame = 0;
function selectionMoved(): void {
  // Before waiting for the frame, so a selection that collapses and is made again within one is new.
  const sel = document.getSelection();
  selectionSeed(!sel || sel.rangeCount === 0 || sel.isCollapsed);
  if (selectionFrame) return;
  selectionFrame = requestAnimationFrame(() => {
    selectionFrame = 0;
    drawSelection();
  });
}

// Before the paint, so the viewer's scroll follows the re-layout as closely as it can.
new ResizeObserver(() => {
  keepPlace();
  reportHeight();
  reportPositions();
  reportSelection();
}).observe(document.body);

// The field's text wraps anew in another width, or once its font loads.
window.addEventListener('resize', () => field?.ui.fit());
document.fonts.addEventListener('loadingdone', () => field?.ui.fit());

// The frame doesn't scroll, but a diagram's or table's box does.
document.addEventListener('scroll', positionsMoved, { capture: true, passive: true });

// A font that loads late lays the text out again, without always changing the doc's height.
document.fonts.addEventListener('loadingdone', positionsMoved);

// A selection of the doc, which the viewer offers to comment on.
function docSelected(): boolean {
  const sel = document.getSelection();
  return !!map && !!sel && sel.rangeCount > 0 && !sel.isCollapsed && !!selectedSource(sel);
}

// Captured on the window, so Escape clears a selection before a block's full screen, on the document,
// takes it, and does nothing else. Keys in the field are the owner's typing, and its own (field.ts).
window.addEventListener(
  'keydown',
  (e) => {
    if (inField(e.target)) return;
    if (e.key === 'Escape' && docSelected()) {
      e.preventDefault();
      collapse();
    } else if (isCommentShortcut(e) && docSelected()) {
      e.preventDefault();
      // The selection's report waits a moment after it changes; the viewer comments on this one.
      reportSelection();
      post({ kind: 'comment' });
    }
  },
  true,
);

// On the window, so it comes after a block's full screen, on the document, took it.
window.addEventListener('keydown', (e) => {
  if (inField(e.target)) return;
  if (e.key === 'Escape' && !e.defaultPrevented) post({ kind: 'escape' });
  const step = stepShortcut(e);
  // A block shown alone has the keyboard to itself.
  if (step && !e.defaultPrevented && !fullscreen) post({ kind: 'step', ...step });
  if (isPassageShortcut(e) && !e.defaultPrevented && !fullscreen) post({ kind: 'go-to-passage' });
  if (isReplyShortcut(e) && !e.defaultPrevented && !fullscreen) post({ kind: 'reply' });
  if (isEditShortcut(e) && !e.defaultPrevented && !fullscreen && editsOn && !editsHeld) {
    const offset = caretOffset();
    // A blank line of the source is in no block.
    if (offset === undefined || (view === 'source' && !('kind' in blockOpenedAt(source, offset)))) return;
    e.preventDefault();
    post({ kind: 'edit', seq, offset });
  }
});

post({ kind: 'ready', build: BUILD });
