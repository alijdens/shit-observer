// @vitest-environment node
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { describe, expect, it } from 'vitest';

import { aroundText, blockAt, insertionAt, insertionBack, itemEndingAt, selectionStart, tappedAt, topRanges, type InsertionPoint } from './blockAt';

const doc = [
  '# Title',
  '',
  'A paragraph',
  'on two lines.',
  '',
  '- one',
  '  more of one',
  '',
  '  - nested',
  '    - deeper',
  '- two',
  '',
  '> quoted',
  '> - quoted item',
  '',
  '| a | b |',
  '|---|---|',
  '| 1 | 2 |',
  '',
  '```go',
  'func f() {}',
  '```',
  '',
  '```mermaid',
  'graph TD',
  '```',
  '',
  '---',
  '',
  '<div>raw</div>',
  '',
  'See[^1].',
  '',
  '[^1]: A footnote.',
  '',
].join('\n');

// The offset of the k-th character of needle in doc.
function at(needle: string, k = 0): number {
  const i = doc.indexOf(needle);
  if (i < 0) throw new Error(`no ${needle}`);
  return i + k;
}

function inserted(source: string, p: InsertionPoint, text: string): string {
  return source.slice(0, p.insertAt) + p.before + text + p.after + source.slice(p.insertAt);
}

const one = '- one\n  more of one\n\n  - nested\n    - deeper';

describe('blockAt', () => {
  it.each([
    ['a heading', at('Title'), 'heading', '# Title'],
    ['a heading marker', at('# Title'), 'heading', '# Title'],
    ['a paragraph', at('on two'), 'paragraph', 'A paragraph\non two lines.'],
    ['a paragraph at its first character', at('A paragraph'), 'paragraph', 'A paragraph\non two lines.'],
    ['a paragraph at its last character', at('lines.', 5), 'paragraph', 'A paragraph\non two lines.'],
    ['a list item with its nested lists', at('one'), 'list item', one],
    ['a list item at its marker', at('- one'), 'list item', one],
    ['a list item at a blank line inside it', at('of one\n', 7), 'list item', one],
    ['a nested item, indented as in the doc', at('nested'), 'list item', '  - nested\n    - deeper'],
    ['a nested item at its indentation', at('  - nested'), 'list item', '  - nested\n    - deeper'],
    ['a nested item at its last character', at('deeper', 5), 'list item', '    - deeper'],
    ['a list item after a nested list', at('- two', 2), 'list item', '- two'],
    ['a list item at the line break before the next item', at('deeper\n', 6), 'list item', one],
    ['a blockquote, markers included', at('quoted item'), 'quote', '> quoted\n> - quoted item'],
    ['a blockquote at its first marker', at('> quoted'), 'quote', '> quoted\n> - quoted item'],
    ['a table', at('| 1'), 'table', '| a | b |\n|---|---|\n| 1 | 2 |'],
    ['a table at its last character', at('2 |', 2), 'table', '| a | b |\n|---|---|\n| 1 | 2 |'],
    ['a code block', at('func'), 'code block', '```go\nfunc f() {}\n```'],
    ['a code block at its fence', at('```go'), 'code block', '```go\nfunc f() {}\n```'],
    ['a diagram', at('graph TD'), 'diagram', '```mermaid\ngraph TD\n```'],
    ['a rule', at('---\n\n<div>'), 'block', '---'],
    ['raw HTML', at('raw'), 'block', '<div>raw</div>'],
    ['a footnote', at('A footnote'), 'block', '[^1]: A footnote.'],
  ])('opens %s', (_, offset, kind, text) => {
    const b = blockAt(doc, offset);
    expect(b).toMatchObject({ kind, text });
    if (!('kind' in b)) return;
    expect(doc.slice(b.range.start, b.range.end)).toBe(text);
  });

  it("opens a loose list's blank line between items as the item before", () => {
    expect(blockAt('- a\n\n- b\n', 4)).toMatchObject({ kind: 'list item', text: '- a' });
  });

  it.each([
    ['the start of the doc', '\n\nFirst.\n', 0, 'New\n\nFirst.\n'],
    ['the start of the doc, one line above the first block', '\nFirst.\n', 0, 'New\n\nFirst.\n'],
    ['the start of an empty doc', '', 0, 'New'],
    ['the middle, a blank line between blocks', 'One.\n\nTwo.\n', 5, 'One.\n\nNew\n\nTwo.\n'],
    ['the middle, past a block before a line break', 'One.\n\nTwo.\n', 4, 'One.\n\nNew\n\nTwo.\n'],
    ['the middle, between blocks on adjacent lines', '# One\nTwo.\n', 5, '# One\n\nNew\n\nTwo.\n'],
    ['the end, after the last line break', 'One.\n', 5, 'One.\n\nNew\n'],
    ['the end of a doc without a last line break', 'One.', 4, 'One.\n\nNew'],
    ['the end, after a list', '- a\n- b\n', 8, '- a\n- b\n\nNew\n'],
  ])('gives an insertion point at %s', (_, source, offset, after) => {
    const p = blockAt(source, offset);
    expect(p).not.toHaveProperty('kind');
    expect(inserted(source, p as InsertionPoint, 'New')).toBe(after);
  });

  it('keeps a new block apart from the next one when the gap before it is wide', () => {
    const source = 'One.\n\n\n\nTwo.\n';
    expect(blockAt(source, 6)).toEqual({ insertAt: 4, before: '\n\n', after: '' });
  });

  it('reads a changed source again', () => {
    expect(blockAt('# A\n', 0)).toMatchObject({ kind: 'heading' });
    expect(blockAt('A\n', 0)).toMatchObject({ kind: 'paragraph' });
  });
});

describe('the frontmatter', () => {
  const yaml = '---\ntitle: x\ntags:\n- a\n---';
  const source = `${yaml}\n# T\n`;
  const inside = ['---', 'title', '- a', '---\n#'].map((s) => source.indexOf(s));

  it('is one block, its fences included, from any of its lines', () => {
    for (const offset of inside) expect(blockAt(source, offset)).toEqual({ kind: 'block', range: { start: 0, end: yaml.length }, text: yaml });
    expect(blockAt(source, source.indexOf('# T'))).toMatchObject({ kind: 'heading' });
  });

  it('takes no new text before it: the first point is right after it', () => {
    for (const offset of inside) {
      expect(inserted(source, insertionAt(source, offset, 'before'), 'New')).toBe(`${yaml}\n\nNew\n\n# T\n`);
    }
    expect(inserted(source, insertionBack(source, 0, false), 'New')).toBe(`${yaml}\n\nNew\n\n# T\n`);
  });

  it('is selected whole by a tap on one of its lines', () => {
    const start = source.indexOf('title');
    expect(tappedAt(source, { start, end: start + 'title: x'.length }, start)).toEqual({ start: 0, end: yaml.length });
  });

  it('is only that at the doc’s very start', () => {
    const later = `Intro.\n\n${source}`;
    expect(blockAt(later, later.indexOf('title'))).toMatchObject({ kind: 'paragraph' });
  });
});

describe('topRanges', () => {
  it('is each top-level block’s range, link definitions included', () => {
    const source = '# T\n\n- a\n  - b\n\n[x]: /y\n';
    expect(topRanges(source).map((r) => source.slice(r.start, r.end))).toEqual(['# T', '- a\n  - b', '[x]: /y']);
  });
});

describe('tappedAt', () => {
  const source = [
    '## A heading',
    '',
    'First one. Second',
    'runs on. Third.',
    '',
    '- an item. More.',
    '  - nested',
    '',
    '  ```js',
    '  a();',
    '',
    '  ```',
    '',
    '| head | cell. two |',
    '|------|-----------|',
    '',
    '```mermaid',
    'graph TD; A-->B',
    '```',
    '',
    '<div>raw</div>',
    '',
    '---',
    '',
  ].join('\n');
  // What a tap at the start of text, on its line, selects.
  const tapped = (text: string, on = text) => {
    const offset = source.indexOf(text);
    const lineStart = source.lastIndexOf('\n', source.indexOf(on) - 1) + 1;
    const lineEnd = source.indexOf('\n', lineStart);
    const r = tappedAt(source, { start: lineStart, end: lineEnd }, offset);
    return r && source.slice(r.start, r.end);
  };

  it('is the sentence at the point of a paragraph, heading, list item or table cell, without its marker', () => {
    expect(tapped('A heading')).toBe('A heading');
    expect(tapped('First')).toBe('First one.');
    // A sentence over two lines, from either.
    expect(tapped('Second')).toBe('Second\nruns on.');
    expect(tapped('runs')).toBe('Second\nruns on.');
    expect(tapped('More')).toBe('More.');
    expect(tapped('nested')).toBe('nested');
    expect(tapped('two |')).toBe('two');
    expect(tapped('head |')).toBe('head');
  });

  it('is the line’s first sentence for a tap on its marker', () => {
    expect(tapped('## A', '## A')).toBe('A heading');
    expect(tapped('- an', '- an')).toBe('an item.');
  });

  it('is a code block or a diagram whole, from any of its lines, inside a list item too', () => {
    const code = '```js\n  a();\n\n  ```';
    expect(tapped('a();')).toBe(code);
    expect(tapped('```js')).toBe(code);
    const blank = source.indexOf('a();\n') + 'a();\n'.length;
    expect(tappedAt(source, { start: blank, end: blank }, blank)).toEqual({ start: source.indexOf('```js'), end: source.indexOf('```js') + code.length });
    expect(tapped('graph')).toBe('```mermaid\ngraph TD; A-->B\n```');
  });

  it('is the line itself where it has none of those, and nothing on a blank line', () => {
    expect(tapped('<div>')).toBe('<div>raw</div>');
    expect(tapped('---\n', '---\n')).toBe('---');
    expect(tapped('|------')).toBe('|------|-----------|');
    const blank = source.indexOf('\n\n') + 1;
    expect(tappedAt(source, { start: blank, end: blank }, blank)).toBeUndefined();
  });
});

describe('selectionStart', () => {
  const source = 'One.\n\nTwo words.\n';
  const at = (s: string) => source.indexOf(s);
  it.each([
    ['where it starts', at('words'), source.length, at('words')],
    ['past the end of the block before', at('\n\nTwo'), at('words'), at('Two')],
    ['where it starts when it holds only blanks', at('\n\nTwo'), at('Two'), at('\n\nTwo')],
  ])('is %s', (_, start, end, want) => {
    expect(selectionStart(source, { start, end })).toBe(want);
  });
});

describe('insertionAt', () => {
  const source = '# One\n\nTwo.\n\n- a\n- b\n';
  it.each([
    ['before the first block, at its start', 0, 'before', 'New\n\n# One\n\nTwo.\n\n- a\n- b\n'],
    ['before a block, at its start', source.indexOf('Two'), 'before', '# One\n\nNew\n\nTwo.\n\n- a\n- b\n'],
    ['before a block, from inside it', source.indexOf('wo.'), 'before', '# One\n\nNew\n\nTwo.\n\n- a\n- b\n'],
    ['after a block, from inside it', source.indexOf('wo.'), 'after', '# One\n\nTwo.\n\nNew\n\n- a\n- b\n'],
    ['after the first block', 2, 'after', '# One\n\nNew\n\nTwo.\n\n- a\n- b\n'],
    ['before a list item, before its whole list', source.indexOf('b\n'), 'before', '# One\n\nTwo.\n\nNew\n\n- a\n- b\n'],
    ['at the end of the last block, after it', source.indexOf('b\n') + 1, 'before', '# One\n\nTwo.\n\n- a\n- b\n\nNew\n'],
    ['at the end of the doc', source.length, 'before', '# One\n\nTwo.\n\n- a\n- b\n\nNew\n'],
    ['in a blank line between blocks, either side', source.indexOf('\n\nTwo') + 1, 'after', '# One\n\nNew\n\nTwo.\n\n- a\n- b\n'],
  ] as const)('gives the point %s', (_, offset, side, after) => {
    expect(inserted(source, insertionAt(source, offset, side), 'New')).toBe(after);
  });

  it('keeps blocks on adjacent lines apart from the new one', () => {
    const tight = '# One\nTwo.\n';
    expect(inserted(tight, insertionAt(tight, tight.indexOf('Two'), 'before'), 'New')).toBe('# One\n\nNew\n\nTwo.\n');
    expect(inserted(tight, insertionAt(tight, 0, 'after'), 'New')).toBe('# One\n\nNew\n\nTwo.\n');
  });

  it('gives the start of an empty doc', () => {
    expect(insertionAt('', 0, 'before')).toEqual({ insertAt: 0, before: '', after: '' });
  });

  describe('after a list item', () => {
    // The source with the item the field adds after the item holding at, the field holding its marker
    // and then text.
    function added(source: string, at: string, text: string): { marker?: string; source: string } {
      const p = insertionAt(source, source.indexOf(at), 'after');
      const old = p.renumber?.old ?? '';
      const tail = p.renumber?.new ?? '';
      const field = (p.marker ?? '') + text;
      return { marker: p.marker, source: source.slice(0, p.insertAt) + p.before + field + p.after + tail + source.slice(p.insertAt + old.length) };
    }

    it.each([
      ['a bullet list', '- a\n- b\n', 'a', '- ', '- a\n- New\n- b\n'],
      ['a list of another bullet', '* a\n* b\n', 'a', '* ', '* a\n* New\n* b\n'],
      ['the last item, at the end of the list', '+ a\n+ b\n\nEnd.\n', 'b', '+ ', '+ a\n+ b\n+ New\n\nEnd.\n'],
      ['the last item of a doc without a last line break', '- a', 'a', '- ', '- a\n- New'],
      ['a loose list, with its blank line', '- a\n\n- b\n', 'a', '- ', '- a\n\n- New\n\n- b\n'],
      ['the last item of a loose list', '- a\n\n- b\n\nEnd.\n', 'b', '- ', '- a\n\n- b\n\n- New\n\nEnd.\n'],
      ['a tight list whose item holds a blank line, tight', '- a\n\n  more of a\n- b\n', 'more', '- ', '- a\n\n  more of a\n- New\n- b\n'],
      ['an item with nested lists, after them', '- a\n  - x\n    - y\n- b\n', 'a', '- ', '- a\n  - x\n    - y\n- New\n- b\n'],
      ['a nested item, in its list at its indent', '- a\n  - x\n  - y\n- b\n', 'x', '  - ', '- a\n  - x\n  - New\n  - y\n- b\n'],
      ['a nested list’s last item, before the next outer item', '- a\n  - x\n- b\n', 'x', '  - ', '- a\n  - x\n  - New\n- b\n'],
      ['a nested item followed by more of its outer item', '- a\n  - x\n\n  more of a\n', 'x', '  - ', '- a\n  - x\n  - New\n\n  more of a\n'],
      ['an item nested on its outer item’s line, at its column', '- - x\n  - y\n', 'x', '  - ', '- - x\n  - New\n  - y\n'],
      ['a nested ordered item', '- a\n  1. x\n  2. y\n', 'x', '  2. ', '- a\n  1. x\n  2. New\n  3. y\n'],
    ])('adds an item of %s', (_, source, at, marker, after) => {
      expect(added(source, at, 'New')).toEqual({ marker, source: after });
    });

    it.each([
      ['numbered in order', '1. a\n2. b\n3. c\n', 'a', '2. ', '1. a\n2. New\n3. b\n4. c\n'],
      ['numbered in order from another number', '7. a\n8. b\n', 'a', '8. ', '7. a\n8. New\n9. b\n'],
      ['with the ) delimiter', '1) a\n2) b\n', 'a', '2) ', '1) a\n2) New\n3) b\n'],
      ['loose', '1. a\n\n2. b\n', 'a', '2. ', '1. a\n\n2. New\n\n3. b\n'],
      ['whose numbers grow a digit', '9. a\n10. b\n', 'a', '10. ', '9. a\n10. New\n11. b\n'],
      ['written with leading zeros', '01. a\n02. b\n', 'a', '02. ', '01. a\n02. New\n03. b\n'],
      ['whose items hold nested lists', '1. a\n   - x\n2. b\n   1. y\n', 'a', '2. ', '1. a\n   - x\n2. New\n3. b\n   1. y\n'],
      ['after its last item', '1. a\n2. b\n', 'b', '3. ', '1. a\n2. b\n3. New\n'],
      ['numbered all 1.', '1. a\n1. b\n', 'a', '2. ', '1. a\n2. New\n1. b\n'],
      ['numbered with a gap', '1. a\n2. b\n4. c\n', 'a', '2. ', '1. a\n2. New\n2. b\n4. c\n'],
    ])('adds an item of an ordered list %s', (_, source, at, marker, after) => {
      expect(added(source, at, 'New')).toEqual({ marker, source: after });
    });

    // Each top-level block's type, and a list's items as the types of what each holds.
    function shape(source: string): (string | string[][])[] {
      const root = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
      return root.children.map((n) => (n.type === 'list' ? n.children.map((i) => i.children.map((c) => c.type)) : n.type));
    }

    it.each([
      ['a paragraph', '8. a\n9. b\n\n   more\n', '8. a\n9. New\n10. b\n\n    more\n', [[['paragraph'], ['paragraph'], ['paragraph', 'paragraph']]]],
      ['a tab-indented paragraph', '98. a\n99. b\n\n\tmore\n', '98. a\n99. New\n100. b\n\n     more\n', [[['paragraph'], ['paragraph'], ['paragraph', 'paragraph']]]],
      ['a nested list', '8. a\n9. b\n   - sub\n', '8. a\n9. New\n10. b\n    - sub\n', [[['paragraph'], ['paragraph'], ['paragraph', 'list']]]],
      [
        'a later item that doesn’t grow',
        '8. a\n9. b\n   more\n10. c\n    more\n',
        '8. a\n9. New\n10. b\n    more\n11. c\n    more\n',
        [[['paragraph'], ['paragraph'], ['paragraph'], ['paragraph']]],
      ],
    ])('keeps in its item what follows a number that grows a digit, with %s', (_, source, after, structure) => {
      const result = added(source, 'a', 'New').source;
      expect(result).toBe(after);
      expect(shape(result)).toEqual(structure);
    });

    it('covers an item whose number grows a digit to its end, and one that doesn’t to its number', () => {
      const source = '8. a\n9. b\n   more\n10. c\n    more\n';
      expect(insertionAt(source, source.indexOf('a'), 'after').renumber).toEqual({ old: '\n9. b\n   more\n10', new: '\n10. b\n    more\n11' });
    });

    // The source with what the field holds saved after the item holding at, written as aroundText says.
    function typed(source: string, at: string, field: string, around?: (p: InsertionPoint) => InsertionPoint): string {
      const p = (around ?? ((x) => x))(insertionAt(source, source.indexOf(at), 'after'));
      const w = aroundText(p, field);
      const end = p.insertAt + (w.renumber?.old.length ?? 0);
      return source.slice(0, p.insertAt) + w.before + field + w.after + (w.renumber?.new ?? '') + source.slice(end);
    }

    it.each([
      ['two items in the middle of a numbered list, the later ones counting on', '1. a\n2. b\n3. c\n', 'a', '2. x\n3. y', '1. a\n2. x\n3. y\n4. b\n5. c\n'],
      ['three items, a later number growing a digit', '7. a\n8. b\n9. c\n   more\n', 'a', '8. x\n9. y\n10. z', '7. a\n8. x\n9. y\n10. z\n11. b\n12. c\n    more\n'],
      ['a paragraph, leaving the list right away, which splits it', '1. a\n2. b\n', 'a', 'Para.', '1. a\n\nPara.\n\n2. b\n'],
      ['an item and then a paragraph, the later items counting on', '1. a\n2. b\n', 'a', '2. x\n\nPara.', '1. a\n2. x\n\nPara.\n\n3. b\n'],
      ['a paragraph after a nested item, in its outer item', '- a\n  - x\n  - y\n- b\n', 'x', '  - n\n\n  Para.', '- a\n  - x\n  - n\n\n  Para.\n\n  - y\n- b\n'],
      ['a paragraph after a list’s last item, before a block', '- a\n\nEnd.\n', 'a', 'Para.', '- a\n\nPara.\n\nEnd.\n'],
      ['a paragraph after the doc’s last item', '- a', 'a', 'Para.', '- a\n\nPara.'],
      ['a code block in a loose list', '- a\n\n- b\n', 'a', '```\ncode\n```', '- a\n\n```\ncode\n```\n\n- b\n'],
    ])('writes %s', (_, source, at, field, after) => {
      expect(typed(source, at, field)).toBe(after);
    });

    it('renumbers by one what a draft kept before the count was, with any number of items', () => {
      const source = '1. a\n2. b\n';
      expect(typed(source, 'a', '2. x\n3. y', ({ later: _, ...p }) => p)).toBe('1. a\n2. x\n3. y\n3. b\n');
    });

    it('finds the item a new item goes after by its marker’s indent', () => {
      const source = '- a\n  - x\n- b\n';
      const end = source.indexOf('x') + 1;
      expect(itemEndingAt(source, end, '  ')).toEqual({ start: source.indexOf('  - x'), end });
      expect(itemEndingAt(source, end, '')).toEqual({ start: 0, end });
      expect(itemEndingAt(source, end, '    ')).toBeUndefined();
    });

    it('renumbers the items after the new one only, up to the last one’s number', () => {
      const source = '1. a\n2. b\n3. c, the last\n\nEnd.\n';
      expect(insertionAt(source, source.indexOf('b'), 'after')).toEqual({
        insertAt: 9,
        before: '\n',
        after: '',
        apart: '\n',
        marker: '3. ',
        renumber: { old: '\n3', new: '\n4' },
        later: { text: '\n3. c, the last', items: [{ start: 1, end: 15 }] },
      });
    });

    it('adds after the list item holding a nested ordered list renumbered only within it', () => {
      const source = '1. a\n2. b\n   1. x\n   2. y\n3. c\n';
      expect(added(source, 'x', 'New').source).toBe('1. a\n2. b\n   1. x\n   2. New\n   3. y\n3. c\n');
    });
  });
});

describe('insertionBack', () => {
  it.each([
    ['an item between the items it was between', '- a\n- c\n', '- c', true, '- b', '- a\n- b\n- c\n'],
    ['an item of a list with blank lines between items, with its own', '- a\n\n- c\n', '- c', true, '- b', '- a\n\n- b\n\n- c\n'],
    ['a nested list’s last item, in its list', '- a\n  - x\n- c\n', '- c', true, '  - y', '- a\n  - x\n  - y\n- c\n'],
    ['a list’s first item before the list', 'A.\n\n- b\n', '- b', true, '- a', 'A.\n\n- a\n\n- b\n'],
    ['a list’s last item after the list', '- a\n\nEnd.\n', '\nEnd', true, '- b', '- a\n\n- b\n\nEnd.\n'],
    ['a paragraph between two lists that became one', '- a\n\n- b\n', '- b', false, 'P.', '- a\n\nP.\n\n- b\n'],
    ['a paragraph between two lists that became one, with no blank line', '- a\n- b\n', '- b', false, 'P.', '- a\n\nP.\n\n- b\n'],
    ['a block between two paragraphs that became one, after it', 'A\nB\n\nEnd.\n', 'B', false, '```\nc\n```', 'A\nB\n\n```\nc\n```\n\nEnd.\n'],
    ['a block between two others, between them', 'A.\n\nC.\n', 'C.', false, 'B.', 'A.\n\nB.\n\nC.\n'],
  ])('puts back %s', (_, source, at, item, text, after) => {
    expect(inserted(source, insertionBack(source, source.indexOf(at), item), text)).toBe(after);
  });
});
