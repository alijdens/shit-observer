// Where a block the owner asked to open is once the doc changed, as by the save of the edit that was open
// before it.
import { blockAt, insertionAt, topRanges, type InsertionPoint, type PickedBlock, type SourceRange } from '../editor/blockAt';
import type { SourceEdit } from '../frame/messages';
import { alignDocs, diffPassages, mapEndForward, mapForward, type TextRun } from './diff';

export type Side = 'before' | 'after';

// A block to open, or with side, the point before or after it where new text goes.
export interface OpenPlace {
  // The source it was asked in.
  content: string;
  side?: Side;
  // The block's, in content; none for the point at the doc's end.
  range?: SourceRange;
  // The edit open before it was of this block too, or of part of it.
  edited: boolean;
}

// Where a passage of older is in newer, given alignDocs(older, newer). The diff is by lines, so a passage
// starting in lines newer replaced takes in what replaced them: a block rewritten whole is its new text,
// and one deleted is the point where it was. The line break that ends replaced lines, which no block holds,
// stays out. A point, where new text goes or a deleted block was, stays one, before what replaced the text
// after it.
export function mappedRange(edits: SourceEdit[], range: SourceRange, newer: string): SourceRange {
  if (range.start === range.end) {
    const at = mapEndForward(edits, range.start);
    return { start: at, end: at };
  }
  const from = mapForward(edits, range.start);
  const start = from.changed ? from.changed.start : from.at;
  let end = Math.max(start, mapEndForward(edits, range.end));
  if (edits.some((e) => e.from < range.end && range.end < e.to)) while (end > start && newer[end - 1] === '\n') end--;
  return { start, end };
}

// What opening at offset of content opens, as blockAt and insertionAt pick it, while the edit open is of the
// passage at.
export function openPlace(content: string, offset: number, side: Side | undefined, at: SourceRange): OpenPlace {
  const edited = (r: SourceRange) => r.start < at.end && at.start < r.end;
  const block = side === 'before' ? undefined : blockAt(content, offset);
  if (block && 'kind' in block) return { content, side, range: block.range, edited: edited(block.range) };
  // Between blocks: before the next one.
  const next = topRanges(content).find((r) => offset < r.end);
  return { content, side: 'before', range: next, edited: !!next && edited(next) };
}

// The text both runs keep, but for its blank space, as where each character is in the runs' text.
function keptChars(runs: TextRun[]): number[] {
  const out: number[] = [];
  let at = 0;
  for (const { text, changed } of runs) {
    if (!changed) for (let i = 0; i < text.length; i++) if (/\S/.test(text[i])) out.push(at + i);
    at += text.length;
  }
  return out;
}

// range as mappedRange maps it, and the blocks newer has beside it that older hadn't: what the edit of the
// block made of it, when it made several.
function editedRange(edits: SourceEdit[], older: string, range: SourceRange, newer: string): SourceRange {
  let { start, end } = mappedRange(edits, range, newer);
  const blank = (from: number, to: number) => older.slice(from, to).trim() === '';
  for (const e of edits) {
    if (!blank(e.from, e.to)) continue;
    if (e.from >= range.end && blank(range.end, e.from)) end = Math.max(end, newer.slice(0, e.end).trimEnd().length);
    if (e.to <= range.start && blank(e.to, range.start)) start = Math.min(start, e.start + newer.slice(e.start).search(/\S|$/));
  }
  return { start, end };
}

// The source without its list items' markers, in as many characters: a save that adds an item renumbers those
// after it, whose text would otherwise match by the numbers.
const unmarked = (source: string) => source.replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])(?=\s)/gm, (m) => ' '.repeat(m.length));

// Where the first text of range that newer kept is in it. By words where the lines changed.
function firstKept(edits: SourceEdit[], older: string, range: SourceRange, newer: string): number | undefined {
  const marker = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)?/.exec(older.slice(range.start, range.end))![0].length;
  let from = Math.min(range.start + marker, range.end - 1);
  while (from < range.end) {
    const { at, changed } = mapForward(edits, from);
    if (!changed) {
      if (/\S/.test(older[from])) return at;
      from++;
      continue;
    }
    const d = diffPassages(unmarked(older.slice(changed.from, changed.to)), unmarked(newer.slice(changed.start, changed.end)));
    const was = keptChars(d.older);
    const i = was.findIndex((c) => changed.from + c >= from);
    if (i >= 0 && changed.from + was[i] < range.end) return changed.start + keptChars(d.newer)[i];
    from = changed.to;
  }
  return undefined;
}

// What p opens in newer; nothing when its block is gone from it.
export function placeIn(p: OpenPlace, newer: string): PickedBlock | InsertionPoint | undefined {
  const { content, side, range, edited } = p;
  if (!range) return insertionAt(newer, newer.length, 'before');
  const edits = alignDocs(content, newer);
  const { start, end } = edited ? editedRange(edits, content, range, newer) : mappedRange(edits, range, newer);
  const gone = start === end;
  // Around the block edited, new text goes around all the edit made of it.
  const at = (edited ? undefined : firstKept(edits, content, range, newer)) ?? (side === 'after' && !gone ? end - 1 : start);
  if (side) return insertionAt(newer, at, gone ? 'before' : side);
  if (gone) return undefined;
  const block = blockAt(newer, at);
  return 'kind' in block ? block : undefined;
}
