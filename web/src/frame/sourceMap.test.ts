import { beforeEach, describe, expect, it } from 'vitest';

import { renderMarkdown } from './render';
import { SourceMap } from './sourceMap';

// Footnotes render at the doc's end, in the order they're referenced, wherever the source defines them. The
// renderer adds a space to a footnote's last text, which then maps whole: the text before it maps exactly.
const source = [
  'Alpha claims.[^a]',
  '',
  '[^a]: Note *one* here.',
  '',
  'Bravo follows.',
  '',
  'Charlie closes.[^b]',
  '',
  '[^b]: Note *two* here.',
  '',
].join('\n');

let root: HTMLElement;
let map: SourceMap;

beforeEach(() => {
  root = document.createElement('article');
  document.body.replaceChildren(root);
  const r = renderMarkdown(source, document);
  root.append(r.fragment);
  map = r.map;
});

// The place just before text, in the text node holding it.
function before(text: string): [Text, number] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const i = (n as Text).data.indexOf(text);
    if (i >= 0) return [n as Text, i];
  }
  throw new Error(`no text ${JSON.stringify(text)}`);
}

function quote(from: [Node, number], to: [Node, number], backward?: boolean, by = map): string | undefined {
  const r = document.createRange();
  r.setStart(...from);
  r.setEnd(...to);
  const s = by.toSource(r, backward);
  return s && by.source.slice(s.start, s.end);
}

// What the ranges of the source from one text to the end of another hold.
function marked(from: string, to: string): string[] {
  const ranges = map.toRange(source.indexOf(from), source.indexOf(to) + to.length, document)!.ranges;
  return ranges.map((r) => r.toString().trim());
}

describe('a doc rendered out of source order', () => {
  it('marks a passage and the footnote defined after it, and nothing rendered between them', () => {
    expect(map.inOrder).toBe(false);
    const ranges = marked('claims', 'here.');
    expect(ranges).toHaveLength(2);
    expect(ranges[0]).toMatch(/^claims\./);
    expect(ranges[1]).toBe('Note one here.');
  });

  it('marks a passage around a footnote’s definition in one range, and the footnote in another', () => {
    const ranges = marked('claims', 'Bravo');
    expect(ranges).toHaveLength(2);
    expect(ranges[0]).toMatch(/^claims\.[^]*Bravo$/);
    expect(ranges[1]).toBe('Note one here.');
  });

  it('gives the span over all of it too', () => {
    const start = source.indexOf('claims');
    const { range } = map.toRange(start, source.indexOf('one') + 'one'.length, document)!;
    expect(range.toString()).toMatch(/^claims[^]*Bravo follows\.[^]*Note one/);
  });

  it('keeps the part of a selection on the side it was started from', () => {
    const [from, to] = [before('closes'), before('ne')];
    expect(quote(from, to)).toBe('closes.');
    expect(quote(from, to, true)).toBe('Note *o');
  });

  it('keeps a selection that starts or ends at the very edge whole', () => {
    const [last] = before('Charlie closes.');
    const [note] = before('Note ');
    expect(quote([last, 'Charlie '.length], [note, 0], true)).toBe('closes.');
    expect(quote([last, last.length], [note, 4])).toBe('Note');
  });

  it.each(['', '\nDelta ends.\n'])('keeps a selection off the source between two footnotes, which renders above them, before %j', (rest) => {
    const { fragment, map } = renderMarkdown(source + rest, document);
    root.replaceChildren(fragment);
    const [from, to] = [before('ne'), before('wo')];
    expect(quote(from, to, false, map)).toBe('ne* here.');
    expect(quote(from, to, true, map)).toBe('Note *t');
  });

  it('keeps a selection over two footnotes defined next to each other whole', () => {
    const md = 'Alpha.[^a] Bravo.[^b]\n\n[^a]: Note *one* here.\n\n[^b]: Note *two* here.\n\nCharlie.\n';
    const { fragment, map } = renderMarkdown(md, document);
    root.replaceChildren(fragment);
    expect(quote(before('ne'), before('wo'), false, map)).toBe('ne* here.\n\n[^b]: Note *t');
  });

  it('keeps a selection to one of two footnotes rendered in the other order than they are defined', () => {
    const md = 'Alpha.[^b] Bravo.[^a]\n\n[^a]: Note *one* here.\n\n[^b]: Note *two* here.\n\nCharlie.\n';
    const { fragment, map } = renderMarkdown(md, document);
    root.replaceChildren(fragment);
    const r = document.createRange();
    r.setStart(...before('wo'));
    r.setEnd(...before('ne'));
    const quotes = [false, true].map((backward) => map.toSource(r, backward)).map((s) => s && md.slice(s.start, s.end));
    expect(quotes).toEqual(['wo* here.', 'Note *o']);
  });

  it('maps a selection past a footnote’s definition as one passage', () => {
    expect(quote(before('claims'), before('follows'))).toBe('claims.[^a]\n\n[^a]: Note *one* here.\n\nBravo ');
  });

  it('puts a point in a footnote’s definition there, and one at the end of the source at its last text', () => {
    const point = (at: number) => {
      const { range } = map.toPoint(at, document)!;
      return [(range.startContainer as Text).data.trim(), range.toString()];
    };
    expect(point(source.indexOf('ne*'))).toEqual(['one', 'n']);
    expect(point(source.indexOf('[^a]:'))).toEqual(['Note', 'N']);
    expect(point(source.indexOf('Bravo'))).toEqual(['Bravo follows.', 'B']);
    expect(point(source.length)[0]).toBe('here.');
  });
});

describe('source rendered in two places', () => {
  // The source "one two", rendered "two", "one", "two".
  beforeEach(() => {
    root.replaceChildren();
    map = new SourceMap('one two');
    for (const [text, src] of [
      ['two', 4],
      ['one', 0],
      ['two', 4],
    ] as const) {
      const p = document.createElement('p');
      const node = document.createTextNode(text);
      map.addText(node, { start: src, end: src + 3, segments: [{ at: 0, src, length: 3 }] });
      p.append(node);
      root.append(p);
    }
    map.index(root);
  });

  const where = (r: Range) => Array.from(root.children).indexOf(r.startContainer.parentElement!);

  it('is marked in both, not between them, and a hidden one doesn’t part its neighbours', () => {
    const ranges = map.toRange(4, 7, document)!.ranges;
    expect(ranges.map((r) => [where(r), r.toString()])).toEqual([
      [0, 'two'],
      [2, 'two'],
    ]);
    root.children[1].setAttribute('hidden', '');
    expect(map.toRange(4, 7, document)!.ranges).toHaveLength(1);
  });

  it('is marked as one passage across text without source', () => {
    const [one, two] = [root.children[1].firstChild as Text, root.children[2].firstChild as Text];
    map.addText(one, { start: 0, end: 0, segments: [] });
    const three = root.appendChild(document.createElement('p')).appendChild(document.createTextNode('one'));
    map.addText(three, { start: 0, end: 3, segments: [{ at: 0, src: 0, length: 3 }] });
    map.index(root);
    expect(map.inOrder).toBe(false);
    const ranges = map.toRange(4, 7, document)!.ranges;
    expect(ranges.map((r) => [where(r), r.endContainer])).toEqual([[0, two]]);
  });

  it('has a point at the first', () => {
    expect(where(map.toPoint(5, document)!.range)).toBe(0);
    expect(where(map.toPoint(1, document)!.range)).toBe(1);
  });
});
