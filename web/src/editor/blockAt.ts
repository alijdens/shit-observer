// The block of the doc's markdown source that Edit opens at a source offset, or the point between blocks
// where new text goes. It reads the markdown's syntax tree,
// parsed as the frame renders it, since the frame's source map knows no blocks; turning a pointer, focus or
// tap into an offset is the UI's. Imported by both the frame and the page, so it touches no DOM.
import type { List, ListItem, Nodes, RootContent } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

import { parseDoc } from '../docMarkdown';
import { sentenceAt } from '../frame/sentences';

// What the editor's strip and the phone's "Edit …" name the block. A rule, raw HTML, a footnote, a link
// definition or the frontmatter is a 'block': an app kept for an older shit refuses a kind it doesn't know.
export const BLOCK_KINDS = ['paragraph', 'heading', 'list item', 'quote', 'table', 'code block', 'diagram', 'block'] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number];

// Offsets are UTF-16 code units, as JavaScript strings count.
export interface SourceRange {
  start: number;
  end: number;
}

export interface PickedBlock {
  kind: BlockKind;
  range: SourceRange;
  // The range's source.
  text: string;
}

// What new text goes between, as before + text + after, which keeps it a block of its own: a blank line
// between it and the blocks on either side, or for a new list item, the line break its list has between
// items.
export interface Around {
  before: string;
  after: string;
  // A new list item's marker, at its indent, which the field starts with. A field holding only it adds
  // nothing.
  marker?: string;
  // The source from the point to the last number of the ordered list's items after it, and that source
  // with each of them one more, which saving the new item writes in the same edit. An item whose number
  // grows a digit is covered to its end, its later lines indented one more space. For one new item: an
  // app older than later saves with it.
  renumber?: { old: string; new: string };
  // Those items, which the new ones count on from, however many there are: their source from the point to
  // the last one's end, and where each starts and ends in it.
  later?: { text: string; items: SourceRange[] };
  // What sets new text after a list item that ends in a block other than an item apart from what follows,
  // which the line break between items would run it into.
  apart?: string;
}

export interface InsertionPoint extends Around {
  insertAt: number;
}

let parsed: { source: string; blocks: RootContent[] } | undefined;

// The top-level blocks, kept for the last source: hovering asks again for every block the pointer crosses.
export function topLevel(source: string): RootContent[] {
  if (parsed?.source !== source) {
    parsed = { source, blocks: parseDoc(source).children.filter((n) => n.position) };
  }
  return parsed.blocks;
}

// Where the doc's frontmatter ends, 0 without one: new text goes no earlier, which would make it markdown.
export function frontmatterEnd(source: string): number {
  const first = topLevel(source)[0];
  return first?.type === 'yaml' ? end(first) : 0;
}

function start(n: Nodes): number {
  return n.position!.start.offset!;
}

function end(n: Nodes): number {
  return n.position!.end.offset!;
}

// A nested item starts after its indentation, which is its source as much as its marker: the field opens
// on whole lines, so the item's lines keep their indentation relative to each other.
function itemStart(source: string, item: ListItem): number {
  const s = start(item);
  const lineStart = source.lastIndexOf('\n', s - 1) + 1;
  return /^[ \t]*$/.test(source.slice(lineStart, s)) ? lineStart : s;
}

// The innermost item holding offset, with its nested lists, and the list it is an item of. An offset
// between two items (a loose list's blank line) is the item before's.
function itemAt(source: string, list: List, offset: number): { item: ListItem; list: List } {
  let item = list.children[0];
  for (const i of list.children) if (itemStart(source, i) <= offset) item = i;
  for (const child of item.children) {
    if (child.type === 'list' && itemStart(source, child.children[0]) <= offset && offset < end(child)) {
      return itemAt(source, child, offset);
    }
  }
  return { item, list };
}

const ORDERED = /^(\d{1,9})([.)])/;

// One more than an ordered item's number, as wide as it was written.
function plusOne(digits: string): string {
  return String(Number(digits) + 1).padStart(digits.length, '0');
}

// The columns a line's leading spaces and tabs reach, with CommonMark's tab stops of 4.
function columns(ws: string): number {
  let n = 0;
  for (const c of ws) n = c === '\t' ? n + 4 - (n % 4) : n + 1;
  return n;
}

// The indentation a list item's marker is at, in spaces where its line starts with what isn't indentation.
function indentOf(source: string, item: ListItem): string {
  const s = start(item);
  const lead = source.slice(source.lastIndexOf('\n', s - 1) + 1, s);
  return /^[ \t]*$/.test(lead) ? lead : ' '.repeat(item.position!.start.column - 1);
}

// The point right after item where a new item of its list goes, the list's next marker in its field. In an
// ordered list numbered in order, the items after the new ones count on from them.
function afterItem(source: string, list: List, item: ListItem): InsertionPoint {
  const s = start(item);
  const indent = indentOf(source, item);
  // The line break the list has between its items.
  const point: InsertionPoint = { insertAt: end(item), before: list.spread ? '\n\n' : '\n', after: '' };
  const gap = /^\s*/.exec(source.slice(point.insertAt))![0];
  if (point.insertAt + gap.length < source.length) point.apart = '\n'.repeat(Math.max(0, 2 - newlines(gap)));
  const number = (i: ListItem) => ORDERED.exec(source.slice(start(i)));
  const own = number(item);
  if (!list.ordered || !own) return { ...point, marker: `${indent}${source[s]} ` };
  point.marker = `${indent}${plusOne(own[1])}${own[2]} `;
  const numbers = list.children.map(number);
  const inOrder = numbers.every((n, k) => n && (k === 0 || Number(n[1]) === Number(numbers[k - 1]![1]) + 1));
  const after = list.children.slice(list.children.indexOf(item) + 1);
  if (!inOrder || after.length === 0) return point;
  const later = {
    text: source.slice(point.insertAt, end(after[after.length - 1])),
    items: after.map((i) => ({ start: start(i) - point.insertAt, end: end(i) - point.insertAt })),
  };
  return { ...point, later, renumber: renumbered(later, 1) };
}

// The source of the later items an insertion covers, and that source with each of them by more, which saving
// the new items writes in the same edit: to the last one's number, or to the end of an item whose number
// grows a digit, its later lines indented one more space.
export function renumbered(later: NonNullable<Around['later']>, by: number): { old: string; new: string } | undefined {
  if (by <= 0 || later.items.length === 0) return undefined;
  let from = 0;
  let out = '';
  for (const i of later.items) {
    const digits = ORDERED.exec(later.text.slice(i.start))![1];
    const next = String(Number(digits) + by).padStart(digits.length, '0');
    out += later.text.slice(from, i.start) + next;
    from = i.start + digits.length;
    // A number a digit wider moves the item's content a column right: its later lines move with it, or
    // they would no longer be part of it. Their indentation is written in spaces, since a space before a tab
    // can leave the tab ending at the same column.
    const wider = next.length - digits.length;
    const lineEnd = later.text.indexOf('\n', from);
    if (wider > 0 && lineEnd >= 0 && lineEnd < i.end) {
      const shifted = later.text.slice(lineEnd, i.end).replace(/\n([ \t]*)(?=[^ \t\n])/g, (_, ws: string) => `\n${' '.repeat(columns(ws) + wider)}`);
      out += later.text.slice(from, lineEnd) + shifted;
      from = i.end;
    }
  }
  return { old: later.text.slice(0, from), new: out };
}

// What saving text typed at a point writes around it. After a list item, that depends on the text: as many
// new items of an ordered list as it starts with renumber the items after them, and text that starts or ends
// with a block other than an item is set apart from the list by blank lines, so that it isn't part of the
// item before it or of the one after it.
export function aroundText(a: Around, text: string): Pick<Around, 'before' | 'after' | 'renumber'> {
  const kept = { before: a.before, after: a.after, renumber: a.renumber };
  if (a.marker === undefined) return kept;
  const indent = /^[ \t]*/.exec(a.marker)![0];
  const own = text
    .split('\n')
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
    .join('\n');
  const blocks = fromMarkdown(own, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children;
  if (blocks.length === 0) return kept;
  const items = blocks[0].type === 'list' ? blocks[0] : undefined;
  const count = items?.ordered ? items.children.length : 0;
  return {
    before: items ? a.before : '\n\n',
    after: blocks[blocks.length - 1].type === 'list' ? a.after : a.after + (a.apart ?? ''),
    // A draft kept by an app before later counted one new item.
    renumber: a.later ? renumbered(a.later, count) : count > 0 ? a.renumber : undefined,
  };
}

// The list item that ends at offset and whose marker is at indent: the one a new item goes after.
export function itemEndingAt(source: string, offset: number, indent: string): SourceRange | undefined {
  let found: SourceRange | undefined;
  const walk = (n: Nodes) => {
    if (found || !n.position || start(n) > offset || end(n) < offset) return;
    if (n.type === 'listItem' && end(n) === offset && indentOf(source, n) === indent) found = { start: itemStart(source, n), end: end(n) };
    if ('children' in n) n.children.forEach(walk);
  };
  topLevel(source).forEach(walk);
  return found;
}

function kindOf(n: RootContent): BlockKind {
  switch (n.type) {
    case 'paragraph':
      return 'paragraph';
    case 'heading':
      return 'heading';
    case 'blockquote':
      return 'quote';
    case 'table':
      return 'table';
    case 'code':
      return n.lang === 'mermaid' ? 'diagram' : 'code block';
    default:
      return 'block';
  }
}

function newlines(s: string): number {
  return s.split('\n').length - 1;
}

// The point between the top-level blocks prev and next, at the end of prev.
function between(source: string, prev: RootContent | undefined, next: RootContent | undefined): InsertionPoint {
  const insertAt = prev ? end(prev) : 0;
  const gap = next ? newlines(source.slice(insertAt, start(next))) : 2;
  return { insertAt, before: prev ? '\n\n' : '', after: '\n'.repeat(Math.max(0, 2 - gap)) };
}

// The block holding the character at offset; an offset outside every block (a blank line, the end of the
// doc) is the point between the blocks around it, at the end of the one before.
export function blockAt(source: string, offset: number): PickedBlock | InsertionPoint {
  const blocks = topLevel(source);
  const i = blocks.findIndex((b) => offset < end(b));
  const holding = i < 0 ? undefined : blocks[i];
  if (holding && start(holding) <= offset) {
    const item = holding.type === 'list' ? itemAt(source, holding, offset).item : undefined;
    const range = item ? { start: itemStart(source, item), end: end(item) } : { start: start(holding), end: end(holding) };
    return { kind: holding.type === 'list' ? 'list item' : kindOf(holding), range, text: source.slice(range.start, range.end) };
  }
  return between(source, i < 0 ? blocks[blocks.length - 1] : blocks[i - 1], holding);
}

// The top-level blocks' ranges, which new text goes between in the source view.
export function topRanges(source: string): SourceRange[] {
  return topLevel(source).map((b) => ({ start: start(b), end: end(b) }));
}

// What a phone's tap on a line of the source view selects, as one on the rendered doc does: the code block,
// diagram or frontmatter holding the line, whole, or else the sentence at offset of the line's paragraph,
// heading or table cell, without the markdown that opens it. A line with none of them, as of raw HTML or a
// rule, is selected as it is, so its block can be edited; a blank one selects nothing.
export function tappedAt(source: string, line: SourceRange, offset: number): SourceRange | undefined {
  let code: SourceRange | undefined;
  const prose: SourceRange[] = [];
  const walk = (n: Nodes) => {
    if (!n.position || start(n) > line.end || end(n) <= line.start) return;
    if (n.type === 'code' || n.type === 'yaml') code = { start: start(n), end: end(n) };
    else if (n.type === 'paragraph' || n.type === 'heading' || n.type === 'tableCell') {
      if (n.children.length > 0) prose.push({ start: start(n.children[0]), end: end(n.children[n.children.length - 1]) });
    } else if ('children' in n) n.children.forEach(walk);
  };
  topLevel(source).forEach(walk);
  if (code) return code;
  const holding = prose.findLast((p) => p.start <= offset) ?? prose[0];
  if (!holding) {
    const from = selectionStart(source, line);
    const text = source.slice(from, line.end).trimEnd();
    return text ? { start: from, end: from + text.length } : undefined;
  }
  const sentence = sentenceAt(source.slice(holding.start, holding.end), Math.max(0, Math.min(offset, holding.end) - holding.start));
  return sentence && { start: holding.start + sentence.start, end: holding.start + sentence.end };
}

// Where a selection starts, past the blank it may start with: one made from the end of a block's text, which
// is no block's, is in the block its first word is in.
export function selectionStart(source: string, { start, end }: SourceRange): number {
  return start + Math.max(0, source.slice(start, end).search(/\S/));
}

// The point new text goes before or after the top-level block holding the character at offset: "+ Add
// here" gives a block's start, the gap before it, or the doc's end; a phone's Add after, a tapped sentence.
// After a list item, the new text is a new item of its list right after it (the innermost item, in a nested
// list); before, it goes before the whole list. An offset outside every block is the point between the
// blocks around it, as for blockAt. Before the frontmatter is after it.
export function insertionAt(source: string, offset: number, side: 'before' | 'after'): InsertionPoint {
  const blocks = topLevel(source);
  let i = blocks.findIndex((b) => offset < end(b));
  if (i < 0) i = blocks.length;
  else if (blocks[i].type === 'yaml') i++;
  else if (side === 'after' && start(blocks[i]) <= offset) {
    const b = blocks[i];
    if (b.type === 'list') {
      const { item, list } = itemAt(source, b, offset);
      return afterItem(source, list, item);
    }
    i++;
  }
  return between(source, blocks[i - 1], blocks[i]);
}

// The point a removed block's text goes back at as new text, offset being the start of the line it was at,
// and item whether it was a list item. Within a list, that line: an item goes back between its items, and
// another block between blank lines. Within another block, as when the blocks on either side became one,
// after it. The frame shows the removed block's field there (fieldBlocks in frame/main.ts).
export function insertionBack(source: string, offset: number, item: boolean): InsertionPoint {
  const holding = topLevel(source).find((b) => start(b) < offset && offset < end(b));
  if (holding?.type !== 'list') return insertionAt(source, offset, holding ? 'after' : 'before');
  const blank = source.slice(source.lastIndexOf('\n', offset - 2) + 1, offset).trim() === '';
  return { insertAt: offset, before: item || blank ? '' : '\n', after: item && !blank ? '\n' : '\n\n' };
}
