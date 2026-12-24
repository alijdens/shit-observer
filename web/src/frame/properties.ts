// A doc's frontmatter as its properties: each key and value with its place in the source, and the block they
// render as, the author, date and tags (roles.ts) over a line that opens into a card.
// A value
// shows as its type, never as its key's name says. The YAML is
// never turned into values, so its aliases, merge keys and tags are never resolved, and everything in it is set
// as text.
import type { Element as HastElement, Text as HastText } from 'hast';
import { Composer, isAlias, isMap, isScalar, isSeq, Parser, type CST, type Document, type Node as YamlNode, type Pair, type Scalar } from 'yaml';

import { sharedRoles } from './roles';
import type { BlockSource, SourceRange, TextSource } from './sourceMap';

// A text of the frontmatter as it shows, and where it comes from.
export interface PropertyText {
  text: string;
  source: TextSource;
}

export type PropertyValue =
  // A block has its own line breaks and indentation, which show.
  | (PropertyText & { kind: 'text' | 'link' | 'date' | 'boolean' | 'number' | 'block' })
  // Without a source where nothing is written.
  | { kind: 'empty'; source?: TextSource }
  // starts: where each item starts in the source, one with nothing written too.
  | { kind: 'list'; items: PropertyValue[]; starts: number[] }
  | { kind: 'map'; properties: Property[] };

export interface Property {
  key: PropertyText;
  value: PropertyValue;
}

// Far deeper than any metadata. Composing nests a call per level, and running out of stack there can end the
// frame's whole process rather than throw.
const MAX_DEPTH = 32;

const DATE = /^\d{4}-\d{2}-\d{2}(?:(?:[Tt]|[ \t]+)\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[ \t]*(?:[Zz]|[+-]\d{1,2}(?::?\d{2})?))?)?$/;

class Unreadable extends Error {}

// Whether the tokens nest deeper than MAX_DEPTH, found without nesting calls.
function tooDeep(tokens: CST.Token[]): boolean {
  const left = tokens.map((token) => ({ token, depth: 0 }));
  for (let at = left.pop(); at; at = left.pop()) {
    const { token, depth } = at;
    if (depth > MAX_DEPTH) return true;
    if (token.type === 'document' && token.value) left.push({ token: token.value, depth });
    if (!('items' in token)) continue;
    for (const item of token.items) {
      if (item.key) left.push({ token: item.key, depth: depth + 1 });
      if (item.value) left.push({ token: item.value, depth: depth + 1 });
    }
  }
  return false;
}

function compose(yaml: string): Document.Parsed | undefined {
  const tokens = [...new Parser().parse(yaml)];
  if (tooDeep(tokens)) return undefined;
  // Repeated keys are looked for here (read): the package compares each key with every other.
  const composer = new Composer({ uniqueKeys: false, resolveKnownTags: false, prettyErrors: false, logLevel: 'silent' });
  const docs = [...composer.compose(tokens, true, yaml.length)];
  return docs.length === 1 && docs[0].errors.length === 0 ? (docs[0] as Document.Parsed) : undefined;
}

// The properties of the frontmatter at a range of source, fences included, in order; or undefined when it isn't
// valid YAML, repeats a key, is empty, or isn't a map.
export function readProperties(source: string, at: SourceRange): Property[] | undefined {
  const region = source.slice(at.start, at.end);
  const from = /^.*(?:\r\n|\n|\r)/.exec(region)?.[0].length ?? region.length;
  const yaml = region.slice(from, Math.max(from, region.search(/(?:\r\n|\n|\r)[^\r\n]*$/)));
  const doc = compose(yaml);
  if (!doc || !isMap(doc.contents)) return undefined;
  const base = at.start + from;

  const exact = (start: number, end: number): PropertyText => ({
    text: yaml.slice(start, end),
    source: { start: base + start, end: base + end, segments: [{ at: 0, src: base + start, length: end - start }] },
  });
  const whole = (text: string, start: number, end: number): PropertyText => ({ text, source: { start: base + start, end: base + end, segments: [] } });
  const rangeOf = (n: YamlNode): [number, number] => [n.range![0], n.range![0] + yaml.slice(n.range![0], n.range![1]).trimEnd().length];

  const scalarText = (n: Scalar): PropertyText => {
    const [start, end] = rangeOf(n);
    const block = n.type === 'BLOCK_LITERAL' || n.type === 'BLOCK_FOLDED';
    if (block) return whole(String(n.value).trimEnd(), start, end);
    const quote = n.type === 'QUOTE_DOUBLE' ? '\\' : n.type === 'QUOTE_SINGLE' ? "''" : undefined;
    if (quote === undefined) return exact(start, end);
    const inner = exact(start + 1, end - 1);
    return inner.text.includes(quote) ? whole(String(n.value), start, end) : inner;
  };

  const scalar = (n: Scalar): PropertyValue => {
    const t = scalarText(n);
    if (n.value === null || !t.text.trim()) {
      const [start, end] = rangeOf(n);
      return { kind: 'empty', ...(end > start && { source: whole('', start, end).source }) };
    }
    if (typeof n.value === 'boolean') return { kind: 'boolean', ...t };
    if (typeof n.value === 'number' || typeof n.value === 'bigint') return { kind: 'number', ...t };
    if (t.source.segments.length === 0) return { kind: 'block', ...t };
    if (/^https?:\/\/\S+$/i.test(t.text)) return { kind: 'link', ...t };
    return { kind: DATE.test(t.text) ? 'date' : 'text', ...t };
  };

  const read = (pairs: Pair[]): Property[] => {
    const seen = new Set<unknown>();
    return pairs.map(({ key, value }) => {
      if (isScalar(key)) {
        if (seen.has(key.value)) throw new Unreadable();
        seen.add(key.value);
      }
      const k = key as YamlNode | null;
      return { key: isScalar(k) ? scalarText(k) : k ? exact(...rangeOf(k)) : { text: '', source: { start: base, end: base, segments: [] } }, value: valueOf(value) };
    });
  };

  const valueOf = (n: unknown): PropertyValue => {
    if (isAlias(n)) return { kind: 'text', ...exact(...rangeOf(n as YamlNode)) };
    if (isScalar(n)) return scalar(n);
    const items = isMap(n) || isSeq(n) ? n.items : [];
    // An empty list or map.
    if (items.length === 0) return { kind: 'empty', ...(n ? { source: whole('', ...rangeOf(n as YamlNode)).source } : {}) };
    return isMap(n) ? { kind: 'map', properties: read(n.items) } : { kind: 'list', items: items.map(valueOf), starts: items.map((i) => base + ((i as YamlNode).range?.[0] ?? 0)) };
  };

  try {
    const properties = read(doc.contents.items);
    return properties.length > 0 ? properties : undefined;
  } catch (err) {
    if (err instanceof Unreadable) return undefined;
    throw err;
  }
}

// The longest text that fits a chip on a phone.
const MAX_CHIP = 24;

function areChips(items: PropertyValue[]): boolean {
  return items.every((v) => 'text' in v && v.kind !== 'block' && v.text.length <= MAX_CHIP && !/[\r\n]/.test(v.text));
}

// More names than fit a line of the widest doc.
const MAX_NAMES = 60;

export const LINE_CLASS = 'frontmatter-line';
export const CARD_CLASS = 'frontmatter-card';

type Child = HastElement | HastText;

function el(tagName: string, className: string, children: Child[], properties: HastElement['properties'] = {}): HastElement {
  return { type: 'element', tagName, properties: { ...properties, ...(className && { className: [className] }) }, children };
}

// Where the block's texts and its line come from, for the source map.
export interface Places {
  text(node: HastText, source: TextSource): void;
  block(node: HastElement, source: BlockSource): void;
  part(node: HastElement, part: CardPart): void;
}

// A key's row in the card, or a list's item, and where it starts in the source: what tells one of a kind from
// another, for the text a change removed to show beside it.
export interface CardPart {
  part: 'row' | 'item';
  start: number;
}

// The block's children: the byline and the tags, when it has them, and the card. folds: the line too, which stands
// for the rest of the frontmatter while the card is closed, and the card's heading closes it; without, it's open.
export function propertiesView(properties: Property[], at: SourceRange, places: Places, folds: boolean): HastElement[] {
  const text = (value: string, source?: TextSource): HastText => {
    const node: HastText = { type: 'text', value };
    if (source) places.text(node, source);
    return node;
  };
  const part = (node: HastElement, kind: CardPart['part'], start: number): HastElement => {
    places.part(node, { part: kind, start });
    return node;
  };
  const span = (className: string, value: string) => el('span', className, [text(value)]);
  const value = (v: PropertyValue): Child => {
    switch (v.kind) {
      case 'empty':
        return el('span', 'frontmatter-empty', [text('Empty', v.source)]);
      case 'map':
        return rows(v.properties);
      case 'list':
        return el('ul', areChips(v.items) ? 'frontmatter-chips' : 'frontmatter-list', v.items.map((item, i) => part(el('li', '', [value(item)]), 'item', v.starts[i])));
      case 'text':
        return text(v.text, v.source);
      case 'link':
        return el('a', '', [text(v.text, v.source)], { href: v.text });
      default:
        return el('span', `frontmatter-${v.kind}`, [text(v.text, v.source)], v.kind === 'boolean' ? { dataValue: v.text.toLowerCase() } : {});
    }
  };
  const rows = (ps: Property[]) => el('dl', '', ps.map((p) => part(el('div', '', [el('dt', '', [text(p.key.text, p.key.source)]), el('dd', '', [value(p.value)])]), 'row', p.key.source.start)));

  const { authors, date, tags } = sharedRoles(properties);
  // A tap selects the text of one item, so each name and the date is one, with what follows it unmapped.
  const byline = authors.map((a, i) => el('li', '', [text(a.text, a.source), text(i < authors.length - 1 ? ', ' : date ? ' · ' : '')]));
  if (date) {
    // Mapped whole: it's in other words than the source.
    const { start, end } = date.written.source;
    const shown = el('span', '', [text(date.reads, { start, end, segments: [] })], { title: date.written.text });
    byline.push(el('li', '', [...(date.updated ? [text('Updated ')] : []), shown]));
  }
  const top = [
    ...(byline.length > 0 ? [el('ul', 'frontmatter-byline', byline)] : []),
    ...(tags.length > 0 ? [el('ul', 'frontmatter-chips', tags.map((t) => el('li', '', [text(t.text, t.source)])))] : []),
  ];

  const heading = [span('frontmatter-label', 'Properties'), span('frontmatter-count', String(properties.length))];
  if (!folds) return [...top, el('div', CARD_CLASS, [el('div', 'frontmatter-heading', heading), rows(properties)])];

  const last = properties.length - 1;
  const names = properties.slice(0, MAX_NAMES).map((p, i) => span('', i < last ? `${p.key.text},` : p.key.text));
  const line = el('button', LINE_CLASS, [...heading, el('span', 'frontmatter-names', names)], { type: 'button', ariaExpanded: 'false' });
  const elsewhere = [...authors, ...(date ? [date.written] : []), ...tags].map((t) => ({ start: t.source.start, end: t.source.end }));
  places.block(line, { ...at, elsewhere: elsewhere.sort((a, b) => a.start - b.start) });
  const close = el('button', 'frontmatter-heading', [span('frontmatter-label', 'Properties'), span('frontmatter-count', String(properties.length))], { type: 'button', ariaExpanded: 'true' });
  return [...top, line, el('div', CARD_CLASS, [close, rows(properties)], { hidden: true })];
}

// Opens or closes the card of a block that folds. What's hidden maps nothing (sourceMap.ts, shown), so what lies
// in the frontmatter is marked on the line while the card is closed. The focus follows the button pressed.
export function foldProperties(block: HTMLElement, open: boolean): void {
  const line = block.querySelector<HTMLElement>(`:scope > .${LINE_CLASS}`)!;
  const card = block.querySelector<HTMLElement>(`:scope > .${CARD_CLASS}`)!;
  const close = card.querySelector<HTMLElement>(':scope > button')!;
  const [from, to] = open ? [line, close] : [close, line];
  const focused = block.ownerDocument.activeElement === from;
  line.hidden = open;
  card.hidden = !open;
  if (focused) to.focus({ preventScroll: true });
}
