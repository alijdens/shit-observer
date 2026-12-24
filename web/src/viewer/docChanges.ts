// What changed in a doc between two of its versions, as Show changes steps through it:
// its lines (diff.ts), but for the frontmatter, compared by the properties it
// reads as, so that one written anew with the same keys and values changed nothing.
import { Lexer } from 'yaml';

import { topLevel, type SourceRange } from '../editor/blockAt';
import type { PropertyChange, RemovedProperty } from '../frame/messages';
import { readProperties, type Property, type PropertyValue } from '../frame/properties';
import { alignDocs, diffDocs, matches, type DocChange } from './diff';

export interface ChangedProperty extends PropertyChange {
  // Where the text removed was, as the start of a line of the newer source.
  point: number;
}

interface Frontmatter extends SourceRange {
  properties: Property[];
}

type ListValue = Extract<PropertyValue, { kind: 'list' }>;

function frontmatterOf(source: string): Frontmatter | undefined {
  if (!source.startsWith('---')) return undefined;
  const node = topLevel(source)[0];
  if (node?.type !== 'yaml') return undefined;
  const at = { start: node.position!.start.offset!, end: node.position!.end.offset! };
  const properties = readProperties(source, at);
  return properties && { ...at, properties };
}

// Only in a value that isn't a block do line breaks and indentation read as spaces.
function reads(v: PropertyValue): string {
  switch (v.kind) {
    case 'empty':
      return '';
    case 'list':
      return v.items.map(reads).join(', ');
    case 'map':
      return v.properties.map((p) => `${p.key.text}: ${reads(p.value)}`).join(', ');
    case 'block':
      return v.text;
    default:
      return v.text.replace(/\s+/g, ' ');
  }
}

// Equal for values that look alike, however they're quoted or laid out.
function look(v: PropertyValue): unknown {
  switch (v.kind) {
    case 'empty':
      return null;
    case 'list':
      return v.items.map(look);
    case 'map':
      return { rows: v.properties.map((p) => [p.key.text, look(p.value)]) };
    default:
      return `${v.kind === 'block' ? 'text' : v.kind} ${reads(v)}`;
  }
}

const lookKey = (v: PropertyValue) => JSON.stringify(look(v));

function rowSpan(p: Property): SourceRange {
  const { start, end } = p.key.source;
  return { start, end: Math.max(end, spanOf(p.value)?.end ?? 0) };
}

// Undefined where nothing is written.
function spanOf(v: PropertyValue): SourceRange | undefined {
  if (v.kind !== 'list' && v.kind !== 'map') return v.source;
  const spans = v.kind === 'map' ? v.properties.map(rowSpan) : v.items.flatMap((i) => spanOf(i) ?? []);
  return spans.length > 0 ? { start: spans[0].start, end: spans[spans.length - 1].end } : undefined;
}

// Goes through what a and b keep, as pairs, and what lies between, in order: a's from i to ki, and b's from j to kj.
function walk(a: string[], b: string[], pair: (i: number, j: number) => void, gap: (i: number, ki: number, j: number, kj: number) => void): void {
  let i = 0;
  let j = 0;
  for (const [ki, kj] of matches(a, b) ?? []) {
    if (ki > i || kj > j) gap(i, ki, j, kj);
    pair(ki, kj);
    i = ki + 1;
    j = kj + 1;
  }
  if (a.length > i || b.length > j) gap(i, a.length, j, b.length);
}

const keysOf = (ps: Property[]) => ps.map((p) => p.key.text);

class Comparison {
  constructor(private readonly newer: string) {}

  private lineStart(at: number): number {
    return this.newer.lastIndexOf('\n', at - 1) + 1;
  }

  private nextLine(at: number): number {
    const br = this.newer.indexOf('\n', at);
    return br < 0 ? this.newer.length : br + 1;
  }

  // Where what was between the newer ones before j and j itself goes: before j, or after the last.
  private place(j: number, starts: number[], end: () => number): { where: Pick<RemovedProperty, 'at' | 'after'>; point: number } {
    if (j < starts.length) return { where: { at: starts[j] }, point: this.lineStart(starts[j]) };
    return { where: { at: starts[j - 1], after: true }, point: this.nextLine(end()) };
  }

  rowGap(gone: Property[], newer: Property[], j: number, kj: number): ChangedProperty {
    const { where, point } = this.place(j, newer.map((p) => p.key.source.start), () => rowSpan(newer[newer.length - 1]).end);
    return {
      marks: newer.slice(j, kj).map(rowSpan),
      removed: gone.map((p) => ({ part: 'row', ...where, key: p.key.text, text: reads(p.value) })),
      point,
    };
  }

  properties(older: Property[], newer: Property[]): ChangedProperty[] {
    const out: ChangedProperty[] = [];
    walk(
      keysOf(older),
      keysOf(newer),
      (i, j) => out.push(...this.property(older[i], newer[j])),
      (i, ki, j, kj) => out.push(this.rowGap(older.slice(i, ki), newer, j, kj)),
    );
    return out;
  }

  property(older: Property, newer: Property): ChangedProperty[] {
    return this.value(older.value, newer.value, 'value', newer.key.source.start);
  }

  private value(older: PropertyValue, newer: PropertyValue, part: 'value' | 'item', at: number): ChangedProperty[] {
    if (lookKey(older) === lookKey(newer)) return [];
    if (older.kind === 'map' && newer.kind === 'map') return this.properties(older.properties, newer.properties);
    if (older.kind === 'list' && newer.kind === 'list') return this.items(older, newer);
    const span = newer.kind === 'empty' ? undefined : spanOf(newer);
    const text = reads(older);
    if (!span && !text) return [];
    return [{ marks: span ? [span] : [], removed: text ? [{ part, at, text }] : [], point: this.lineStart(at) }];
  }

  private items(older: ListValue, newer: ListValue): ChangedProperty[] {
    const out: ChangedProperty[] = [];
    walk(
      older.items.map(lookKey),
      newer.items.map(lookKey),
      () => {},
      (i, ki, j, kj) => {
        // As many as there were took their places.
        if (ki - i === kj - j) {
          for (let k = 0; k < kj - j; k++) out.push(...this.value(older.items[i + k], newer.items[j + k], 'item', newer.starts[j + k]));
          return;
        }
        const last = newer.items.length - 1;
        const { where, point } = this.place(j, newer.starts, () => spanOf(newer.items[last])?.end ?? newer.starts[last]);
        const marks = newer.items.slice(j, kj).flatMap((v) => spanOf(v) ?? []);
        const removed = older.items.slice(i, ki).map((v): RemovedProperty => ({ part: 'item', ...where, text: reads(v) }));
        // Items added with nothing written have no place to mark.
        if (marks.length > 0 || removed.length > 0) out.push({ marks, removed, point });
      },
    );
    return out;
  }
}

// What changed of the frontmatter's properties, in the newer source's order; undefined unless both have some.
export function changedProperties(older: string, newer: string): ChangedProperty[] | undefined {
  const a = frontmatterOf(older);
  const b = a && frontmatterOf(newer);
  return b && new Comparison(newer).properties(a.properties, b.properties);
}

function commentsOf(yaml: string): string {
  const tokens = [...new Lexer().lex(yaml)];
  // A scalar's text comes after a mark of its own.
  return tokens.filter((t, i) => t.startsWith('#') && tokens[i - 1] !== '\x1f').join('\n');
}

// Whether the lines hold no key or value: only comments, and list marks with nothing after them.
const holdsNone = (yaml: string) => yaml.split('\n').every((l) => /^[\s-]*(#.*)?$/.test(l));

// The lines between the fences, and where each key's start, with what follows it up to the next; those before the
// first aren't any key's. No starts when keys share a line.
function linesOf(source: string, f: Frontmatter): SourceRange & { starts?: number[] } {
  const lineStart = (at: number) => source.lastIndexOf('\n', at - 1) + 1;
  const start = source.indexOf('\n', f.start) + 1;
  const end = lineStart(f.end);
  const starts = f.properties.map((p) => lineStart(p.key.source.start));
  return { start, end, ...(starts.every((s, i) => s >= start && (i === 0 || s > starts[i - 1])) && { starts: [...starts, end] }) };
}

function frontmatterChanges(older: string, a: Frontmatter, newer: string, b: Frontmatter): DocChange[] {
  const out: DocChange[] = [];
  // Lines next to each other changed are one change, as anywhere in the doc.
  const add = (c: DocChange) => {
    const last = out.at(-1);
    if (last?.end !== c.start) {
      out.push(c);
      return;
    }
    last.end = c.end;
    last.removed += c.removed;
    if (last.properties || c.properties) last.properties = [...(last.properties ?? []), ...(c.properties ?? [])];
  };
  // The lines that differ between two ranges, unless only the YAML's form does. Where no property shows the
  // change, as of a comment, they're all there is to show, but in the rendered doc they'd mark the unchanged
  // values they hold.
  const compare = (from: SourceRange, to: SourceRange, alike: boolean, properties: ChangedProperty[]) => {
    const was = older.slice(from.start, from.end);
    const is = newer.slice(to.start, to.end);
    if (was === is || (alike && commentsOf(was) === commentsOf(is))) return;
    const edits = alignDocs(was, is);
    const last = edits[edits.length - 1];
    const removed = was.slice(edits[0].from, last.to);
    const byLines = properties.length === 0 && holdsNone(removed) && holdsNone(is.slice(edits[0].start, last.end));
    add({
      start: to.start + edits[0].start,
      end: to.start + last.end,
      removed,
      ...(!byLines && { properties: properties.map(shown) }),
    });
  };
  const shown = ({ marks, removed }: ChangedProperty): PropertyChange => ({ marks, removed });
  const comparison = new Comparison(newer);
  const [from, to] = [linesOf(older, a), linesOf(newer, b)];
  const [was, is] = [from.starts, to.starts];
  if (!was || !is) {
    compare(from, to, lookKey({ kind: 'map', properties: a.properties }) === lookKey({ kind: 'map', properties: b.properties }), comparison.properties(a.properties, b.properties));
    return out;
  }
  compare({ start: from.start, end: was[0] }, { start: to.start, end: is[0] }, true, []);
  walk(
    keysOf(a.properties),
    keysOf(b.properties),
    (i, j) => {
      const [p, q] = [a.properties[i], b.properties[j]];
      compare({ start: was[i], end: was[i + 1] }, { start: is[j], end: is[j + 1] }, lookKey(p.value) === lookKey(q.value), comparison.property(p, q));
    },
    (i, ki, j, kj) =>
      add({ start: is[j], end: is[kj], removed: older.slice(was[i], was[ki]), properties: [shown(comparison.rowGap(a.properties.slice(i, ki), b.properties, j, kj))] }),
  );
  return out;
}

export function docChanges(older: string, newer: string): DocChange[] {
  const a = frontmatterOf(older);
  const b = a && frontmatterOf(newer);
  if (!b) return diffDocs(older, newer);
  const body = diffDocs(older.slice(a.end), newer.slice(b.end));
  return [...frontmatterChanges(older, a, newer, b), ...body.map((c) => ({ ...c, start: c.start + b.end, end: c.end + b.end }))];
}
