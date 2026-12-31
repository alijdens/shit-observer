// A comment's markdown as the tree its thread card shows, parsed as the doc is.
// The tree holds only the node kinds the card draws, and text: whatever else a comment says (raw HTML, an
// image, a footnote) is text in it. Each text keeps the offset in the raw text where it starts, so a selection in
// the card maps back to the raw text, and the raw range of a quote to the text the card shows for it.
import type { RootContent as HastContent } from 'hast';
import { common, createLowlight } from 'lowlight';
import type { Code, Nodes, PhrasingContent, Root, RootContent } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

import type { ShownThread } from './threadsModel';
import { shitLink, type PassageRef, type Ref } from './threadRefs';

const lowlight = createLowlight(common);

// Shown text that is the raw text from offset on, character for character; without an offset, it is shown
// but isn't in the raw text as such (an entity's character).
export type Leaf = { type: 'text'; text: string; offset?: number };

export type Inline =
  | Leaf
  | { type: 'emphasis' | 'strong' | 'delete' | 'inlineCode'; children: Inline[] }
  // shit: what a shit: link is (threadRefs.ts), none for a link of another scheme.
  | { type: 'link'; url: string; shit?: Ref | PassageRef | 'malformed'; children: Inline[] }
  // The highlighter's markup of a code block.
  | { type: 'token'; className: string; children: Inline[] };

export type Item = { checked?: boolean; children: Block[] };

export type Block =
  | { type: 'paragraph'; children: Inline[] }
  | { type: 'heading'; depth: number; children: Inline[] }
  | { type: 'code'; highlighted: boolean; children: Inline[] }
  | { type: 'quote'; children: Block[] }
  | { type: 'list'; ordered: boolean; start?: number; items: Item[] }
  | { type: 'table'; align: ('left' | 'right' | 'center' | null)[]; rows: Inline[][][] }
  | { type: 'rule' };

export function commentTree(raw: string): Block[] {
  const root = fromMarkdown(raw, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  return new Builder(raw, definitions(root)).blocks(root.children);
}

// The URL of each link definition by its identifier, the first one for an identifier defined twice, as the
// parser takes them.
function definitions(root: Root): Map<string, string> {
  const urls = new Map<string, string>();
  const walk = (n: Nodes) => {
    if (n.type === 'definition' && !urls.has(n.identifier)) urls.set(n.identifier, n.url);
    if ('children' in n) n.children.forEach(walk);
  };
  walk(root);
  return urls;
}

class Builder {
  constructor(
    private raw: string,
    private definitions: Map<string, string>,
  ) {}

  blocks(nodes: RootContent[]): Block[] {
    return nodes.map((n) => this.block(n));
  }

  block(n: RootContent): Block {
    switch (n.type) {
      case 'paragraph':
        return { type: 'paragraph', children: this.inlines(n.children) };
      case 'heading':
        return { type: 'heading', depth: n.depth, children: this.inlines(n.children) };
      case 'blockquote':
        return { type: 'quote', children: this.blocks(n.children) };
      case 'list':
        return {
          type: 'list',
          ordered: !!n.ordered,
          start: n.start ?? undefined,
          items: n.children.map((i) => ({ checked: i.checked ?? undefined, children: this.blocks(i.children) })),
        };
      case 'code':
        return this.code(n);
      case 'thematicBreak':
        return { type: 'rule' };
      case 'table':
        return {
          type: 'table',
          align: n.align ?? [],
          rows: n.children.map((row) => row.children.map((cell) => this.inlines(cell.children))),
        };
      case 'html':
        return { type: 'paragraph', children: this.leaves(n.value, n, false) };
      default:
        return { type: 'paragraph', children: this.source(n) };
    }
  }

  inlines(nodes: PhrasingContent[]): Inline[] {
    return nodes.flatMap((n): Inline[] => {
      switch (n.type) {
        case 'text':
          return this.leaves(n.value, n, true);
        case 'html':
          return this.leaves(n.value, n, false);
        case 'emphasis':
        case 'strong':
        case 'delete':
          return [{ type: n.type, children: this.inlines(n.children) }];
        case 'inlineCode':
          return [{ type: 'inlineCode', children: this.leaves(n.value, n, false) }];
        case 'link':
          return [this.link(n.url, n.children)];
        case 'linkReference': {
          const url = this.definitions.get(n.identifier);
          return url === undefined ? this.source(n) : [this.link(url, n.children)];
        }
        // Its line ending, shown as a line break as a soft one is.
        case 'break':
          return this.leaves('\n', n, false);
        // Its alt text, linking to the file, never an image: nothing in a comment makes a request by being
        // shown.
        case 'image':
          return [this.imageLink(n.url, n)];
        case 'imageReference': {
          const url = this.definitions.get(n.identifier);
          return url === undefined ? this.source(n) : [this.imageLink(url, n)];
        }
        default:
          return this.source(n);
      }
    });
  }

  link(url: string, children: PhrasingContent[]): Inline {
    const shit = shitLink(url);
    return { type: 'link', url, ...(shit && { shit }), children: this.inlines(children) };
  }

  // An image without alt text shows its URL. A shit: one is no reference,
  // so it's shown, not followed.
  imageLink(url: string, n: Nodes & { alt?: string | null }): Inline {
    const children: Inline[] = n.alt ? this.leaves(n.alt, n, true) : [{ type: 'text', text: url }];
    return { type: 'link', url, children };
  }

  code(n: Code): Block {
    const map = codeMap(this.raw, n);
    if (!n.lang || !lowlight.registered(n.lang)) return { type: 'code', highlighted: false, children: runs(n.value, map, 0) };
    let at = 0;
    const walk = (h: HastContent): Inline[] => {
      if (h.type === 'text') {
        const leaves = runs(h.value, map, at);
        at += h.value.length;
        return leaves;
      }
      if (h.type !== 'element') return [];
      const className = (h.properties.className as string[] | undefined)?.join(' ') ?? '';
      return [{ type: 'token', className, children: h.children.flatMap(walk) }];
    };
    return { type: 'code', highlighted: true, children: lowlight.highlight(n.lang, n.value).children.flatMap(walk) };
  }

  // decodes: whether the parser decoded the node's escapes and character references, as it does in text
  // but not in code or raw HTML; nor in text it kept as written, such as an autolink's.
  leaves(value: string, n: Nodes, decodes: boolean): Leaf[] {
    const { start, end } = span(n);
    return runs(value, align(value, units(this.raw, start, end, decodes && this.raw.slice(start, end) !== value)), 0);
  }

  // A node the card doesn't draw, as the raw text it was written as.
  source(n: Nodes): Leaf[] {
    const { start, end } = span(n);
    return [{ type: 'text', text: this.raw.slice(start, end), offset: start }];
  }
}

function span(n: Nodes): { start: number; end: number } {
  return { start: n.position?.start.offset ?? 0, end: n.position?.end.offset ?? 0 };
}

// What raw[start, end) can show, in order: each character at its offset, but for an escape, its character,
// and a character reference, the text it decodes to, at -1, when the parser decoded them.
type Unit = { text: string; at: number };

function units(raw: string, start: number, end: number, decodes: boolean): Unit[] {
  const out: Unit[] = [];
  for (let k = start; k < end; ) {
    const escape = decodes && raw[k] === '\\' && k + 1 < end && /[!-/:-@[-`{-~]/.test(raw[k + 1]);
    const ref = decodes && raw[k] === '&' ? characterReference(raw.slice(k, end)) : undefined;
    if (escape) out.push({ text: raw[k + 1], at: k + 1 });
    else if (ref) out.push({ text: ref.text, at: -1 });
    else out.push({ text: raw[k], at: k });
    k += escape ? 2 : ref ? ref.length : 1;
  }
  return out;
}

// The character reference s starts with, and what the parser decodes it to; none for one it keeps as written.
function characterReference(s: string): { text: string; length: number } | undefined {
  const m = /^&(?:#\d{1,7}|#[xX][\da-fA-F]{1,6}|[a-zA-Z][a-zA-Z\d]{0,31});/.exec(s);
  if (!m) return undefined;
  const p = fromMarkdown(`a${m[0]}a`).children[0];
  const shown = p?.type === 'paragraph' && p.children[0]?.type === 'text' ? p.children[0].value.slice(1, -1) : m[0];
  return shown === m[0] ? undefined : { text: shown, length: m[0].length };
}

// The raw offset of each character of value, which the parser took from the units leaving out markup (a
// quote's `>` marks, the marks of inline code): each is the next unit that matches, or -1.
function align(value: string, us: Unit[]): number[] {
  const map: number[] = [];
  let u = 0;
  for (let i = 0; i < value.length; ) {
    let v = u;
    while (v < us.length && !value.startsWith(us[v].text, i)) v++;
    if (v === us.length) {
      map.push(-1);
      i++;
      continue;
    }
    for (let c = 0; c < us[v].text.length; c++) map.push(us[v].at < 0 ? -1 : us[v].at + c);
    i += us[v].text.length;
    u = v + 1;
  }
  return map;
}

// A code block's lines are the ends of its lines in raw, whose starts (indentation, container marks) and
// fences the parser removed; matching them from the end keeps the code's own leading spaces where they are.
function codeMap(raw: string, n: Code): number[] {
  const { start, end } = span(n);
  const lines: { text: string; at: number }[] = [];
  let at = start;
  for (const text of raw.slice(start, end).split('\n')) {
    lines.push({ text: text.replace(/\r$/, ''), at });
    at += text.length + 1;
  }
  const fenced = /^(`{3,}|~{3,})/.test(lines[0].text);
  const map: number[] = [];
  n.value.split('\n').forEach((full, i) => {
    const line = full.replace(/\r$/, '');
    const src = lines[fenced ? i + 1 : i];
    if (i > 0) map.push(src ? src.at - 1 : -1);
    const from = src && src.text.endsWith(line) ? src.at + src.text.length - line.length : -1;
    for (let c = 0; c < line.length; c++) map.push(from < 0 ? -1 : from + c);
    if (line !== full) map.push(from < 0 ? -1 : from + line.length);
  });
  return map;
}

// value, whose characters start at from in map, as leaves of characters that follow each other in raw.
function runs(value: string, map: number[], from: number): Leaf[] {
  const out: Leaf[] = [];
  let last: Leaf | undefined;
  for (let i = 0; i < value.length; i++) {
    const offset = map[from + i] ?? -1;
    const follows = last && (offset < 0 ? last.offset === undefined : last.offset !== undefined && last.offset + last.text.length === offset);
    if (last && follows) last.text += value[i];
    else out.push((last = offset < 0 ? { type: 'text', text: value[i] } : { type: 'text', text: value[i], offset }));
  }
  return out;
}

// The leaves of each block of text the card shows (a paragraph, a heading, a code block, a table cell), in
// the order shown.
function textBlocks(tree: Block[]): Leaf[][] {
  const out: Leaf[][] = [];
  const leaves = (nodes: Inline[]): Leaf[] => nodes.flatMap((n) => (n.type === 'text' ? [n] : leaves(n.children)));
  const walk = (b: Block) => {
    switch (b.type) {
      case 'paragraph':
      case 'heading':
      case 'code':
        out.push(leaves(b.children));
        break;
      case 'quote':
        b.children.forEach(walk);
        break;
      case 'list':
        b.items.forEach((i) => i.children.forEach(walk));
        break;
      case 'table':
        b.rows.forEach((r) => r.forEach((cell) => out.push(leaves(cell))));
        break;
    }
  };
  tree.forEach(walk);
  return out;
}

// The text the card shows for the raw range [start, end): what each block shows of it, the blocks joined by
// line breaks, without blank lines at either end. Markup isn't shown, so list markers and cell separators
// aren't in it either.
export function shownText(text: string, start: number, end: number): string {
  const lines: string[] = [];
  for (const block of textBlocks(commentTree(text))) {
    let shown = '';
    for (const l of block) {
      if (l.offset === undefined) continue;
      const from = Math.max(start, l.offset);
      const to = Math.min(end, l.offset + l.text.length);
      if (from < to) shown += l.text.slice(from - l.offset, to - l.offset);
    }
    if (shown) lines.push(shown);
  }
  return lines
    .join('\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '');
}

// Whether the card shows nothing between the raw offsets start and end, only markup: no character, not even
// a line break, and no break between blocks.
export function showsNothing(text: string, start: number, end: number): boolean {
  // The raw offset of each character shown, -1 for one without, and -1 between blocks.
  const shown: number[] = [];
  textBlocks(commentTree(text)).forEach((block, i) => {
    if (i > 0) shown.push(-1);
    for (const l of block) for (let c = 0; c < l.text.length; c++) shown.push(l.offset === undefined ? -1 : l.offset + c);
  });
  const before = shown.findLastIndex((o) => o >= 0 && o < start);
  const after = shown.findIndex((o) => o >= end);
  return (after < 0 ? shown.length : after) === before + 1;
}

// The comment's shown text on one line, for the places that show it inside a line.
export function flatText(text: string): string {
  return textBlocks(commentTree(text))
    .map((block) => block.map((l) => l.text).join(''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// A thread's first comment as plain text, a device's report as it came: for a circle's panel and a passage's label.
export function firstText(t: ShownThread): string {
  const first = t.comments[0];
  if (!first) return t.quote;
  return first.author === 'device' ? first.text : flatText(first.text);
}

// The raw range of the sentence at offset (a caret position, so the sentence of the character after it),
// within the shown line it is in and without the whitespace at its ends. Undefined over whitespace alone,
// markup, or without Intl.Segmenter. Segmenting the shown lines rather than the raw text keeps a sentence
// inside its block, and the markup out of it.
export function sentenceAt(text: string, offset: number): { start: number; end: number } | undefined {
  if (typeof Intl.Segmenter !== 'function') return undefined;
  for (const block of textBlocks(commentTree(text))) {
    let shown = '';
    const at: number[] = [];
    for (const l of block) {
      shown += l.text;
      for (let i = 0; i < l.text.length; i++) at.push(l.offset === undefined ? -1 : l.offset + i);
    }
    // At a character, or at the end of the one before it.
    let caret = at.indexOf(offset);
    const before = offset > 0 ? at.indexOf(offset - 1) : -1;
    if (caret < 0 && before >= 0) caret = before + 1;
    if (caret < 0) continue;
    const lineStart = shown.lastIndexOf('\n', caret - 1) + 1;
    const lineEnd = shown.indexOf('\n', caret) < 0 ? shown.length : shown.indexOf('\n', caret);
    const line = shown.slice(lineStart, lineEnd);
    if (!line) return undefined;
    const segment = new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(line).containing(Math.min(caret - lineStart, line.length - 1));
    if (!segment) return undefined;
    const lead = segment.segment.length - segment.segment.trimStart().length;
    const sentence = segment.segment.trim();
    if (!sentence) return undefined;
    // From the first to the last of its characters that are in the raw text.
    let first = lineStart + segment.index + lead;
    let last = first + sentence.length - 1;
    while (first <= last && at[first] < 0) first++;
    while (last >= first && at[last] < 0) last--;
    return first <= last ? { start: at[first], end: at[last] + 1 } : undefined;
  }
  return undefined;
}
