// Renders a doc's markdown (GitHub flavoured, raw HTML included) into DOM nodes for the sandboxed
// frame, and records where each rendered text comes from in the source.
// A Mermaid diagram is left as an empty block for the frame to draw, next to its code; a table is
// wrapped in a box of its own, for the frame's controls, and the frontmatter in one as its properties
// (properties.ts), under the heading the body starts with, if it does.
import type { Element as HastElement, Nodes as HastNodes, Root as HastRoot } from 'hast';
import { raw } from 'hast-util-raw';
import { toDom } from 'hast-util-to-dom';
import { common, createLowlight } from 'lowlight';
import type { Code, Nodes as MdastNodes, Yaml } from 'mdast';
import { defaultHandlers, toHast, type State } from 'mdast-util-to-hast';
import { VFile } from 'vfile';

import { fenceLines, parseDoc } from '../docMarkdown';
import { propertiesView, readProperties, type CardPart } from './properties';
import { SourceMap, type BlockSource, type Segment, type SourceRange, type TextSource } from './sourceMap';

const lowlight = createLowlight(common);

export const MERMAID_CLASS = 'mermaid-block';
export const DIAGRAM_CLASS = 'mermaid-diagram';
export const TABLE_CLASS = 'table-block';
export const FRONTMATTER_CLASS = 'frontmatter';

// A top-level block of the rendered doc, and the source it comes from.
export interface TopBlock {
  node: Element;
  start: number;
  end: number;
}

export interface Rendered {
  fragment: DocumentFragment;
  map: SourceMap;
  // In source order.
  blocks: TopBlock[];
  // Every element with a place in the source, each after those inside it.
  elements: TopBlock[];
  // The wrappers made here for tables and Mermaid diagrams, which get the frame's controls: the doc's
  // raw HTML may carry the same classes.
  tables: HTMLElement[];
  diagrams: HTMLElement[];
  // Where each of diagrams comes from in the source, fences included.
  diagramSources: Map<HTMLElement, SourceRange>;
  // The frontmatter's block when it shows as properties that fold (foldProperties), closed.
  properties?: TopBlock & { node: HTMLElement; parts: (CardPart & { node: HTMLElement })[] };
}

// Generated nodes, such as a task list item's checkbox, may have a partial position.
function range(n: { position?: { start?: { offset?: number }; end?: { offset?: number } } }): SourceRange | undefined {
  const s = n.position?.start?.offset;
  const e = n.position?.end?.offset;
  return s === undefined || e === undefined ? undefined : { start: s, end: e };
}

function within(inner: SourceRange, outer: SourceRange): boolean {
  return inner.start >= outer.start && inner.end <= outer.end;
}

// The segments that map a code block's value to the source: each line of the value is the end of its
// line in the source, whose start (indentation, container markers) the parser removed.
function codeSegments(source: string, code: Code | Yaml, at: SourceRange): Segment[] {
  const region = source.slice(at.start, at.end);
  const lines = region.split('\n');
  const before = fenceLines(code, region);
  const segments: Segment[] = [];
  let value = 0;
  let src = at.start;
  const starts: number[] = [];
  for (const l of lines) {
    starts.push(src);
    src += l.length + 1;
  }
  code.value.split('\n').forEach((valueLine, i) => {
    const k = i + before;
    const line = valueLine.replace(/\r$/, '');
    const s = lines[k]?.replace(/\r$/, '');
    if (s !== undefined && s.endsWith(line)) {
      segments.push({ at: value, src: starts[k] + s.length - line.length, length: line.length });
    }
    value += valueLine.length + 1;
  });
  return segments;
}

// The part of segments that falls in [from, from + length) of the value, relative to from.
function slice(segments: Segment[], from: number, length: number): Segment[] {
  const out: Segment[] = [];
  for (const s of segments) {
    const a = Math.max(s.at, from);
    const b = Math.min(s.at + s.length, from + length);
    if (a <= b) out.push({ at: a - from, src: s.src + a - s.at, length: b - a });
  }
  return out;
}

function textSource(source: string, value: string, at: SourceRange): TextSource {
  const text = source.slice(at.start, at.end);
  if (text === value) return { ...at, segments: [{ at: 0, src: at.start, length: value.length }] };
  // Text inside its markup, as inline code inside its backticks.
  const i = value ? text.indexOf(value) : -1;
  if (i >= 0 && text.indexOf(value, i + 1) < 0) {
    return { ...at, segments: [{ at: 0, src: at.start + i, length: value.length }] };
  }
  return { ...at, segments: lineSegments(text, value, at.start) };
}

// The segments of a text over several lines of a quote or a list item, whose later lines the source starts
// with marks and indentation the parser removed: each line of the value ends its line in the source.
function lineSegments(text: string, value: string, start: number): Segment[] {
  const lines = text.split('\n');
  const values = value.split('\n');
  if (values.length < 2 || values.length !== lines.length) return [];
  const segments: Segment[] = [];
  let src = start;
  let at = 0;
  for (const [i, line] of lines.entries()) {
    const s = line.replace(/\r$/, '');
    const v = values[i].replace(/\r$/, '');
    if (!s.endsWith(v)) return [];
    segments.push({ at, src: src + s.length - v.length, length: v.length });
    at += values[i].length + 1;
    src += line.length + 1;
  }
  return segments;
}

// mdast-util-to-hast adds whitespace without a position next to a list item's text: a space after a
// task item's checkbox, a line break before a nested list. hast-util-raw merges it into that text, which
// then loses its position too, so the whitespace takes the source's at that place, and the ranges it took
// are returned, for the text's source to leave out.
function placeWhitespace(source: string, root: HastNodes): SourceRange[] {
  const placed: SourceRange[] = [];
  const walk = (n: HastNodes) => {
    if (!('children' in n)) return;
    n.children.forEach((c, i) => {
      walk(c);
      if (c.type !== 'text' || c.position) return;
      const prev = n.children[i - 1];
      const next = n.children[i + 1];
      if (c.value === ' ' && next?.type === 'text' && next.position && range(next)) {
        const end = next.position.start;
        if (!/^[ \t]$/.test(source[end.offset! - 1] ?? '')) return;
        c.value = source[end.offset! - 1];
        c.position = { start: { line: end.line, column: end.column - 1, offset: end.offset! - 1 }, end };
      } else if (c.value === '\n' && prev?.type === 'text' && prev.position && range(prev)) {
        const start = prev.position.end;
        const eol = /^\r?\n/.exec(source.slice(start.offset!, start.offset! + 2));
        if (!eol) return;
        c.value = eol[0];
        c.position = { start, end: { line: start.line + 1, column: 1, offset: start.offset! + eol[0].length } };
      } else return;
      placed.push(range(c)!);
    });
  };
  walk(root);
  return placed;
}

// The source of a text, without whitespace placed by placeWhitespace at either end.
function withoutPlaced(t: TextSource, placed: SourceRange[]): TextSource {
  const start = placed.find((p) => p.start === t.start && p.end < t.end)?.end ?? t.start;
  const end = placed.find((p) => p.end === t.end && p.start > start)?.start ?? t.end;
  if (start === t.start && end === t.end) return t;
  const segments = t.segments.flatMap((s) => {
    const a = Math.max(s.src, start);
    const b = Math.min(s.src + s.length, end);
    return a < b ? [{ at: s.at + a - s.src, src: a, length: b - a }] : [];
  });
  return { start, end, segments };
}

function element(tagName: string, className: string, children: HastElement['children']): HastElement {
  return { type: 'element', tagName, properties: { className: [className] }, children };
}

// What GitHub puts before the ids of a doc's headings, as mdast-util-to-hast does before its footnotes', so
// that a doc's ids never clash with the frame's own. A link names the heading without it.
export const ID_PREFIX = 'user-content-';

// GitHub's slug of a heading's text: lowercase, spaces to hyphens, and everything but letters, digits,
// underscores and hyphens dropped.
export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

// The text of a heading as it reads: its raw HTML tags and images' alt text are no part of it.
function plainText(n: MdastNodes): string {
  if (n.type === 'text' || n.type === 'inlineCode') return n.value;
  if (n.type === 'html' || n.type === 'image') return '';
  return 'children' in n ? n.children.map(plainText).join('') : '';
}

// Each heading's id, without ID_PREFIX, by where it starts in the source: a repeated slug gets -1, -2 and so
// on, skipping any another heading already has, as GitHub's.
function headingIds(mdast: MdastNodes): Map<number, string> {
  const ids = new Map<number, string>();
  const seen = new Map<string, number>();
  const walk = (n: MdastNodes) => {
    const at = range(n);
    if (at && n.type === 'heading') {
      const base = slug(plainText(n));
      let id = base;
      while (seen.has(id)) {
        const count = seen.get(base)! + 1;
        seen.set(base, count);
        id = `${base}-${count}`;
      }
      seen.set(id, 0);
      ids.set(at.start, id);
    }
    if ('children' in n) n.children.forEach(walk);
  };
  walk(mdast);
  return ids;
}

// The id of each heading of source, ID_PREFIX included, and where it starts there, in source order: for
// the source view, which renders none.
export function headingAnchors(source: string): { id: string; start: number }[] {
  return [...headingIds(parseDoc(source))].map(([start, id]) => ({ id: ID_PREFIX + id, start }));
}

// Where an image's src goes, for the frame to draw it from bytes the viewer gets (images.ts): the frame loads
// nothing itself.
export const IMAGE_SRC = 'data-image-src';

// Moves the src of every image, raw HTML's included, to IMAGE_SRC, before the element exists to load it, and
// drops srcset, which the frame doesn't follow. Only a data: URL stays, which the frame's policy draws.
function holdImages(n: HastNodes): void {
  if (n.type === 'element' && n.tagName === 'img') {
    const { src } = n.properties;
    delete n.properties.srcSet;
    if (typeof src === 'string' && !/^data:/i.test(src.trim())) {
      delete n.properties.src;
      if (src) n.properties.dataImageSrc = src;
    }
  }
  if ('children' in n) n.children.forEach(holdImages);
}

// fromStart is whether source starts where the doc does, the only place frontmatter is read (parseDoc). folds is
// whether the frontmatter's properties open and close, as in the doc; elsewhere, as in a preview, they show open.
export function renderMarkdown(source: string, doc: Document, fromStart = true, folds = true): Rendered {
  const mdast = parseDoc(source, fromStart);
  const ids = headingIds(mdast);
  const html: SourceRange[] = [];
  const codes = new Map<number, Code | Yaml>();
  const collect = (n: MdastNodes) => {
    const at = range(n);
    if (at && n.type === 'html') html.push(at);
    if (at && (n.type === 'code' || n.type === 'yaml')) codes.set(at.start, n);
    if ('children' in n) n.children.forEach(collect);
  };
  collect(mdast);
  const converted = toHast(mdast, {
    allowDangerousHtml: true,
    handlers: { yaml: (state: State, n: Yaml) => defaultHandlers.code(state, { ...n, type: 'code', lang: 'yaml' }) },
  });
  const placed = placeWhitespace(source, converted);
  const hast = raw(converted, { file: new VFile(source) }) as HastRoot;
  holdImages(hast);

  const map = new SourceMap(source);
  const texts = new Map<HastNodes, TextSource>();
  const blocks = new Map<HastNodes, BlockSource>();
  const wrappers = new Map<HastNodes, HTMLElement[]>();
  const tables: HTMLElement[] = [];
  const diagrams: HTMLElement[] = [];
  const diagramAt = new Map<HastNodes, SourceRange>();
  const diagramSources = new Map<HTMLElement, SourceRange>();
  const parts = new Map<HastNodes, CardPart>();
  const drawnParts: (CardPart & { node: HTMLElement })[] = [];
  let propertiesBlock: HastElement | undefined;
  let properties: Rendered['properties'];

  const frontmatter = (at: SourceRange, position: HastElement['position']): HastElement | undefined => {
    const read = readProperties(source, at);
    if (!read) return undefined;
    const places = {
      text: (n: HastNodes, s: TextSource) => void texts.set(n, s),
      block: (n: HastNodes, s: BlockSource) => void blocks.set(n, s),
      part: (n: HastNodes, p: CardPart) => void parts.set(n, p),
    };
    const block: HastElement = { ...element('div', FRONTMATTER_CLASS, propertiesView(read, at, places, folds)), position };
    propertiesBlock = block;
    return block;
  };

  const code = (pre: HastElement, c: Code | Yaml, at: SourceRange): HastElement => {
    const shown = c.type === 'yaml' ? frontmatter(at, pre.position) : undefined;
    if (shown) return shown;
    const lang = c.type === 'yaml' ? 'yaml' : c.lang;
    const mermaid = lang === 'mermaid';
    const inner = pre.children.find((n): n is HastElement => n.type === 'element' && n.tagName === 'code');
    if (!mermaid && inner && lang && lowlight.registered(lang)) {
      inner.children = lowlight.highlight(lang, c.value).children as HastElement['children'];
      inner.properties.className = [...((inner.properties.className as string[]) ?? []), 'hljs'];
    }
    const segments = codeSegments(source, c, at);
    let value = 0;
    const walk = (n: HastNodes) => {
      if (n.type === 'text') {
        const s = slice(segments, value, n.value.length);
        texts.set(n, s.length ? { start: s[0].src, end: s[s.length - 1].src + s[s.length - 1].length, segments: s } : { ...at, segments: [] });
        value += n.value.length;
      } else if ('children' in n) n.children.forEach(walk);
    };
    walk(pre);
    if (c.type === 'yaml') {
      const label = element('div', 'frontmatter-label', [{ type: 'text', value: 'Properties' }]);
      const note = element('p', 'frontmatter-note', [{ type: 'text', value: "Couldn't read these properties" }]);
      return { ...element('div', FRONTMATTER_CLASS, [label, pre, note]), position: pre.position };
    }
    if (!mermaid) return pre;
    // The drawn diagram is taken whole; its code, shown until it's drawn and in Source mode, maps as
    // any code block does.
    const diagram = element('div', DIAGRAM_CLASS, []);
    blocks.set(diagram, at);
    const view = element('div', 'diagram-view', [diagram]);
    view.properties.hidden = true;
    const wrapper: HastElement = { ...element('div', MERMAID_CLASS, [view, pre]), position: pre.position };
    wrappers.set(wrapper, diagrams);
    diagramAt.set(wrapper, at);
    return wrapper;
  };

  // Records where each node comes from.
  const visit = (n: HastNodes): HastNodes => {
    const at = range(n);
    const rawBlock = at && html.find((h) => within(at, h));
    if (rawBlock) {
      if (n.type === 'text') texts.set(n, { ...rawBlock, segments: [] });
      else blocks.set(n, rawBlock);
      return n;
    }
    if (n.type === 'text') {
      if (at) texts.set(n, withoutPlaced(textSource(source, n.value, at), placed));
      return n;
    }
    if (n.type === 'element' && n.tagName === 'pre' && at && codes.has(at.start)) return code(n, codes.get(at.start)!, at);
    if ('children' in n) n.children = n.children.map((c) => visit(c)) as typeof n.children;
    if (n.type === 'element' && /^h[1-6]$/.test(n.tagName) && at && ids.has(at.start)) n.properties.id = ID_PREFIX + ids.get(at.start);
    // The wrapper keeps the table's place in the source, as a top-level block of the doc.
    if (n.type === 'element' && n.tagName === 'table') {
      const wrapper: HastElement = { ...element('div', TABLE_CLASS, [element('div', 'table-view', [n])]), position: n.position };
      wrappers.set(wrapper, tables);
      return wrapper;
    }
    return n;
  };
  visit(hast);
  if (propertiesBlock && mdast.children[1]?.type === 'heading') {
    const i = hast.children.indexOf(propertiesBlock);
    const j = hast.children.findIndex((c, j) => j > i && c.type === 'element');
    [hast.children[i], hast.children[j]] = [hast.children[j], hast.children[i]];
  }

  const top = new Map<HastNodes, TopBlock | undefined>();
  for (const c of hast.children) {
    const at = c.type === 'element' ? (blocks.get(c) ?? range(c)) : undefined;
    if (at) top.set(c, undefined);
  }
  const elements: TopBlock[] = [];
  const fragment = toDom(hast, {
    document: doc,
    fragment: true,
    afterTransform(h, d) {
      const t = texts.get(h as HastNodes);
      if (t) map.addText(d as Text, t);
      const b = blocks.get(h as HastNodes);
      if (b) map.addBlock(d as Element, b);
      const own = (h as HastNodes).type === 'element' ? range(h as HastNodes) : undefined;
      if (own) elements.push({ node: d as Element, ...own });
      if (top.has(h as HastNodes)) top.set(h as HastNodes, { node: d as Element, ...(b ?? range(h as HastNodes)!) });
      wrappers.get(h as HastNodes)?.push(d as HTMLElement);
      const at = diagramAt.get(h as HastNodes);
      if (at) diagramSources.set(d as HTMLElement, at);
      const part = parts.get(h as HastNodes);
      if (part) drawnParts.push({ ...part, node: d as HTMLElement });
      if (folds && h === propertiesBlock) properties = { node: d as HTMLElement, ...own!, parts: drawnParts };
    },
  }) as DocumentFragment;
  map.index(fragment);
  // The properties come before the heading they're under.
  const inSource = [...top.values()].filter((b) => b !== undefined).sort((a, b) => a.start - b.start);
  return { fragment, map, blocks: inSource, elements, tables, diagrams, diagramSources, properties };
}
