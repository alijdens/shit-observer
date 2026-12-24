import { describe, expect, it } from 'vitest';

import { commentTree, flatText, sentenceAt, shownText, type Block, type Inline } from './commentText';

// The tree with each text as its text alone, to compare shapes.
function shape(tree: Block[]): unknown {
  const inl = (ns: Inline[]): unknown[] => ns.map((n) => (n.type === 'text' ? n.text : { ...n, children: inl(n.children) }));
  const blk = (b: Block): unknown => {
    switch (b.type) {
      case 'paragraph':
      case 'heading':
      case 'code':
        return { ...b, children: inl(b.children) };
      case 'quote':
        return { type: 'quote', children: b.children.map(blk) };
      case 'list':
        return { ...b, items: b.items.map((i) => ({ ...i, children: i.children.map(blk) })) };
      case 'table':
        return { ...b, rows: b.rows.map((r) => r.map(inl)) };
      case 'rule':
        return b;
    }
  };
  return tree.map(blk);
}

function leaves(tree: Block[]) {
  const out: { text: string; offset?: number }[] = [];
  const inl = (ns: Inline[]) => ns.forEach((n) => (n.type === 'text' ? out.push(n) : inl(n.children)));
  const blk = (b: Block) => {
    if (b.type === 'quote') b.children.forEach(blk);
    else if (b.type === 'list') b.items.forEach((i) => i.children.forEach(blk));
    else if (b.type === 'table') b.rows.forEach((r) => r.forEach(inl));
    else if (b.type !== 'rule') inl(b.children);
  };
  tree.forEach(blk);
  return out;
}

describe('commentTree', () => {
  it('builds the node kinds the card draws', () => {
    const text = [
      '# Title',
      '',
      'Some *em*, **strong**, `code`, ~~gone~~ and [a link](b.md).',
      '',
      '3. three',
      '4. four',
      '',
      '- [ ] to do',
      '- [x] done',
      '- plain',
      '',
      '| a | b |',
      '|:-:|--:|',
      '| 1 | 2 |',
      '',
      '> > nested',
      '',
      '---',
    ].join('\n');
    expect(shape(commentTree(text))).toEqual([
      { type: 'heading', depth: 1, children: ['Title'] },
      {
        type: 'paragraph',
        children: [
          'Some ',
          { type: 'emphasis', children: ['em'] },
          ', ',
          { type: 'strong', children: ['strong'] },
          ', ',
          { type: 'inlineCode', children: ['code'] },
          ', ',
          { type: 'delete', children: ['gone'] },
          ' and ',
          { type: 'link', url: 'b.md', children: ['a link'] },
          '.',
        ],
      },
      {
        type: 'list',
        ordered: true,
        start: 3,
        items: [
          { checked: undefined, children: [{ type: 'paragraph', children: ['three'] }] },
          { checked: undefined, children: [{ type: 'paragraph', children: ['four'] }] },
        ],
      },
      {
        type: 'list',
        ordered: false,
        start: undefined,
        items: [
          { checked: false, children: [{ type: 'paragraph', children: ['to do'] }] },
          { checked: true, children: [{ type: 'paragraph', children: ['done'] }] },
          { checked: undefined, children: [{ type: 'paragraph', children: ['plain'] }] },
        ],
      },
      {
        type: 'table',
        align: ['center', 'right'],
        rows: [
          [['a'], ['b']],
          [['1'], ['2']],
        ],
      },
      { type: 'quote', children: [{ type: 'quote', children: [{ type: 'paragraph', children: ['nested'] }] }] },
      { type: 'rule' },
    ]);
  });

  it('highlights a code block in a language the highlighter knows, and leaves a mermaid one as code', () => {
    const [js, mermaid] = commentTree('```js\nconst a = 1;\n```\n\n```mermaid\ngraph TD\n```');
    expect(js).toMatchObject({ type: 'code', highlighted: true });
    expect(shape([js])).toEqual([
      { type: 'code', highlighted: true, children: [{ type: 'token', className: 'hljs-keyword', children: ['const'] }, ' a = ', { type: 'token', className: 'hljs-number', children: ['1'] }, ';'] },
    ]);
    expect(shape([mermaid])).toEqual([{ type: 'code', highlighted: false, children: ['graph TD'] }]);
  });

  it('keeps raw HTML and nodes it doesn’t draw as their text, and an image as its alt text linking to it', () => {
    const text = '<div onclick="x()">hi</div>\n\nSee <b>this</b> ![a cat](cat.png) ![a dog][d] ![](cow.png) ![a pig][p] and [^1].\n\n[^1]: A note.\n\n[d]: dog.png';
    expect(shape(commentTree(text))).toEqual([
      { type: 'paragraph', children: ['<div onclick="x()">hi</div>'] },
      {
        type: 'paragraph',
        children: [
          'See ',
          '<b>',
          'this',
          '</b>',
          ' ',
          { type: 'link', url: 'cat.png', children: ['a cat'] },
          ' ',
          { type: 'link', url: 'dog.png', children: ['a dog'] },
          ' ',
          { type: 'link', url: 'cow.png', children: ['cow.png'] },
          ' ![a pig][p] and ',
          '[^1]',
          '.',
        ],
      },
      { type: 'paragraph', children: ['[^1]: A note.'] },
      { type: 'paragraph', children: ['[d]: dog.png'] },
    ]);
  });

  it('gives each text the offset in the raw text where it is, character for character', () => {
    const text = [
      'A *b* `c` \\*d\\* e  ',
      'f',
      '> quoted **g**',
      '> h',
      '',
      '- i',
      '  - j',
      '',
      '| k | l |',
      '|---|---|',
      '| m | n |',
      '',
      '- ```py',
      '  def o():',
      '      pass',
      '  ```',
    ].join('\n');
    const shown = leaves(commentTree(text));
    expect(shown.map((l) => l.text).join('|')).toBe('A |b| |c| |*d|* e|\n|f|quoted |g|\n|h|i|j|k|l|m|n|def| |o|():\n|    |pass');
    for (const l of shown) expect(text.slice(l.offset, l.offset! + l.text.length)).toBe(l.text);
  });

  it('keeps no offset for a character the raw text writes as a character reference', () => {
    expect(leaves(commentTree('a &amp;amp; b &#65; is not A. \\&lt; &foo; `&lt;`'))).toEqual([
      { type: 'text', text: 'a ', offset: 0 },
      { type: 'text', text: '&' },
      { type: 'text', text: 'amp; b ', offset: 7 },
      { type: 'text', text: 'A' },
      { type: 'text', text: ' is not A. ', offset: 19 },
      { type: 'text', text: '&lt; &foo; ', offset: 31 },
      { type: 'text', text: '&lt;', offset: 43 },
    ]);
  });

  it('gives an autolink’s text, which the parser keeps as written, its offsets', () => {
    expect(leaves(commentTree('See https://a.test/?x=1&amp;y=2 ok'))).toEqual([
      { type: 'text', text: 'See ', offset: 0 },
      { type: 'text', text: 'https://a.test/?x=1&amp;y=2', offset: 4 },
      { type: 'text', text: ' ok', offset: 31 },
    ]);
  });

  it('gives each line of a code block with CRLF line endings its offset', () => {
    const text = '```\r\na\r\nb\r\n```';
    expect(leaves(commentTree(text))).toEqual([{ type: 'text', text: 'a\r\nb', offset: 5 }]);
  });

  it('makes a reference-style link a link to its definition’s URL', () => {
    const [p] = commentTree('See [the doc][d] and [other].\n\n[d]: b.md\n[other]: https://x.test');
    expect(shape([p])).toEqual([
      {
        type: 'paragraph',
        children: ['See ', { type: 'link', url: 'b.md', children: ['the doc'] }, ' and ', { type: 'link', url: 'https://x.test', children: ['other'] }, '.'],
      },
    ]);
  });
});

describe('shownText', () => {
  const text = 'Two *points*: `Redis`.\n\n> so every instance\n> sees the same count.\n\n- one\n- two\n\n| a | b |\n|---|---|\n| c | d |';
  const range = (from: string, to: string) => [text.indexOf(from), text.indexOf(to) + to.length] as const;

  it('is the text shown for a range across emphasis and code, without their marks', () => {
    expect(shownText(text, ...range('Two', 'Redis'))).toBe('Two points: Redis');
    expect(shownText(text, text.indexOf('oints'), text.indexOf('Red'))).toBe('oints: ');
  });

  it('joins the blocks a range covers by line breaks, without > marks, list markers or cell separators', () => {
    expect(shownText(text, ...range('Redis', 'sees'))).toBe('Redis.\nso every instance\nsees');
    expect(shownText(text, ...range('count', 'two'))).toBe('count.\none\ntwo');
    expect(shownText(text, text.indexOf('| a'), text.length)).toBe('a\nb\nc\nd');
  });

  it('shows a line break inside a block as one', () => {
    expect(shownText('a\nb', 0, 3)).toBe('a\nb');
  });

  it('leaves out blank lines at either end', () => {
    const code = 'a\n\n```\n\nb\n\n```';
    expect(shownText(code, 0, code.length)).toBe('a\n\nb');
    expect(shownText(code, code.indexOf('`'), code.length)).toBe('b');
  });
});

describe('flatText', () => {
  it('is the shown text on one line', () => {
    expect(flatText('# Why\n\n> *so* every\n> instance\n\n- `a`\n- b')).toBe('Why so every instance a b');
  });
});

describe('sentenceAt', () => {
  const text = 'First one. Second one?  Third!\n> Quoted here. And more\n> still quoted.\n\nLast.';
  const sentence = (offset: number, of = text) => {
    const r = sentenceAt(of, offset);
    return r && of.slice(r.start, r.end);
  };

  it('is the sentence the offset is in, without the space after it', () => {
    expect(sentence(3)).toBe('First one.');
    expect(sentence(text.indexOf('cond'))).toBe('Second one?');
    expect(sentence(text.indexOf('Third'))).toBe('Third!');
    expect(sentence(text.indexOf('\n> Quoted'))).toBe('Third!');
  });

  it('is the last sentence at the end of the text', () => {
    expect(sentence(text.indexOf('ast'))).toBe('Last.');
    expect(sentence(text.length)).toBe('Last.');
  });

  it('is the sentence before a space between two sentences', () => {
    expect(sentence(text.indexOf(' Second'))).toBe('First one.');
    expect(sentence(text.indexOf('  Third') + 1)).toBe('Second one?');
  });

  it('is the whole of a one-sentence comment', () => {
    expect(sentence(0, 'Why Redis?')).toBe('Why Redis?');
    expect(sentence(10, 'Why Redis?')).toBe('Why Redis?');
  });

  it('stays within a quote block’s line, without its > mark', () => {
    expect(sentence(text.indexOf('Quoted'))).toBe('Quoted here.');
    expect(sentence(text.indexOf('more'))).toBe('And more');
    expect(sentence(text.indexOf('still'))).toBe('still quoted.');
  });

  it('spans the markup inside a sentence, not that around it', () => {
    expect(sentence(4, 'Use **Redis** for `counts`. Or not.')).toBe('Use **Redis** for `counts`.');
    expect(sentence(3, '*Why?* Because.')).toBe('Why?');
  });

  it('is nothing on markup or a blank line', () => {
    expect(sentence(text.indexOf('> Quoted'))).toBeUndefined();
    expect(sentence(2, 'a\n\n\nb')).toBeUndefined();
    expect(sentence(2, '> \nb')).toBeUndefined();
  });

  it('is nothing without Intl.Segmenter', () => {
    const segmenter = Object.getOwnPropertyDescriptor(Intl, 'Segmenter')!;
    try {
      Reflect.deleteProperty(Intl, 'Segmenter');
      expect(sentence(3)).toBeUndefined();
    } finally {
      Object.defineProperty(Intl, 'Segmenter', segmenter);
    }
  });
});
