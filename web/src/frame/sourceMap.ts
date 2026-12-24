// Maps the rendered doc to its markdown source and back, in UTF-16 code units as JavaScript strings
// count: selections become source ranges, and source ranges
// (threads, changes) become ranges of the rendered doc.

// A stretch of a text node's text that equals the source from src on.
export interface Segment {
  at: number;
  src: number;
  length: number;
}

// Where a rendered text node comes from. Offsets inside a segment map one to one; anywhere else they
// snap to the node's edges.
export interface TextSource {
  start: number;
  end: number;
  segments: Segment[];
}

// A block without inner positions, such as a Mermaid diagram or raw HTML: anything inside takes it whole.
export interface BlockSource {
  start: number;
  end: number;
  // The parts of it rendered elsewhere too, which the block doesn't stand for, in source order.
  elsewhere?: SourceRange[];
}

export interface SourceRange {
  start: number;
  end: number;
}

// Where source is rendered: the range from its first place to its last, and a range for each of its
// places, in document order, which leave out what's rendered between them and is other source. The blocks
// are those in it.
export interface RenderedRange {
  range: Range;
  ranges: Range[];
  blocks: Element[];
}

// A rendered unit, in document order: a mapped text node, or a block (not descended into).
type Unit = { node: Text; source: TextSource } | { node: Element; source: BlockSource; block: true };

function hasSource(u: Unit): boolean {
  return u.source.end > u.source.start;
}

// Whether u renders some of a range of source. Of what a block has rendered elsewhere, not the marks around it
// either, as between two items of a list.
function covers(u: Unit, start: number, end: number, source: string): boolean {
  if (u.source.start >= end || u.source.end <= start) return false;
  const elsewhere = 'block' in u ? (u.source.elsewhere ?? []).filter((e) => e.start < end && e.end > start) : [];
  if (elsewhere.length === 0) return true;
  let at = Math.max(start, u.source.start);
  let rest = '';
  for (const e of elsewhere) {
    rest += source.slice(at, Math.max(at, e.start));
    at = Math.max(at, e.end);
  }
  return /[\p{L}\p{N}]/u.test(rest + source.slice(at, Math.max(at, Math.min(end, u.source.end))));
}

function nodeLength(n: Node): number {
  return n.nodeType === Node.TEXT_NODE ? (n as Text).length : n.childNodes.length;
}

// A hidden view of a source range, such as a diagram's code while the drawn diagram shows, maps
// nothing: the shown one does.
function shown(u: Unit): boolean {
  const el = 'block' in u ? u.node : u.node.parentElement;
  return !el?.closest('[hidden]');
}

// Where each code unit of a node's value is in its source, which holds more: an escape's backslash, an
// entity's name, the indentation and quote marks of a continuation line.
export function valueOffsets(source: string, from: number, to: number, value: string): SourceRange[] {
  const out: SourceRange[] = [];
  let i = from;
  for (let j = 0; j < value.length; j++) {
    for (; i < to; i++) {
      const entity = source[i] === '&' ? /^&#?\w+;/.exec(source.slice(i, i + 40))?.[0] : undefined;
      if (entity && !value.startsWith(entity, j)) {
        out.push({ start: i, end: i + entity.length });
        // An entity of two code units, both of which it is.
        if (value.codePointAt(j)! > 0xffff) {
          out.push({ start: i, end: i + entity.length });
          j++;
        }
        i += entity.length;
        break;
      }
      if (source[i] === value[j] || (value[j] === ' ' && source[i] === '\n')) {
        out.push({ start: i, end: i + 1 });
        i++;
        break;
      }
    }
    if (out.length <= j) out.push({ start: to, end: to });
  }
  return out;
}

export class SourceMap {
  private readonly texts = new WeakMap<Node, TextSource>();
  private readonly blocks = new WeakMap<Node, BlockSource>();
  private units: Unit[] = [];
  private ordered = true;

  constructor(readonly source: string) {}

  addText(node: Text, source: TextSource): void {
    this.texts.set(node, source);
  }

  addBlock(node: Element, source: BlockSource): void {
    this.blocks.set(node, source);
  }

  // Whether node is text of the doc, rather than of a control or of a block taken whole.
  isText(node: Node): boolean {
    return this.texts.has(node);
  }

  // Whether the doc is rendered in the order of its source. It isn't when text is moved, as a footnote is to
  // the doc's end from between two paragraphs.
  get inOrder(): boolean {
    return this.ordered;
  }

  // Collects the mapped units under root, in document order; called once root holds the rendered doc.
  index(root: Node): void {
    const units: Unit[] = [];
    const walk = (n: Node) => {
      const block = this.blocks.get(n);
      if (block) {
        units.push({ node: n as Element, source: block, block: true });
        return;
      }
      const text = this.texts.get(n);
      if (text) units.push({ node: n as Text, source: text });
      for (let c = n.firstChild; c; c = c.nextSibling) walk(c);
    };
    walk(root);
    this.units = units;
    const sourced = units.filter(hasSource);
    this.ordered = sourced.every((u, i) => i === 0 || sourced[i - 1].source.start <= u.source.start);
  }

  // The source range a rendered range covers, or undefined when it covers no source. One that runs into text
  // moved from elsewhere in the source, or out of it, covers what's on the side it was started from, its end
  // when backward: the source from one side to the other holds text it doesn't cover.
  toSource(range: AbstractRange, backward = false): SourceRange | undefined {
    if (!this.ordered) return this.toSourceMoved(range, backward);
    const start = this.point(range.startContainer, range.startOffset, 'start');
    const end = this.point(range.endContainer, range.endOffset, 'end');
    if (start === undefined || end === undefined || start >= end) return undefined;
    return { start, end };
  }

  private toSourceMoved(range: AbstractRange, backward: boolean): SourceRange | undefined {
    const { startContainer, startOffset, endContainer, endOffset } = range;
    const r = startContainer.ownerDocument!.createRange();
    r.setStart(startContainer, startOffset);
    r.setEnd(endContainer, endOffset);
    // Not a text it only touches the edge of, as a triple click does the next paragraph's.
    const covered = this.stretches().map((us) =>
      us.filter(
        ({ node }) =>
          r.intersectsNode(node) && !(node === startContainer && startOffset === nodeLength(node)) && !(node === endContainer && endOffset === 0),
      ),
    );
    const kept = backward ? covered.findLast((us) => us.length > 0) : covered.find((us) => us.length > 0);
    if (!kept) return undefined;
    const [first, last] = [kept[0], kept[kept.length - 1]];
    const start = first.node.contains(startContainer) ? this.point(startContainer, startOffset, 'start')! : first.source.start;
    const end = last.node.contains(endContainer) ? this.point(endContainer, endOffset, 'end')! : last.source.end;
    return start < end ? { start, end } : undefined;
  }

  // The shown units, split where the document goes into moved text, out of it, or, within it, back in the
  // source or past source rendered elsewhere. Moved text is what comes before, in the source, something
  // rendered above it.
  private stretches(): Unit[][] {
    const out: Unit[][] = [];
    let furthest = -1;
    let last = -1;
    let wasMoved = false;
    const units = this.units.filter((u) => hasSource(u) && shown(u));
    for (const u of units) {
      const { start } = u.source;
      const moved = start < furthest;
      const skips = () => units.some((v) => last < v.source.start && v.source.start < start);
      if (out.length === 0 || start < last || moved !== wasMoved || (moved && skips())) out.push([]);
      out[out.length - 1].push(u);
      furthest = Math.max(furthest, start);
      last = start;
      wasMoved = moved;
    }
    return out;
  }

  // Where the source range is rendered, or undefined when nothing rendered covers it.
  toRange(start: number, end: number, doc: Document): RenderedRange | undefined {
    const renders = (u: Unit) => shown(u) && covers(u, start, end, this.source);
    const hit = this.units.filter(renders);
    if (hit.length === 0) return undefined;
    const range = this.span(hit, start, end, doc);
    const blocks = hit.filter((u) => 'block' in u).map((u) => u.node);
    if (this.ordered) return { range, ranges: [range], blocks };
    const runs: Unit[][] = [];
    let open = false;
    for (const u of this.units) {
      if (renders(u)) {
        if (!open) runs.push([]);
        runs[runs.length - 1].push(u);
        open = true;
      } else if (hasSource(u) && shown(u)) open = false;
    }
    return { range, ranges: runs.map((run) => this.span(run, start, end, doc)), blocks };
  }

  // The range from the first of units to the last, within the source range.
  private span(units: Unit[], start: number, end: number, doc: Document): Range {
    const range = doc.createRange();
    const first = units[0];
    const last = units[units.length - 1];
    if ('block' in first) range.setStartBefore(first.node);
    else range.setStart(first.node, fromSource(first.source, Math.max(start, first.source.start), 'start', first.node.length));
    if ('block' in last) range.setEndAfter(last.node);
    else range.setEnd(last.node, fromSource(last.source, Math.min(end, last.source.end), 'end', last.node.length));
    return range;
  }

  // Where a point of the source is: the rendered character the first shown unit, in the source, holding it
  // or starting after it begins with, so a point between blocks is at the block that starts there, or else
  // the last unit's last character, at the doc's end. A block unit takes it whole, as its blocks. start and
  // end are the unit's source. Undefined when nothing rendered maps.
  toPoint(at: number, doc: Document): (RenderedRange & SourceRange) | undefined {
    const units = this.units.filter((u) => shown(u) && hasSource(u) && nodeLength(u.node) > 0);
    // Stable, so what's rendered twice is at its first place.
    if (!this.ordered) units.sort((a, b) => a.source.start - b.source.start);
    const elsewhere = (u: Unit) => 'block' in u && u.source.elsewhere?.some((e) => e.start <= at && at < e.end);
    const u = units.find((u) => u.source.end > at && !elsewhere(u)) ?? units.at(-1);
    if (!u) return undefined;
    const { start, end } = u.source;
    const range = doc.createRange();
    if ('block' in u) {
      range.selectNode(u.node);
      return { range, ranges: [range], blocks: [u.node], start, end };
    }
    const offset = Math.min(Math.max(at, u.source.start), u.source.end - 1);
    const i = Math.min(fromSource(u.source, offset, 'start', u.node.length), u.node.length - 1);
    range.setStart(u.node, i);
    range.setEnd(u.node, i + 1);
    return { range, ranges: [range], blocks: [], start, end };
  }

  // Where text put at a point of the source goes in the rendered doc: in the first shown text holding it or
  // ending there, of those within, when given.
  textPoint(at: number, within?: SourceRange): { node: Text; offset: number } | undefined {
    for (const u of this.textsIn(within)) {
      const { start, end, segments } = u.source;
      if (at < start || at > end) continue;
      const s = segments.find((s) => at >= s.src && at <= s.src + s.length);
      if (s) return { node: u.node, offset: s.at + at - s.src };
      // Text with an entity or an escape has no segments.
      const offsets = valueOffsets(this.source, start, end, u.node.data);
      // Nor does text in other words than its source, as a date, which takes it at either end.
      const last = offsets[u.node.data.trimEnd().length - 1];
      if (last && last.start === last.end) return { node: u.node, offset: at <= start ? 0 : u.node.length };
      const offset = offsets.findIndex((o) => o.start >= at);
      return { node: u.node, offset: offset < 0 ? u.node.length : offset };
    }
    return undefined;
  }

  // The shown texts within, in document order.
  textsIn(within?: SourceRange): { node: Text; source: TextSource }[] {
    return this.units.flatMap((u) => ('block' in u || !shown(u) || (within && (u.source.start < within.start || u.source.end > within.end)) ? [] : [u]));
  }

  // Splits a mapped text node at offset, the source there being at, and returns the node of what follows,
  // mapped as it was.
  split(node: Text, offset: number, at: number): Text {
    const source = this.texts.get(node)!;
    const length = node.length;
    const tail = node.splitText(offset);
    const part = (from: number, to: number): Segment[] =>
      source.segments.flatMap((s) => {
        const a = Math.max(s.at, from);
        const b = Math.min(s.at + s.length, to);
        return a < b ? [{ at: a - from, src: s.src + a - s.at, length: b - a }] : [];
      });
    const [before, after] = [part(0, offset), part(offset, length)];
    const last = before.at(-1);
    const head: TextSource = { start: source.start, end: last ? last.src + last.length : at, segments: before };
    const rest: TextSource = { start: after[0]?.src ?? at, end: source.end, segments: after };
    this.texts.set(node, head);
    this.texts.set(tail, rest);
    const i = this.units.findIndex((u) => u.node === node);
    this.units.splice(i, 1, { node, source: head }, { node: tail, source: rest });
    return tail;
  }

  // The source offset of a point of the rendered doc, as a range starting there gives it.
  offsetAt(container: Node, offset: number): number | undefined {
    return this.point(container, offset, 'start');
  }

  // The source offset of a boundary point.
  private point(container: Node, offset: number, side: 'start' | 'end'): number | undefined {
    let block: BlockSource | undefined;
    for (let n: Node | null = container; n; n = n.parentNode) block = this.blocks.get(n) ?? block;
    if (block) return side === 'start' ? block.start : block.end;
    const text = this.texts.get(container);
    if (text) return toSource(text, offset, side);
    // Between nodes, or in text that comes from no source (the line breaks between blocks): the
    // nearest mapped unit on the selection's side.
    const at = container.ownerDocument!.createRange();
    at.setStart(container, offset);
    if (side === 'start') {
      const u = this.units.find((u) => at.comparePoint(u.node, 0) >= 0 && shown(u));
      return u && u.source.start;
    }
    const u = this.units.findLast((u) => at.comparePoint(u.node, nodeLength(u.node)) <= 0 && shown(u));
    return u && u.source.end;
  }
}

function toSource(text: TextSource, offset: number, side: 'start' | 'end'): number {
  for (const s of text.segments) if (offset >= s.at && offset <= s.at + s.length) return s.src + offset - s.at;
  return side === 'start' ? text.start : text.end;
}

function fromSource(text: TextSource, offset: number, side: 'start' | 'end', length: number): number {
  for (const s of text.segments) if (offset >= s.src && offset <= s.src + s.length) return s.at + offset - s.src;
  return side === 'start' ? 0 : length;
}
