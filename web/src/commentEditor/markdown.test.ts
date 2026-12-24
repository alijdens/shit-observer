// @vitest-environment node
import type { Mark, Node } from 'prosemirror-model';
import { describe, expect, it } from 'vitest';

import { commentTree, type Block, type Inline } from '../viewer/commentText';
import { docToMarkdown, markdownToDoc } from './markdown';
import { schema } from './schema';

const doc = (...blocks: Node[]) => schema.node('doc', null, blocks);
const block = (type: string, attrs: object | null, ...content: (Node | string)[]) =>
  schema.node(
    type,
    attrs,
    content.map((c) => (typeof c === 'string' ? schema.text(c) : c)),
  );
const p = (...content: (Node | string)[]) => block('paragraph', null, ...content);
const h = (level: number, ...content: (Node | string)[]) => block('heading', { level }, ...content);
const code = (info: string, text: string) => block('code_block', { info }, ...(text ? [text] : []));
const quote = (...blocks: Node[]) => block('blockquote', null, ...blocks);
const ul = (...items: Node[]) => block('bullet_list', null, ...items);
const ol = (start: number, ...items: Node[]) => block('ordered_list', { start }, ...items);
const li = (...blocks: Node[]) => block('list_item', null, ...blocks);
const br = () => schema.node('hard_break');
const t = (text: string, ...marks: Mark[]) => schema.text(text, marks);
const strong = schema.marks.strong.create();
const em = schema.marks.em.create();
const mono = schema.marks.code.create();
const link = (href: string) => schema.marks.link.create({ href });

// What the card shows of a comment, as the blocks of a box are.
function shown(markdown: string): unknown {
  const text = (ns: Inline[]): string => ns.map((n) => (n.type === 'text' ? n.text : text(n.children))).join('');
  const walk = (b: Block): unknown => {
    switch (b.type) {
      case 'paragraph':
      case 'heading':
      case 'code':
        return [b.type, text(b.children)];
      case 'quote':
        return [b.type, b.children.map(walk)];
      case 'list':
        return [b.type, b.items.map((i) => i.children.map(walk))];
      default:
        return [b.type];
    }
  };
  return commentTree(markdown).map(walk);
}

describe('a box’s content and its markdown', () => {
  it.each<[string, Node, string]>([
    ['a paragraph', doc(p('Looks good.')), 'Looks good.'],
    ['headings', doc(h(1, 'One'), h(2, 'Two'), h(3, 'Three')), '# One\n\n## Two\n\n### Three'],
    ['a bulleted list', doc(ul(li(p('a')), li(p('b')))), '- a\n- b'],
    ['a numbered list', doc(ol(1, li(p('a')), li(p('b')))), '1. a\n2. b'],
    ['a numbered list from 3', doc(ol(3, li(p('a')))), '3. a'],
    ['nested lists', doc(ul(li(p('a'), ol(1, li(p('b'), ul(li(p('c')))))), li(p('d')))), '- a\n  1. b\n     - c\n- d'],
    ['two lists in a row', doc(ul(li(p('a'))), ul(li(p('b')))), '- a\n\n* b'],
    ['an item of two paragraphs', doc(ul(li(p('a'), p('b')))), '- a\n\n  b'],
    ['an item starting with a list', doc(ul(li(p(), ul(li(p('a')))))), '- - a'],
    ['a quote', doc(quote(p('a'), p('b'))), '> a\n>\n> b'],
    ['a code block', doc(code('js', 'const a = 1;\n\n  indented')), '```js\nconst a = 1;\n\n  indented\n```'],
    ['a code block holding backticks', doc(code('', '```\nx\n````')), '`````\n```\nx\n````\n`````'],
    ['an empty code block between text', doc(p('a'), code('', ''), p('b')), 'a\n\n```\n```\n\nb'],
    ['bold, italics and inline code', doc(p(t('a', strong), ' ', t('b', em), ' ', t('c', mono))), '**a** _b_ `c`'],
    ['marks within marks', doc(p(t('a ', strong), t('b', strong, em), t(' c', strong))), '**a _b_ c**'],
    ['code in bold', doc(p(t('run ', strong), t('make', strong, mono))), '**run `make`**'],
    ['code holding a backtick', doc(p(t('a ` b', mono))), '``a ` b``'],
    ['a link', doc(p('see ', t('the spec', link('docs/spec.md')), '.')), 'see [the spec](docs/spec.md).'],
    ['an address in a link’s text', doc(p(t('https://a.test/b]', link('c.md')))), '[https://a.test/b\\]](c.md)'],
    ['a line break', doc(p('a', br(), 'b')), 'a\nb'],
    ['a blank line', doc(p('a', br(), br(), 'b')), 'a\n\\\nb'],
    ['two blank lines', doc(p('a', br(), br(), br(), 'b')), 'a\n\\\n\\\nb'],
    ['an indented line', doc(p('a', br(), '  b')), 'a\n&#x20; b'],
  ])('round-trip: %s', (_, content, markdown) => {
    expect(docToMarkdown(content)).toBe(markdown);
    expect(markdownToDoc(markdown).toJSON()).toEqual(content.toJSON());
  });

  it.each([
    'a * b * c',
    '*not italic*',
    '**not bold**',
    '_not italic_ and snake_case_name',
    '# not a heading',
    'C# and #1',
    '- not a list',
    '+ not a list',
    '1. not a list',
    '1) not a list',
    '> not a quote',
    '`not code`',
    '```',
    '~~~',
    '~~not struck~~',
    '[not](a link)',
    '![not](an image)',
    '<b>not html</b>',
    '&amp; stays',
    '---',
    '===',
    '| a | b |',
    '|---|---|',
    'a \\ b \\* c',
    'see https://example.com/a_b_c?x=1&y=*2*.',
    'see www.example.com/a_b',
    'mail first_last@example.com',
  ])('text that isn’t markup reads back as typed: %s', (text) => {
    // On its own and on a line after another, where more can start a block.
    for (const content of [doc(p(text)), doc(p('x', br(), text))]) {
      const markdown = docToMarkdown(content);
      expect(markdownToDoc(markdown).textContent).toBe(content.textContent);
      expect(markdownToDoc(markdown).toJSON()).toEqual(content.toJSON());
      expect(shown(markdown)).toEqual([['paragraph', content.textBetween(0, content.content.size, '', '\n')]]);
    }
  });

  it.each([
    'see https://example.com/a_b?x=1&y=2, or www.example.com/a_b, or first_last@example.com',
    'https://example.com/a[0]?q[]=1',
    'https://example.com/users/<id>/edit',
    'https://example.com/a\\b (and https://example.com/c_d).',
  ])('writes a bare address as typed, which the card links: %s', (text) => {
    expect(docToMarkdown(doc(p(text)))).toBe(text);
    expect(markdownToDoc(text).toJSON()).toEqual(doc(p(text)).toJSON());
  });

  it.each<[string, Node, string, Node]>([
    [
      'bold',
      doc(p('http://x.io', t('a', strong))),
      '<http://x.io>**a**',
      doc(p(t('http://x.io', link('http://x.io')), t('a', strong))),
    ],
    [
      'a link',
      doc(p('see www.x.io', t('spec', link('x.md')))),
      'see [www.x.io](http://www.x.io)[spec](x.md)',
      doc(p('see ', t('www.x.io', link('http://www.x.io')), t('spec', link('x.md')))),
    ],
    [
      'code, after a full stop',
      doc(p('a@b.com.', t('c', mono))),
      '<a@b.com>.`c`',
      doc(p(t('a@b.com', link('mailto:a@b.com')), '.', t('c', mono))),
    ],
    [
      'bold, after a dash',
      doc(p('a@b.com—', t('a', strong))),
      '<a@b.com>—**a**',
      doc(p(t('a@b.com', link('mailto:a@b.com')), '—', t('a', strong))),
    ],
    [
      'bold, after a hyphen',
      doc(p('a@b.com-', t('a', strong))),
      '<a@b.com>-**a**',
      doc(p(t('a@b.com', link('mailto:a@b.com')), '-', t('a', strong))),
    ],
    [
      'the text after its bold',
      doc(p(t('http://x.io', strong), 'tail')),
      '[**http://x.io**](http://x.io)tail',
      doc(p(t('http://x.io', link('http://x.io'), strong), 'tail')),
    ],
  ])('ends a bare address that %s is stuck to', (_, content, markdown, read) => {
    expect(docToMarkdown(content)).toBe(markdown);
    expect(markdownToDoc(markdown).toJSON()).toEqual(read.toJSON());
  });

  it.each<[string, Node, string]>([
    ['a space after it, in the bold that follows', doc(p('http://x.io', t(' x', strong))), 'http://x.io **x**'],
    ['punctuation after its bold', doc(p(t('http://x.io', strong), '.')), '**http://x.io**.'],
  ])('writes a bare address as typed with %s', (_, content, markdown) => {
    expect(docToMarkdown(content)).toBe(markdown);
  });

  it.each(['www.', 'www.`', '# www.'])('keeps an address GFM only finds once the text is parsed: %s', (text) => {
    const content = doc(p(text));
    expect(markdownToDoc(docToMarkdown(content)).toJSON()).toEqual(content.toJSON());
  });

  it('keeps a table typed line by line as its text', () => {
    const content = doc(p('| a | b |', br(), '|---|---|', br(), '| 1 | 2 |'));
    const markdown = docToMarkdown(content);
    expect(shown(markdown)).toEqual([['paragraph', '| a | b |\n|---|---|\n| 1 | 2 |']]);
    expect(markdownToDoc(markdown).toJSON()).toEqual(content.toJSON());
  });

  it('leaves out the spaces and blank lines at a block’s ends, and empty paragraphs', () => {
    expect(docToMarkdown(doc(p(), p('  ', br(), 'a  ', br()), p('   '), p('b ')))).toBe('a\n\nb');
  });

  it('keeps the spaces at the end of bold text out of it', () => {
    const markdown = docToMarkdown(doc(p(t('bold ', strong), 'plain')));
    expect(markdown).toBe('**bold** plain');
  });

  it('is empty for a box with no text', () => {
    for (const content of [doc(p()), doc(p('  ')), doc(ul(li(p()))), doc(code('', ''))]) expect(docToMarkdown(content)).toBe('');
  });
});

describe('a draft written as markdown', () => {
  it.each<[string, string, Node]>([
    ['newlines as line breaks', 'one\ntwo\n\nthree', doc(p('one', br(), 'two'), p('three'))],
    ['indented lines as indented', 'a:\n  b:\n\t_c_\n d', doc(p('a:', br(), '  b:', br(), '\t', t('c', em), br(), ' d'))],
    ['an indented paragraph as indented', 'a\n\n  b\n  c', doc(p('a'), p('  b', br(), '  c'))],
    ['indented lines in a quote', '> a\n>   b', doc(quote(p('a', br(), '  b')))],
    ['a quote with no space on its first line', '>a\n> b', doc(quote(p('a', br(), 'b')))],
    ['a quote in a quote with no space on its first line', '>>a\n>> b', doc(quote(quote(p('a', br(), 'b'))))],
    ['a table in a quote with no space on its first line', '>| a |\n> |---|', doc(quote(p('| a |', br(), '|---|')))],
    ['indented lines in a list item', '- a\n     b', doc(ul(li(p('a', br(), '   b'))))],
    ['code across indented lines as the parser reads it', '`a\n  b`', doc(p(t('a   b', mono)))],
    ['a link across indented lines', '[a](x.md\n  "t")', doc(p(t('a', schema.marks.link.create({ href: 'x.md', title: 't' }))))],
    ['a ⸀ of its own kept', '⸀\n  b', doc(p('⸀', br(), 'b'))],
    ['a table as its source', 'a:\n\n| a | b |\n|---|---|\n| 1 | 2 |', doc(p('a:'), p('| a | b |', br(), '|---|---|', br(), '| 1 | 2 |'))],
    ['strikethrough as its source', 'not ~~this~~', doc(p('not ', '~~this~~'))],
    ['a rule as its source', 'a\n\n***\n\nb', doc(p('a'), p('***'), p('b'))],
    ['a table in a quote without the quote’s marks', '> | a |\n> |---|', doc(quote(p('| a |', br(), '|---|')))],
    ['a task list’s boxes as typed', '- [x] done\n- [ ] not', doc(ul(li(p('[x] done')), li(p('[ ] not'))))],
    ['an image as its source', '![chart](x.png)', doc(p('![chart](x.png)'))],
    ['HTML as its source', '<div>\na\n</div>', doc(p('<div>', br(), 'a', br(), '</div>'))],
    ['a reference link as its link', 'see [a][b]\n\n[b]: x.md', doc(p('see ', t('a', link('x.md'))), p('[b]: x.md'))],
  ])('opens with %s', (_, markdown, content) => {
    const read = markdownToDoc(markdown);
    expect(read.toJSON()).toEqual(content.toJSON());
    // And stays that through being sent and read back.
    expect(markdownToDoc(docToMarkdown(read)).toJSON()).toEqual(content.toJSON());
  });
});
