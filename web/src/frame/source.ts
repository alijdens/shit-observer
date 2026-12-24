// Shows a doc as its markdown source: plain text, a line per row with its number, never parsed as markup.
// Each line's text maps one to one to the source, so selections,
// highlights and changes work as on the rendered doc, through the same SourceMap.
import type { FrameChange } from './messages';
import { SourceMap } from './sourceMap';

export const LINE_CLASS = 'source-line';

export interface SourceView {
  fragment: DocumentFragment;
  map: SourceMap;
  // Each change's removed source, shown as its own rows before the line it was in front of.
  removed: Map<string, Element>;
  // Digits of the last line's number, for the gutter's width.
  digits: number;
  rows: SourceRow[];
}

// A line's row, and the source it holds, its line break apart.
export interface SourceRow {
  node: Element;
  start: number;
  end: number;
}

interface Line {
  start: number;
  text: string;
}

function lines(source: string): Line[] {
  const out: Line[] = [];
  let start = 0;
  for (const l of source.split('\n')) {
    out.push({ start, text: l.endsWith('\r') ? l.slice(0, -1) : l });
    start += l.length + 1;
  }
  // The line break that ends the last line starts no line of its own.
  if (out.length > 1 && out[out.length - 1].text === '' && source.endsWith('\n')) out.pop();
  return out;
}

export function renderSource(source: string, changes: FrameChange[], doc: Document, removedClass: string): SourceView {
  const fragment = doc.createDocumentFragment();
  const map = new SourceMap(source);
  const removed = new Map<string, Element>();
  const ls = lines(source);
  // Removed passages in the order they come, each before the first line starting at or after it.
  const pending = changes.filter((c) => c.removed).sort((a, b) => a.start - b.start);
  let next = 0;
  const flush = (upTo: number) => {
    for (; next < pending.length && pending[next].start <= upTo; next++) {
      const c = pending[next];
      const box = doc.createElement('div');
      box.className = removedClass;
      box.textContent = c.removed.endsWith('\n') ? c.removed.slice(0, -1) : c.removed;
      fragment.append(box);
      removed.set(c.id, box);
    }
  };
  const rows: SourceRow[] = [];
  for (const l of ls) {
    flush(l.start);
    const row = doc.createElement('div');
    row.className = LINE_CLASS;
    const text = doc.createTextNode(l.text);
    map.addText(text, { start: l.start, end: l.start + l.text.length, segments: [{ at: 0, src: l.start, length: l.text.length }] });
    row.append(text);
    fragment.append(row);
    rows.push({ node: row, start: l.start, end: l.start + l.text.length });
  }
  flush(Infinity);
  map.index(fragment);
  return { fragment, map, removed, digits: String(ls.length).length, rows };
}
