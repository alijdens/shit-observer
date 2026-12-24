// The rendered editor's content as markdown and back, through the mdast tree comments are read as, so what is
// sent and kept as a draft stays markdown. What the editor's schema
// lacks is its source, as text. The doc's flavour writes a block of the doc's file back as it was written.
import type { BlockContent, Emphasis, List, ListItem, Node as MdastNode, Nodes, PhrasingContent, Root, RootContent, Text } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import { defaultHandlers, toMarkdown, type AttentionInfo, type Handle, type Options, type State } from 'mdast-util-to-markdown';
import { gfm } from 'micromark-extension-gfm';
import { Fragment, Mark, type Node, type Schema } from 'prosemirror-model';

import { commentFlavour, docFlavour, flavourOf, schema, type Flavour } from './schema';

// A line ending inside a paragraph, which the card shows as one, and text written as it is.
interface LineEnd extends MdastNode {
  type: 'lineEnd';
}
interface Raw extends MdastNode {
  type: 'raw';
  value: string;
}
declare module 'mdast' {
  interface PhrasingContentMap {
    lineEnd: LineEnd;
    raw: Raw;
  }
  interface RootContentMap {
    lineEnd: LineEnd;
    raw: Raw;
  }
  interface EmphasisData {
    // Next to a letter, where italics written with `_` don't form.
    intraword?: boolean;
  }
}

// How the doc's flavour reads and writes one block of the doc: what is written back keeps the marks its
// source is written with.
export interface DocBlock {
  // A nested list item's indentation, which its lines start with in the file, and not in the editor.
  indent: string;
  bullet: '-' | '*' | '+';
  // What follows an ordered item's number.
  delimiter: '.' | ')';
  emphasis: '_' | '*';
  // The doc's link and footnote definitions, as markdown: text in brackets naming one is a link or a
  // footnote.
  definitions: string;
  // A diagram's source is a code box, rather than text: it is new text, which draws it once saved.
  diagrams?: boolean;
}

export const NEW_BLOCK: DocBlock = { indent: '', bullet: '-', delimiter: '.', emphasis: '_', definitions: '' };

interface ReadOptions {
  // Without it, lines indented by four spaces are text, as they are when typed.
  indentedCode?: boolean;
  flavour?: Flavour;
  // The doc's block it reads, for the doc's flavour.
  block?: DocBlock;
}

const parse = (text: string) => fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });

export function markdownToDoc(source: string, { indentedCode = true, flavour = commentFlavour, block }: ReadOptions = {}): Node {
  const s = flavour.schema;
  const text = block?.indent ? unindent(source, block.indent) : source;
  // The doc shows a paragraph's lines without their indentation, so the editor reads them so too.
  const root = flavour === docFlavour ? parse(text) : withIndents(text, parse);
  const blocks = new Reader(text, root, indentedCode, s, !!block?.diagrams).blocks(root.children, true);
  return s.node('doc', null, blocks.length ? blocks : [s.node('paragraph')]);
}

function unindent(source: string, indent: string): string {
  return source
    .split('\n')
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
    .join('\n');
}

// The first of each kind of mark a block of the doc is written with, its lines starting with indent.
export function marksOf(markdown: string, indent: string): Partial<Pick<DocBlock, 'bullet' | 'delimiter' | 'emphasis'>> {
  const own = unindent(markdown, indent);
  const found: Partial<Pick<DocBlock, 'bullet' | 'delimiter' | 'emphasis'>> = {};
  const walk = (n: Nodes) => {
    const at = n.position?.start.offset ?? 0;
    if (n.type === 'listItem') {
      const marker = /^(?:([-*+])|\d+([.)]))/.exec(own.slice(at));
      if (marker?.[1]) found.bullet ??= marker[1] as DocBlock['bullet'];
      if (marker?.[2]) found.delimiter ??= marker[2] as DocBlock['delimiter'];
    }
    if (n.type === 'emphasis' && (own[at] === '_' || own[at] === '*')) found.emphasis ??= own[at] as DocBlock['emphasis'];
    if ('children' in n) n.children.forEach(walk);
  };
  walk(parse(own));
  return found;
}

// What stands for the space or tab a line's indentation starts with while it is parsed. Punctuation, so that
// what follows it reads as it does after a space.
const INDENTS: Record<string, string> = { ' ': '\u2e00', '\t': '\u2e01' };

// The tree of source with the lines of its paragraphs indented as written, which the parser drops.
function withIndents(source: string, parse: (text: string) => Root): Root {
  const root = parse(source);
  if (Object.values(INDENTS).some((stand) => source.includes(stand))) return root;
  const at: number[] = [];
  const find = (n: Nodes, top: boolean) => {
    if (n.type === 'paragraph') {
      const { start, end } = span(n);
      // What a container indents its later lines by.
      const indent = top ? 0 : n.position!.start.column - 1;
      for (let i = source.indexOf('\n', start) + 1; i > 0 && i < end; i = source.indexOf('\n', i) + 1) {
        const from = i + containerPrefix(source, start, source.slice(i, end), indent);
        const spaces = /^[ \t]*/.exec(source.slice(from, end))![0].length;
        if (spaces && !inSyntax(n, from + spaces)) at.push(from);
      }
    } else if ('children' in n) n.children.forEach((c) => find(c, n.type === 'root'));
  };
  find(root, false);
  if (!at.length) return root;
  const chars = source.split('');
  for (const i of at) chars[i] = INDENTS[chars[i]];
  const marked = parse(chars.join(''));
  const restore = (n: Nodes) => {
    if (n.type === 'text') n.value = n.value.replaceAll(INDENTS[' '], ' ').replaceAll(INDENTS['\t'], '\t');
    if ('children' in n) n.children.forEach(restore);
  };
  restore(marked);
  return marked;
}

// How much of a later line of what starts at start its containers take: as many quote markers as its first line
// has, each with the space it may have, or width columns of markers and indentation, whichever is more.
function containerPrefix(source: string, start: number, line: string, width: number): number {
  const first = source.slice(source.lastIndexOf('\n', start - 1) + 1, start);
  let quoted = 0;
  for (let q = first.split('>').length - 1; q > 0; q--) quoted += /^(?: {0,3}>[ \t]?)?/.exec(line.slice(quoted))![0].length;
  return Math.max(quoted, /^[> \t]*/.exec(line.slice(0, width))![0].length);
}

// Whether the offset is within what isn't text: code, HTML, an image or a link's destination.
function inSyntax(n: Nodes, offset: number): boolean {
  const { start, end } = span(n);
  if (n.position && start < offset && offset < end) {
    if (n.type === 'inlineCode' || n.type === 'html' || n.type === 'image' || n.type === 'imageReference') return true;
    if (n.type === 'link' && offset >= (n.children.at(-1)?.position?.end.offset ?? end)) return true;
  }
  return 'children' in n && n.children.some((c) => inSyntax(c, offset));
}

class Reader {
  // The URL and title of each link definition by its identifier, the first one for one defined twice.
  private definitions = new Map<string, { url: string; title?: string | null }>();
  private doc: boolean;

  constructor(
    private source: string,
    root: Root,
    private indentedCode: boolean,
    private schema: Schema,
    private diagrams = false,
  ) {
    this.doc = flavourOf(schema) === docFlavour;
    const walk = (n: Nodes) => {
      if (n.type === 'definition' && !this.definitions.has(n.identifier)) this.definitions.set(n.identifier, n);
      if ('children' in n) n.children.forEach(walk);
    };
    walk(root);
  }

  blocks(nodes: RootContent[], top = false): Node[] {
    const out: Node[] = [];
    nodes.forEach((n, i) => {
      const block = this.block(n, top);
      const before = nodes[i - 1];
      // A line indented less than the indented ones right above it goes on in their paragraph.
      if (n.type === 'paragraph' && before && this.indentedText(before) && n.position!.start.line === before.position!.end.line + 1) {
        const above = out.pop()!;
        out.push(above.copy(above.content.append(Fragment.from(this.lineEnd([])).append(block.content))));
      } else out.push(block);
    });
    return out;
  }

  // A line ending inside a paragraph: the comment card shows it as one, and the doc as a space. In the doc, it
  // takes the marks around it, so that what spans it is written back as one.
  private lineEnd(on: readonly Mark[]): Node {
    return this.doc ? this.schema.node('soft_break', null, undefined, on) : this.schema.node('hard_break');
  }

  // text's lines, with a line ending between each two.
  private lines(text: string, on: readonly Mark[]): Node[] {
    return text.split(/\r\n|\r|\n/).flatMap((line, i) => [...(i ? [this.lineEnd(on)] : []), ...(line ? [this.schema.text(line, on)] : [])]);
  }

  // Indented code that is to be read as its lines of text.
  private indentedText(n: RootContent): boolean {
    const { start } = span(n);
    return !this.indentedCode && n.type === 'code' && !/^(```|~~~)/.test(this.source.slice(start, start + 3));
  }

  private block(n: RootContent, top: boolean): Node {
    switch (n.type) {
      case 'paragraph': {
        // The first line's indentation, which the parser leaves out of the paragraph.
        const { start } = span(n);
        let from = start;
        while (top && from && ' \t'.includes(this.source[from - 1])) from--;
        const indent = from < start ? [this.schema.text(this.source.slice(from, start))] : [];
        return this.schema.node('paragraph', null, [...indent, ...this.inlines(n.children, [])]);
      }
      case 'heading':
        // A heading is one line: a setext one's lines are joined.
        return this.schema.node(
          'heading',
          { level: n.depth },
          this.inlines(n.children, []).map((i) => (i.type.name.endsWith('_break') ? this.schema.text(' ', i.marks) : i)),
        );
      case 'code':
        // The doc draws a diagram, which its flavour lacks, as it lacks a table.
        if (this.indentedText(n) || (this.doc && n.lang === 'mermaid' && !this.diagrams)) return this.schema.node('paragraph', null, this.asSource(n, []));
        return this.schema.node('code_block', { info: [n.lang, n.meta].filter(Boolean).join(' ') }, n.value ? this.schema.text(n.value) : []);
      case 'blockquote': {
        const blocks = this.blocks(n.children);
        return this.schema.node('blockquote', null, blocks.length ? blocks : [this.schema.node('paragraph')]);
      }
      case 'list':
        return this.schema.node(
          n.ordered ? 'ordered_list' : 'bullet_list',
          n.ordered ? { start: n.start ?? 1 } : null,
          n.children.map((i) => this.item(i)),
        );
      default:
        return this.schema.node('paragraph', null, this.asSource(n, []));
    }
  }

  private item(n: ListItem): Node {
    const blocks = this.blocks(n.children);
    if (blocks[0]?.type.name !== 'paragraph') blocks.unshift(this.schema.node('paragraph'));
    // A task's box, which the schema lacks, stays as typed.
    if (typeof n.checked === 'boolean') {
      const box = this.schema.text(`[${n.checked ? 'x' : ' '}] `);
      blocks[0] = blocks[0].copy(Fragment.from(box).append(blocks[0].content));
    }
    return this.schema.node('list_item', null, blocks);
  }

  private inlines(nodes: PhrasingContent[], on: readonly Mark[]): Node[] {
    return nodes.flatMap((n): Node[] => {
      switch (n.type) {
        case 'text':
          return this.lines(n.value, on);
        case 'emphasis':
          return this.inlines(n.children, this.schema.marks.em.create().addToSet(on));
        case 'strong':
          return this.inlines(n.children, this.schema.marks.strong.create().addToSet(on));
        case 'inlineCode': {
          const code = this.schema.marks.code.create().addToSet(on);
          if (this.doc) return this.lines(n.value, code);
          return n.value ? [this.schema.text(n.value.replace(/\r?\n/g, ' '), code)] : [];
        }
        case 'break': {
          if (!this.doc) return [this.schema.node('hard_break')];
          // The backslash or spaces before the line's end.
          const { start, end } = span(n);
          return [this.schema.node('hard_break', { form: this.source.slice(start, end).replace(/\r?\n$/, '') }, undefined, on)];
        }
        case 'link': {
          // An address GFM finds in the parsed text has no place in the source: it is its text.
          if (!n.position) return this.inlines(n.children, on);
          const { start, end } = span(n);
          const written = this.source.slice(start, end);
          // A bare address is its text, which the card links by itself.
          if (!/^[[<]/.test(written)) return this.lines(written, on);
          return this.link(n, n.url, n.title, n.children, on);
        }
        case 'linkReference': {
          const to = this.definitions.get(n.identifier);
          return to ? this.link(n, to.url, to.title, n.children, on) : this.asSource(n, on);
        }
        default:
          return this.asSource(n, on);
      }
    });
  }

  private link(n: Nodes, href: string, title: string | null | undefined, children: PhrasingContent[], on: readonly Mark[]): Node[] {
    const inside = this.inlines(children, this.schema.marks.link.create({ href, title: title ?? null }).addToSet(on));
    return inside.length ? inside : this.asSource(n, on);
  }

  // As it was written, less the marks and indentation of what it is in on its later lines.
  private asSource(n: Nodes, on: readonly Mark[]): Node[] {
    const { start, end } = span(n);
    const indent = (n.position?.start.column ?? 1) - 1;
    const text = this.source
      .slice(start, end)
      .split('\n')
      .map((line, i) => (i === 0 ? line : line.slice(containerPrefix(this.source, start, line, indent))))
      .join('\n')
      .replace(/[ \t]+$/, '');
    return this.lines(text, on);
  }
}

function span(n: Nodes): { start: number; end: number } {
  return { start: n.position?.start.offset ?? 0, end: n.position?.end.offset ?? 0 };
}

// Empty for a box with no text in it, whatever empty blocks it holds. The doc's flavour writes block's marks
// and indentation.
export function docToMarkdown(doc: Node, block: DocBlock = NEW_BLOCK): string {
  const inDoc = flavourOf(doc.type.schema) === docFlavour;
  if (!doc.textContent.trim()) return inDoc ? emptyItem(doc, block) : '';
  const root: Root = { type: 'root', children: writeBlocks(doc) };
  const options: Options = { listItemIndent: 'one', extensions: [gfmToMarkdown()], handlers: { lineEnd, raw } };
  if (!inDoc) return toMarkdown(root, { ...options, bullet: '-', bulletOther: '*', emphasis: '_' }).replace(/\n$/, '');
  const { bullet, delimiter, emphasis } = block;
  const docOptions: Options = { ...options, handlers: { ...options.handlers, emphasis: wordEmphasis }, bullet, bulletOther: bullet === '-' ? '*' : '-', bulletOrdered: delimiter, emphasis };
  const written = fewestEscapes(root, docOptions, block.definitions);
  return written
    .split('\n')
    .map((line) => (line ? block.indent + line : line))
    .join('\n');
}

// A new list item's marker, with the space after it, while the item has no text: what its field starts with.
function emptyItem(doc: Node, block: DocBlock): string {
  const list = doc.childCount === 1 ? doc.firstChild! : undefined;
  if (!list?.type.name.endsWith('_list') || list.childCount !== 1) return '';
  return `${block.indent}${list.type.name === 'ordered_list' ? `${list.attrs.start}${block.delimiter}` : block.bullet} `;
}

const lineEnd: Handle = () => '\n';
const raw: Handle = (n: Raw) => n.value;

// Italics inside a word are written with `*`, which forms there, where `_` would need its letters written as
// character references.
const wordEmphasis = Object.assign(((...args: Parameters<Handle>) => defaultHandlers.emphasis(...args)) as Handle, {
  peek: defaultHandlers.emphasis.peek,
  attention: (node: Emphasis, state: State): AttentionInfo => {
    const marker = node.data?.intraword ? '*' : (state.options.emphasis ?? '*');
    return { construct: 'emphasis', markers: marker === '*' ? ['*', '_'] : ['_', '*'], sizes: [1] };
  },
});

const inWord = (c: string | undefined) => !!c && !/[\s\p{P}\p{S}]/u.test(c);

// Stands for a backslash the writer escapes a character with, while whether it is needed is found out. It is
// punctuation, as the backslash and the character escaped are, so that the writer judges whether bold or
// italics beside it form as it would beside them; one nobody types.
const ESCAPE = '\ua60d';
// What may be needless: an escape, or a character reference. One that was typed reads otherwise without its
// escape, so it is kept.
const NEEDLESS = new RegExp(`(${ESCAPE}|&#x[0-9A-Fa-f]+;)`);

// The markdown of root with no backslash or character reference the parser reads the same without: typing
// `snake_case`, `[...]` or `~13s` writes just that, and italics in bold inside a word `un***believ***able`,
// which the writer would write with the letters around them as references. Text that would read as something
// else keeps its escape, even something the editor reads back as text, such as an image or HTML, as the doc
// would render it. definitions are the doc's, which make text in brackets a link.
function fewestEscapes(root: Root, options: Options, definitions: string): string {
  // The text holds the character itself.
  if (holds(root, ESCAPE)) return toMarkdown(root, options).replace(/\n$/, '');
  // Its escapes aren't counted as it goes: the writer calls it twice for a text after another node, once to
  // learn what the text starts with.
  const text: Handle = (node: Text, parent, state, info) => {
    const written = defaultHandlers.text(node, parent, state, info);
    return markEscapes(node.value, written) ?? written;
  };
  const parts = toMarkdown(root, { ...options, handlers: { ...options.handlers, text } }).replace(/\n$/, '').split(NEEDLESS);
  const escapes = (parts.length - 1) / 2;
  const write = (kept: boolean[]) =>
    parts
      .map((part, i) => {
        if (i % 2 === 0 || kept[(i - 1) / 2]) return part === ESCAPE ? '\\' : part;
        return part === ESCAPE ? '' : String.fromCodePoint(parseInt(part.slice(3, -1), 16));
      })
      .join('');
  const read = (markdown: string) => JSON.stringify(parse(`${markdown}\n\n${definitions}`), (key, value) => (key === 'position' ? undefined : value));
  const kept = new Array<boolean>(escapes).fill(false);
  const meant = read(write(kept.map(() => true)));
  if (escapes === 0 || read(write(kept)) === meant) return write(kept);
  // From the end, so that of a pair, such as the asterisks around a word, the opening one keeps its escape.
  kept.fill(true);
  for (let i = escapes - 1; i >= 0; i--) {
    kept[i] = false;
    if (read(write(kept)) !== meant) kept[i] = true;
  }
  return write(kept);
}

// written, value as the writer wrote it, with each backslash it added as ESCAPE; undefined when written
// isn't value with backslashes and character references added.
function markEscapes(value: string, written: string): string | undefined {
  let text = '';
  let i = 0;
  for (let j = 0; j < written.length; ) {
    if (written[j] === '\\' && i < value.length && written[j + 1] === value[i]) {
      text += ESCAPE + value[i];
      i++;
      j += 2;
    } else if (written[j] === value[i]) {
      text += value[i];
      i++;
      j++;
    } else if (written.startsWith('&#x', j)) {
      const end = written.indexOf(';', j);
      if (end < 0) return undefined;
      text += written.slice(j, end + 1);
      i += parseInt(written.slice(j + 3, end), 16) > 0xffff ? 2 : 1;
      j = end + 1;
    } else return undefined;
  }
  return i === value.length ? text : undefined;
}

function holds(n: Nodes, character: string): boolean {
  return ('value' in n && n.value.includes(character)) || ('children' in n && n.children.some((c) => holds(c as Nodes, character)));
}

function writeBlocks(parent: Node): BlockContent[] {
  const out: BlockContent[] = [];
  parent.forEach((n) => {
    // Past the message's start, a paragraph's indentation is part of it, as in pasted code.
    const block = writeBlock(n, parent.type.name === 'doc' && out.length > 0);
    if (block) out.push(block);
  });
  return out;
}

// None for a paragraph with nothing to show.
function writeBlock(n: Node, indented: boolean): BlockContent | undefined {
  switch (n.type.name) {
    case 'paragraph': {
      const children = phrasing(n, indented);
      return children.length ? { type: 'paragraph', children } : undefined;
    }
    case 'heading':
      return { type: 'heading', depth: n.attrs.level, children: phrasing(n) };
    case 'code_block': {
      const [, lang, meta] = /^(\S*)\s*(.*)$/.exec(n.attrs.info as string)!;
      return { type: 'code', lang: lang || null, meta: meta || null, value: n.textContent };
    }
    case 'blockquote':
      return { type: 'blockquote', children: writeBlocks(n) };
    default: {
      const ordered = n.type.name === 'ordered_list';
      const list: List = { type: 'list', ordered, start: ordered ? n.attrs.start : null, spread: false, children: [] };
      n.forEach((item) => list.children.push({ type: 'listItem', spread: false, children: writeBlocks(item) }));
      return list;
    }
  }
}

// Text with its marks, or, with written, what is written for it as it is: a line's end.
type Piece = { text: string; marks: readonly Mark[]; written?: PhrasingContent[] };

// A textblock's lines, without the blank ones at either end and the spaces the card wouldn't show. A blank
// line between others is written as a lone backslash, which keeps them one paragraph. In a comment, the first
// line keeps its indentation when indented says so, or a later line has some, which it has to stay aligned
// with; the doc shows no line's indentation. A line the doc's hard break ends keeps the break's form, and the
// doc's line ends are within the marks around them, so that a link, bold or code across one stays one.
function phrasing(block: Node, indented = false): PhrasingContent[] {
  const s = block.type.schema;
  const inDoc = flavourOf(s) === docFlavour;
  const lines: { pieces: Piece[]; end?: Node }[] = [{ pieces: [] }];
  block.forEach((n) => {
    if (n.type.name.endsWith('_break')) {
      lines[lines.length - 1].end = n;
      lines.push({ pieces: [] });
    } else lines[lines.length - 1].pieces.push({ text: n.text ?? '', marks: n.marks });
  });
  for (const line of lines) trim(line.pieces, 'end');
  while (lines.length && lines[0].pieces.length === 0) lines.shift();
  while (lines.length && lines[lines.length - 1].pieces.length === 0) lines.pop();
  if (inDoc) {
    for (const line of lines) trim(line.pieces, 'start');
    const pieces = lines.flatMap(({ pieces, end }, i): Piece[] => {
      const content: Piece[] = pieces.length ? pieces : [{ text: '', marks: [], written: [{ type: 'raw', value: '\\' }] }];
      if (i === lines.length - 1) return content;
      if (pieces.length && end?.type.name === 'hard_break') {
        // Not in code, where its backslash would be code.
        const marks = s.marks.code.removeFromSet(end.marks);
        return [...content, { text: '', marks, written: [{ type: 'raw', value: end.attrs.form as string }, { type: 'lineEnd' }] }];
      }
      return [...content, { text: '', marks: end?.marks ?? [], written: [{ type: 'lineEnd' }] }];
    });
    return nest(spaceOutside(endAddresses(pieces, s), s), s);
  } else if (lines.length && !indented && !lines.slice(1).some((line) => /^\s/.test(line.pieces[0]?.text ?? ''))) trim(lines[0].pieces, 'start');
  return lines.flatMap(({ pieces }, i): PhrasingContent[] => {
    const content: PhrasingContent[] = pieces.length ? nest(spaceOutside(endAddresses(pieces, s), s), s) : [{ type: 'raw', value: '\\' }];
    return i === lines.length - 1 ? content : [...content, { type: 'lineEnd' }];
  });
}

// The card takes what is stuck to the end of a bare address, such as a mark's delimiters, as part of it, so
// such an address is written as a link, which ends it.
function endAddresses(line: Piece[], { marks }: Schema): Piece[] {
  return line.flatMap((p, i) => {
    const next = line[i + 1];
    if (!next || next.written || marks.code.isInSet(p.marks) || marks.link.isInSet(p.marks)) return [p];
    const code = !!marks.code.isInSet(next.marks);
    const opens = next.marks.some((m) => !m.isInSet(p.marks));
    if (!code && (/^\s/.test(next.text) || (!opens && /^[.,:;!?'")]*(\s|$)/.test(next.text)))) return [p];
    const found = ENDS_IN_ADDRESS.exec(p.text);
    const stuck = found?.[1].replace(/[.,:;!?'"*_~]+$/, '');
    // An email address ends with its domain, whatever follows it.
    const address = stuck && (EMAIL.exec(stuck)?.[0] ?? stuck);
    if (!found || !address || !ENDS_IN_ADDRESS.test(address)) return [p];
    const href = /^https?:/.test(address) ? address : `${address.startsWith('www.') ? 'http://' : 'mailto:'}${address}`;
    return [
      { text: p.text.slice(0, found.index), marks: p.marks },
      { text: address, marks: marks.link.create({ href }).addToSet(p.marks) },
      { text: p.text.slice(found.index + address.length), marks: p.marks },
    ].filter((piece) => piece.text);
  });
}

function trim(line: Piece[], side: 'start' | 'end') {
  while (line.length) {
    const i = side === 'start' ? 0 : line.length - 1;
    const text = side === 'start' ? line[i].text.trimStart() : line[i].text.trimEnd();
    if (text) {
      line[i] = { ...line[i], text };
      return;
    }
    line.splice(i, 1);
  }
}

// Bold and italics can't open before a space or a line's end or close after one, so those at their ends are
// left out of them.
function spaceOutside(line: Piece[], { marks }: Schema): Piece[] {
  let out = line;
  for (const type of [marks.strong, marks.em]) {
    const pieces = out.flatMap((p): Piece[] => {
      if (p.written || !type.isInSet(p.marks) || marks.code.isInSet(p.marks)) return [p];
      return p.text.split(/(\s+)/).flatMap((text) => (text ? [{ text, marks: p.marks }] : []));
    });
    const space = (i: number) => !pieces[i].text.trim() && !marks.code.isInSet(pieces[i].marks);
    const marked = pieces.map((p) => !!type.isInSet(p.marks));
    const keep = marked.slice();
    for (let i = 0; i < pieces.length; i++) if (keep[i] && space(i) && !keep[i - 1]) keep[i] = false;
    for (let i = pieces.length - 1; i >= 0; i--) if (keep[i] && space(i) && !keep[i + 1]) keep[i] = false;
    out = pieces.map((p, i) => (marked[i] && !keep[i] ? { ...p, marks: type.removeFromSet(p.marks) } : p));
  }
  return out;
}

// The pieces as a tree, each mark around the longest run of them it covers, code innermost.
function nest(pieces: Piece[], s: Schema, linked = false): PhrasingContent[] {
  const { marks } = s;
  const out: PhrasingContent[] = [];
  for (let i = 0; i < pieces.length; ) {
    const covers = (m: Mark) => {
      let j = i;
      while (j < pieces.length && m.isInSet(pieces[j].marks)) j++;
      return j;
    };
    const outer = pieces[i].marks
      .filter((m) => m.type !== marks.code)
      .map((mark) => ({ mark, to: covers(mark) }))
      .sort((a, b) => b.to - a.to)[0];
    if (outer) {
      const { mark } = outer;
      const within = pieces.slice(i, outer.to).map((p) => ({ ...p, marks: mark.removeFromSet(p.marks) }));
      const inside = nest(within, s, linked || mark.type === marks.link);
      if (mark.type === marks.link) out.push({ type: 'link', url: mark.attrs.href, title: mark.attrs.title, children: inside });
      else if (mark.type === marks.strong) out.push({ type: 'strong', children: inside });
      else {
        const intraword = inWord(pieces[i - 1]?.text.at(-1)) || inWord(pieces[outer.to]?.text[0]);
        out.push({ type: 'emphasis', children: inside, ...(intraword ? { data: { intraword } } : {}) });
      }
      i = outer.to;
      continue;
    }
    const code = !!marks.code.isInSet(pieces[i].marks);
    if (pieces[i].written && !code) {
      out.push(...pieces[i++].written!);
      continue;
    }
    let text = '';
    for (; i < pieces.length && pieces[i].marks.every((m) => m.type === marks.code) && !!marks.code.isInSet(pieces[i].marks) === code; i++) {
      if (pieces[i].written && !code) break;
      // A line's end in code is only ever a soft one.
      text += pieces[i].written ? '\n' : pieces[i].text;
    }
    if (code) out.push({ type: 'inlineCode', value: text });
    // Nothing in a link's text is linked by itself, so it takes its escapes as other text does.
    else out.push(...(linked ? [{ type: 'text' as const, value: text }] : plain(text)));
  }
  return out;
}

// Where an address the card links by itself starts, with what is stuck to it. An email address is matched from
// the start of its word only, or a long word would be read once per letter.
const ADDRESS = /((?:(?<![A-Za-z])https?:\/\/|(?<![^\s(])www\.|(?<![\w.+-])[\w.+-]+@[\w-]+\.[\w-])\S*)/;
export const ENDS_IN_ADDRESS = new RegExp(`${ADDRESS.source}$`);
const EMAIL = /^[\w.+-]+@[\w-]+(\.[\w-]*[^\W_])+/;

// An address is written as typed, since an escape in it would be part of it.
function plain(text: string): PhrasingContent[] {
  return text.split(ADDRESS).flatMap((part, i): PhrasingContent[] => (part ? [{ type: i % 2 && readsAsTyped(part) ? 'raw' : 'text', value: part }] : []));
}

// Whether text written with no escapes reads back as itself. A backtick could pair with one further on.
function readsAsTyped(text: string): boolean {
  if (text.includes('`')) return false;
  const read = markdownToDoc(text);
  const block = read.firstChild!;
  return read.childCount === 1 && block.type === schema.nodes.paragraph && block.textContent === text && block.content.content.every((n) => n.isText && !n.marks.length);
}
