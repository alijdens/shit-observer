// What a version arriving live changed, by the words the doc reads as, within its blocks:
// a replacement only glows, and text shows as removed only where
// nothing took its place. It compares how the blocks look rather than their source, so markup that changed
// a word's look changes the word, and a paragraph wrapped anew changes nothing.
import type { Code, Nodes, PhrasingContent, RootContent, Yaml } from 'mdast';

import { fenceLines } from '../docMarkdown';
import { topLevel, type SourceRange } from '../editor/blockAt';
import type { FrameStruck, Mark, PropertyChange, Run } from '../frame/messages';
import { valueOffsets } from '../frame/sourceMap';
import { matches, tokenize } from './diff';
import { changedProperties } from './docChanges';

// Text removed with nothing in its place: where it was in the newer source, and whether that is inside a
// block that stays, rather than whole blocks. An inline one's text is as it read; a block's is its source.
export interface Removal {
  at: number;
  text: string;
  inline: boolean;
  // Where to point at it: an empty range at at for whole blocks; for an inline one, an empty range at text
  // of the block that lost it, or that whole block when none is left. at may be its end, which counts as
  // the next block's.
  near: SourceRange;
  // An inline one's, as it shows struck; none when nothing of it reads, as an image with no alt text.
  struck?: FrameStruck;
  // A key, value or list item of the frontmatter's properties, which goes from their card.
  property?: PropertyChange;
}

export interface LiveChanges {
  // Source ranges of the newer version: words added or in place of others.
  glows: SourceRange[];
  removals: Removal[];
}

// A word of a block, or a line of a code block, where it is in the source, and what it looks like.
interface Word extends SourceRange {
  // As it reads: an image's alt text.
  text: string;
  key: string;
  marks: Mark[];
  // Space sets it apart from the word before it.
  gap?: boolean;
  // Drawn as something other than text, such as an image.
  bare?: boolean;
}

// A block that holds text rather than other blocks: a paragraph, a heading, a code block. Or a table row,
// matched as one, so that a cell it shares with another row isn't taken for that row's.
interface Block extends SourceRange {
  // The block and what it is in.
  kind: string;
  // None for a block compared whole, such as a diagram, and for a row.
  words: Word[];
  // Equal for blocks that look alike.
  key: string;
  // A row's.
  cells?: Block[];
}

function at(n: Nodes): SourceRange {
  return { start: n.position!.start.offset!, end: n.position!.end.offset! };
}

function marksOf(look: string[]): Mark[] {
  return look.flatMap((l): Mark[] => {
    if (l === 'emphasis' || l === 'strong' || l === 'delete' || l === 'code') return [l];
    if (l.startsWith('link ')) return ['link'];
    return /^<sup[\s>]/i.test(l) ? ['sup'] : [];
  });
}

// The words of a block's inline content, each keyed by its text and how it's marked up.
function inlineWords(source: string, children: PhrasingContent[], definitions: Map<string, string>): Word[] {
  const words: Word[] = [];
  let gap = false;
  const push = (w: Word) => {
    words.push({ ...w, gap });
    gap = false;
  };
  const whole = (n: Nodes, look: string[], what: string, reads: string, marks: Mark[] = marksOf(look)) =>
    push({ ...at(n), text: reads, key: JSON.stringify([...look, n.type, what]), marks, bare: true });
  const text = (value: string, from: number, to: number, look: string[]) => {
    const where = valueOffsets(source, from, to, value);
    let i = 0;
    for (const t of tokenize(value)) {
      if (t.kind === 'space') gap = true;
      else push({ start: where[i].start, end: where[i + t.text.length - 1].end, text: t.text, key: JSON.stringify([...look, t.text]), marks: marksOf(look) });
      i += t.text.length;
    }
  };
  const walk = (nodes: PhrasingContent[], outer: string[]) => {
    // Inline HTML elements open over the siblings after them.
    const tags: string[] = [];
    for (const n of nodes) {
      const look = [...outer, ...tags];
      const { start, end } = at(n);
      switch (n.type) {
        case 'text':
          text(n.value, start, end, look);
          break;
        case 'inlineCode':
          text(n.value, start + /^`*/.exec(source.slice(start, end))![0].length, end, [...look, 'code']);
          break;
        case 'emphasis':
        case 'strong':
        case 'delete':
          walk(n.children, [...look, n.type]);
          break;
        case 'link':
          walk(n.children, [...look, `link ${n.url} ${n.title ?? ''}`]);
          break;
        case 'linkReference':
          walk(n.children, [...look, `link ${definitions.get(n.identifier)}`]);
          break;
        case 'image':
          whole(n, look, `${n.url} ${n.alt} ${n.title ?? ''}`, n.alt ?? '');
          break;
        case 'imageReference':
          whole(n, look, `${definitions.get(n.identifier)} ${n.alt}`, n.alt ?? '');
          break;
        case 'footnoteReference':
          whole(n, look, n.identifier, n.identifier, [...marksOf(look), 'sup']);
          break;
        case 'break':
          gap = true;
          break;
        case 'html':
          if (n.value.startsWith('<!--')) break;
          if (n.value.startsWith('</')) tags.pop();
          else if (/^<(br|hr|img|input|wbr)\b|\/>$/i.test(n.value)) whole(n, look, n.value, '');
          else tags.push(n.value);
          break;
      }
    }
  };
  walk(children, []);
  return words;
}

// The lines of a code block or the frontmatter, each where it ends its line of the source, whose start the
// parser removed.
function codeLines(source: string, code: Code | Yaml): Word[] {
  // An empty block has no lines, rather than an empty one.
  if (!code.value) return [];
  const { start, end } = at(code);
  const region = source.slice(start, end).split('\n');
  const before = fenceLines(code, region[0]);
  let from = start;
  const starts = region.map((l) => (from += l.length + 1) - l.length - 1);
  return code.value.split('\n').flatMap((line, i) => {
    const k = i + before;
    const s = region[k]?.replace(/\r$/, '');
    if (s === undefined) return [];
    const lead = s.endsWith(line) ? s.length - line.length : 0;
    return [{ start: starts[k] + lead, end: starts[k] + s.length, text: line, key: line, marks: [] }];
  });
}

function blocksOf(source: string): Block[] {
  const nodes = topLevel(source);
  const definitions = new Map<string, string>();
  const define = (n: Nodes) => {
    if (n.type === 'definition') definitions.set(n.identifier, `${n.url} ${n.title ?? ''}`);
    else if ('children' in n) n.children.forEach(define);
  };
  nodes.forEach(define);
  const out: Block[] = [];
  const block = (n: Nodes, kind: string, words: Word[], look: unknown = words.map((w) => w.key)): Block => ({
    ...at(n),
    kind,
    words,
    key: JSON.stringify([kind, look]),
  });
  const add = (...args: Parameters<typeof block>) => out.push(block(...args));
  const walk = (n: RootContent, path: string) => {
    switch (n.type) {
      case 'list':
        for (const item of n.children) walk(item, `${path}${n.ordered ? 'ol' : 'ul'}/`);
        break;
      case 'listItem':
        for (const c of n.children) walk(c, `${path}li ${n.checked ?? ''}/`);
        break;
      case 'blockquote':
      case 'footnoteDefinition':
        for (const c of n.children) walk(c, `${path}${n.type}/`);
        break;
      case 'table':
        // With the column's alignment and their number, as a column added or removed lays the table out anew.
        n.children.forEach((row, r) => {
          const cells = row.children.map((cell, c) =>
            block(cell, `${path}${r === 0 ? 'th' : 'td'} ${n.align?.length} ${n.align?.[c] ?? ''}`, inlineWords(source, cell.children, definitions)),
          );
          out.push({ ...at(row), kind: JSON.stringify(cells.map((c) => c.kind)), words: [], key: JSON.stringify(cells.map((c) => c.key)), cells });
        });
        break;
      case 'paragraph':
        add(n, `${path}p`, inlineWords(source, n.children, definitions));
        break;
      case 'heading':
        add(n, `${path}h${n.depth}`, inlineWords(source, n.children, definitions));
        break;
      case 'code':
        if (n.lang === 'mermaid') add(n, `${path}diagram`, [], n.value);
        else add(n, `${path}code ${n.lang ?? ''}`, codeLines(source, n));
        break;
      case 'yaml':
        add(n, 'code frontmatter', codeLines(source, n));
        break;
      // It shows nothing of its own.
      case 'definition':
        break;
      default:
        add(n, `${path}${n.type}`, [], source.slice(at(n).start, at(n).end));
    }
  };
  for (const n of nodes) walk(n, '');
  return out;
}

function lineStart(source: string, offset: number): number {
  return source.lastIndexOf('\n', offset - 1) + 1;
}

// The lines the blocks are on, without the first one's indentation, which alone would read as code.
function sourceOf(source: string, blocks: Block[]): string {
  const br = source.indexOf('\n', blocks.at(-1)!.end - 1);
  const lines = source.slice(lineStart(source, blocks[0].start), br < 0 ? source.length : br + 1);
  const indent = /^[ \t]*/.exec(lines)![0];
  return lines
    .split('\n')
    .map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l))
    .join('\n');
}

// The runs of the words gone, set apart as they were from each other and from the newer word before them,
// or else from the one after them.
function runsOf(gone: Word[], lines: boolean, led: boolean, after: Word | undefined): Run[] {
  const apart = (w: Word) => (lines ? '\n' : w.gap ? ' ' : '');
  const runs: Run[] = [];
  const add = (text: string, marks: Mark[]) => {
    const last = runs.at(-1);
    if (last && last.marks.join() === marks.join()) last.text += text;
    else if (text) runs.push({ text, marks });
  };
  gone.forEach((w, i) => {
    if (i > 0) add(apart(w), w.marks.filter((m) => gone[i - 1].marks.includes(m)));
    else if (led) add(apart(w), []);
    add(w.text, w.marks);
  });
  if (!led && after) add(apart(after), []);
  return runs;
}

// Where text removed from a block left with none was, in the newer source.
function emptied(source: string, block: Block): { at: number; before: string; after: string } {
  // Before a fenced code block's closing fence, on the lines the code had.
  if (block.kind.includes('code ')) {
    const br = source.indexOf('\n', block.start);
    return br < 0 || br >= block.end ? { at: block.end, before: '\n', after: '' } : { at: br + 1, before: '', after: '\n' };
  }
  // A table cell, after the pipe it starts at; a heading, after its marks.
  return { at: source[block.start] === '|' ? block.start + 1 : block.end, before: ' ', after: '' };
}

// The words of a block against those of the one of its kind it took the place of, in source.
function compare(source: string, older: Block, newer: Block, out: LiveChanges): void {
  if (older.key === newer.key) return;
  if (newer.cells) {
    newer.cells.forEach((cell, i) => compare(source, older.cells![i], cell, out));
    return;
  }
  const whole = !older.words.length && !newer.words.length;
  const kept = whole ? undefined : matches(older.words.map((w) => w.key), newer.words.map((w) => w.key));
  // A block compared whole, or one rewritten past the edit bound.
  if (!kept) {
    out.glows.push({ start: newer.start, end: newer.end });
    return;
  }
  kept.push([older.words.length, newer.words.length]);
  const lines = newer.kind.includes('code ');
  let i = 0;
  let j = 0;
  for (const [ki, kj] of kept) {
    // Empty lines of a code block are no text in the place of what was there.
    const [start, end] = kj > j ? [newer.words[j].start, newer.words[kj - 1].end] : [0, 0];
    if (end > start) out.glows.push({ start, end });
    else if (ki > i) {
      const gone = older.words.slice(i, ki);
      const text = gone.map((w, k) => (k ? (lines ? '\n' : w.gap ? ' ' : '') : '') + w.text).join('');
      const held = (w: Word) => w.end > w.start && !w.bare;
      const by = newer.words.slice(0, j).findLast(held) ?? newer.words.slice(j).find(held);
      const near = by ? { start: by.start, end: by.start } : { start: newer.start, end: newer.end };
      if (text.trim() || gone.some((w) => w.bare)) {
        let at: number;
        let runs = runsOf(gone, lines, j > 0, newer.words.length ? older.words[ki] : undefined);
        if (j > 0) at = newer.words[j - 1].end;
        else if (newer.words.length) at = newer.words[0].start;
        else {
          const there = emptied(source, newer);
          at = there.at;
          runs = [{ text: there.before, marks: [] as Mark[] }, ...runs, { text: there.after, marks: [] }].filter((r) => r.text);
        }
        const struck = text.trim() ? { at, block: { start: newer.start, end: newer.end }, runs } : undefined;
        out.removals.push({ at, text, inline: true, near, struck });
      }
    }
    i = ki + 1;
    j = kj + 1;
  }
}

// Blocks that look alike are unchanged. Between them, blocks that match one to one by kind are compared by
// words; where their number or kinds changed, as a paragraph split in two, the new ones are a replacement.
export function liveChanges(older: string, newer: string): LiveChanges {
  // Frontmatter both read as properties is compared by them, and as lines otherwise.
  const properties = changedProperties(older, newer);
  const from = properties ? 1 : 0;
  const a = blocksOf(older).slice(from);
  const b = blocksOf(newer).slice(from);
  const kept = matches(
    a.map((x) => x.key),
    b.map((x) => x.key),
  ) ?? [];
  kept.push([a.length, b.length]);
  const out: LiveChanges = { glows: [], removals: [] };
  for (const { point, ...property } of properties ?? []) {
    if (property.marks.length) out.glows.push(...property.marks);
    else {
      const text = property.removed.map((r) => (r.key === undefined ? r.text : `${r.key}: ${r.text}`)).join('\n');
      const { at } = property.removed[0];
      out.removals.push({ at: point, text, inline: false, near: { start: at, end: at }, property });
    }
  }
  let i = 0;
  let j = 0;
  for (const [ki, kj] of kept) {
    const from = a.slice(i, ki);
    const to = b.slice(j, kj);
    if (to.length === 0) {
      if (from.length) {
        const at = j < b.length ? lineStart(newer, b[j].start) : newer.length;
        out.removals.push({ at, text: sourceOf(older, from), inline: false, near: { start: at, end: at } });
      }
    } else if (from.length === to.length && from.every((x, k) => x.kind === to[k].kind)) {
      from.forEach((x, k) => compare(newer, x, to[k], out));
    } else out.glows.push(...to.flatMap((x) => x.cells ?? [x]).map(({ start, end }) => ({ start, end })));
    i = ki + 1;
    j = kj + 1;
  }
  return out;
}
