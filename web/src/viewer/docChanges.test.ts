// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { diffDocs } from './diff';
import { docChanges } from './docChanges';

const doc = (yaml: string, body = '\nText.\n') => `---\n${yaml}\n---\n${body}`;

// Each change as the lines it holds and those it replaced, with what it marks and removed of the properties: a
// removal as its part, what it read, and the newer source from where it goes.
function changes(older: string, newer: string) {
  return docChanges(older, newer).map((c) => ({
    lines: newer.slice(c.start, c.end),
    removed: c.removed,
    ...(c.properties && {
      marks: c.properties.flatMap((p) => p.marks.map((m) => newer.slice(m.start, m.end))),
      gone: c.properties.flatMap((p) => p.removed.map((r) => [r.part, r.key === undefined ? r.text : `${r.key}=${r.text}`, `${r.after ? 'after ' : ''}${/^[^\n]*/.exec(newer.slice(r.at))![0]}`])),
    }),
  }));
}

describe('docChanges', () => {
  it.each([
    ['quotes', 'title: "Rate limits"\nv: a', "title: 'Rate limits'\nv: a"],
    ['quotes dropped around an escape', 'title: "a \\"b\\""', "title: a \"b\""],
    ['indentation', 'links:\n  rfc: a\n  doc: b', 'links:\n    rfc: a\n    doc: b'],
    ['a list in another style', 'tags: [a, b]', 'tags:\n  - a\n  - b'],
    ['a text wrapped anew', 'title: one two\n  three', 'title: one\n  two three'],
    ['blank lines and spaces', 'a: x\nb: y', 'a:   x\n\nb: y'],
    ['keys on one line', '{a: x, b: y}', '{a: "x",  b: y}'],
  ])('finds nothing in %s', (_, older, newer) => {
    expect(docChanges(doc(older), doc(newer))).toEqual([]);
  });

  it.each([
    ['a value', 'a: x\nb: old\nc: z', 'a: x\nb: new\nc: z', { lines: 'b: new\n', removed: 'b: old\n', marks: ['new'], gone: [['value', 'old', 'b: new']] }],
    ['a value of another type', 'a: 3', 'a: "3"', { lines: 'a: "3"\n', removed: 'a: 3\n', marks: ['3'], gone: [['value', '3', 'a: "3"']] }],
    ['a value filled in', 'a:', 'a: x', { lines: 'a: x\n', removed: 'a:\n', marks: ['x'], gone: [] }],
    ['a value emptied', 'a: x', 'a: ""', { lines: 'a: ""\n', removed: 'a: x\n', marks: [], gone: [['value', 'x', 'a: ""']] }],
    ['a list in place of a text', 'a: x', 'a: [y, z]', { lines: 'a: [y, z]\n', removed: 'a: x\n', marks: ['y, z'], gone: [['value', 'x', 'a: [y, z]']] }],
    ['a key added', 'a: x', 'a: x\nb: [y]', { lines: 'b: [y]\n', removed: '', marks: ['b: [y'], gone: [] }],
    ['a key removed', 'a: x\nb: [y, w]\nc: z', 'a: x\nc: z', { lines: '', removed: 'b: [y, w]\n', marks: [], gone: [['row', 'b=y, w', 'c: z']] }],
    ['the last key removed', 'a: x\nb:', 'a: x', { lines: '', removed: 'b:\n', marks: [], gone: [['row', 'b=', 'after a: x']] }],
    ['a key renamed', 'a: x\nb: y', 'a: x\nc: y', { lines: 'c: y\n', removed: 'b: y\n', marks: ['c: y'], gone: [['row', 'b=y', 'c: y']] }],
    ['a key of a group', 'g:\n  a: x\n  b: y\n  c: z', 'g:\n  a: w\n  b: y', { lines: '  a: w\n  b: y\n', removed: '  a: x\n  b: y\n  c: z\n', marks: ['w'], gone: [['value', 'x', 'a: w'], ['row', 'c=z', 'after b: y']] }],
    ['an item in place of another', 'a: [x, y, z]', 'a: [x, w, z]', { lines: 'a: [x, w, z]\n', removed: 'a: [x, y, z]\n', marks: ['w'], gone: [['item', 'y', 'w, z]']] }],
    ['an item added', 'a:\n  - x\n  - y', 'a:\n  - x\n  - w\n  - y', { lines: '  - w\n', removed: '', marks: ['w'], gone: [] }],
    ['the last item removed', 'a:\n  - x\n  - y', 'a:\n  - x', { lines: '', removed: '  - y\n', marks: [], gone: [['item', 'y', 'after x']] }],
    ['a value of keys on one line', '{a: x, b: y}', '{a: w, b: y}', { lines: '{a: w, b: y}\n', removed: '{a: x, b: y}\n', marks: ['w'], gone: [['value', 'x', 'a: w, b: y}']] }],
    ['a value of an item that is a group', 'a:\n  - b: x\n    c: y', 'a:\n  - b: x\n    c: w', { lines: '    c: w\n', removed: '    c: y\n', marks: ['w'], gone: [['value', 'y', 'c: w']] }],
    ['an empty item added, which only the lines show', 'a:\n  - x', 'a:\n  - x\n  -', { lines: '  -\n', removed: '' }],
    ['an empty item removed', 'a:\n  - x\n  -', 'a:\n  - x', { lines: '', removed: '  -\n', marks: [], gone: [['item', '', 'after x']] }],
    ['a comment beside a value, with nothing of the properties to show', 'a: x\nb: y', 'a: x # new\nb: y', { lines: 'a: x # new\n', removed: 'a: x\n', marks: [], gone: [] }],
    ['a comment, which only the lines show', 'a: x\n# old\nb: y', 'a: x\n# new\nb: y', { lines: '# new\n', removed: '# old\n' }],
  ])('finds %s', (_, older, newer, want) => {
    expect(changes(doc(older), doc(newer))).toEqual([want]);
  });

  it('counts changed lines next to each other as one change, and others apart, a value only quoted anew between them left out', () => {
    expect(changes(doc('a: 1\nb: 2\nc: "x"\nd: 4'), doc('a: 5\nb: 6\nc: x\nd: 7')).map((c) => c.lines)).toEqual(['a: 5\nb: 6\n', 'd: 7\n']);
  });

  it('goes on into the body, its offsets in the whole doc', () => {
    expect(changes(doc('a: x', '\nOld.\n'), doc('a: y\nb: z', '\nNew.\n')).map((c) => [c.lines, c.removed])).toEqual([
      ['a: y\nb: z\n', 'a: x\n'],
      ['New.\n', 'Old.\n'],
    ]);
  });

  it.each([
    ['added', 'Text.\n', doc('a: x')],
    ['removed', doc('a: x'), 'Text.\n'],
    ['that can’t be read', doc('a: [x'), doc('a: x')],
  ])('compares frontmatter %s by its lines', (_, older, newer) => {
    expect(docChanges(older, newer)).toEqual(diffDocs(older, newer));
  });
});
