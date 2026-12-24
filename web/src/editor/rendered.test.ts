// @vitest-environment node
import type { Mark, Node } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';

import { docToMarkdown, markdownToDoc, NEW_BLOCK, type DocBlock } from '../commentEditor/markdown';
import { docFlavour } from '../commentEditor/schema';
import { blockAt, type PickedBlock } from './blockAt';
import { docBlock, opensRendered, type EditTarget } from './rendered';

const { schema } = docFlavour;
const doc = (...blocks: Node[]) => schema.node('doc', null, blocks);
const block = (type: string, attrs: object | null, ...content: (Node | string)[]) =>
  schema.node(
    type,
    attrs,
    content.map((c) => (typeof c === 'string' ? schema.text(c) : c)),
  );
const p = (...content: (Node | string)[]) => block('paragraph', null, ...content);
const h = (level: number, ...content: (Node | string)[]) => block('heading', { level }, ...content);
const quote = (...blocks: Node[]) => block('blockquote', null, ...blocks);
const ul = (...items: Node[]) => block('bullet_list', null, ...items);
const ol = (start: number, ...items: Node[]) => block('ordered_list', { start }, ...items);
const li = (...blocks: Node[]) => block('list_item', null, ...blocks);
const soft = (...marks: Mark[]) => schema.node('soft_break', null, undefined, marks);
const hard = (form: string, ...marks: Mark[]) => schema.node('hard_break', { form }, undefined, marks);
const t = (text: string, ...marks: Mark[]) => schema.text(text, marks);
const strong = schema.marks.strong.create();
const em = schema.marks.em.create();
const mono = schema.marks.code.create();
const link = (href: string) => schema.marks.link.create({ href });

// The block of source holding the first character of at, or at its start.
function pick(source: string, at = ''): PickedBlock {
  return blockAt(source, Math.max(0, source.indexOf(at))) as PickedBlock;
}

const target = (b: PickedBlock): EditTarget => ({ kind: b.kind, range: b.range });
const read = (markdown: string, b: DocBlock) => markdownToDoc(markdown, { flavour: docFlavour, block: b });
const written = (markdown: string, b: DocBlock) => docToMarkdown(read(markdown, b), b);

// A source, where in it the block starts, and whether it opens rendered.
const blocks: [string, string, string, boolean][] = [
  ['a wrapped paragraph with bold, a link and code', 'A paragraph wrapped\nat eighty columns, with **bold**,\na [link](x.md) and `code`.', '', true],
  ['a hard break written with a backslash', 'one\\\ntwo', '', true],
  ['a hard break written with spaces', 'one  \ntwo', '', true],
  ['a link across a line end', 'a [link\nwrapped](x.md) here', '', true],
  ['bold across a line end', '**bold\nwords** here', '', true],
  ['code across a line end', 'a `code\nspan` here', '', true],
  ['a hard break in bold', '**one\\\ntwo**', '', true],
  ['italics inside a word, in a block with _', '_some_ un*believ*able', '', true],
  ['a heading', '# One', '', true],
  ['a heading of level six', '###### Six', '', true],
  ['a quote', '> quoted\n> on two lines\n>\n> - with an item', '', true],
  ['a quote holding code', '> ```js\n> let a\n> ```', '', true],
  ['an item with -', '- one\n- two', 'two', true],
  ['an item with *', '* one\n* two', 'two', true],
  ['an item with +', '+ one', '', true],
  ['an item numbered from 3 with )', '3) three\n4) four', '', true],
  ['an item with its own nested list', '1. one\n   - nested', '', true],
  ['a nested item, wrapped', '- one\n  - nested\n    wrapped\n    - deeper\n- two', '  - nested', true],
  ['italics with *', 'some *italics*', '', true],
  ['italics with _', 'some _italics_', '', true],
  ['text the parser reads as typed', 'a ~13s wait, [...] and snake_case', '', true],
  ['an escape that is needed', 'a \\*literal* star', '', true],
  ['an escape that is needed, after italics', '_em_\\*x* y', '', true],
  ['bold italics inside a word', 'un***believ***able', '', true],
  ['a table', '| a |\n| - |\n| b |', '', false],
  ['a code block', '```\ncode\n```', '', false],
  ['a diagram', '```mermaid\ngraph TD\n```', '', false],
  ['a quote holding a diagram', '> ```mermaid\n> graph TD\n> ```', '', false],
  ['a rule', 'text\n\n***', '***', false],
  ['an HTML block', '<div>raw</div>', '', false],
  ['front matter alone', '---\ntitle: x\n---\n\nbody', 'title', false],
  ['front matter with a list', '---\ntags:\n- a\n---\n\nbody', '- a', false],
  ['an image', 'see ![a chart](chart.png)', '', false],
  ['inline HTML', 'a <b>bold</b> word', '', false],
  ['strikethrough', 'a ~~struck~~ word', '', false],
  ['a footnote', 'a claim[^1]\n\n[^1]: the source', '', false],
  ['a task', '- [ ] to do', '', false],
  ['a link by reference', 'see [the spec]\n\n[the spec]: spec.md', '', false],
  ['a heading underlined with ---', 'Title\n---', '', false],
  ['bold with __', 'some __bold__', '', false],
  ['a loose list in an item', '- one\n\n  - a\n\n  - b', '', false],
  ['bullets mixed', '- one\n  * nested', '', false],
  ['italics mixed', '_one_ and *two*', '', false],
  ['an escape that is not needed', 'a \\* star', '', false],
  ['a character reference', 'a &amp; b', '', false],
];

describe('whether a block opens rendered', () => {
  it.each(blocks)('%s', (_, source, at, opens) => {
    expect(opensRendered(source, target(pick(source, at)))).toBe(opens);
  });

  it('never does for a draft of part of the frontmatter, which an older app took for a paragraph', () => {
    const range = { start: 4, end: 12 };
    expect(opensRendered('---\ntitle: x\n\n---\n', { kind: 'paragraph', range }, 'title: y')).toBe(false);
    // As it does without the frontmatter's end.
    expect(opensRendered('---\ntitle: x\n\n', { kind: 'paragraph', range }, 'title: y')).toBe(true);
  });

  it('asks its draft too', () => {
    const source = 'A paragraph.';
    expect(opensRendered(source, target(pick(source)), 'A paragraph, changed.')).toBe(true);
    expect(opensRendered(source, target(pick(source)), 'A ![picture](p.png).')).toBe(false);
    expect(opensRendered('A ![picture](p.png).', target(pick('A ![picture](p.png).')), 'A paragraph.')).toBe(false);
  });

  it.each([
    ['empty', '', true],
    ['a paragraph', 'Some *new* text', true],
    ['a nested item’s marker alone', '  - ', true],
    ['an item numbered from 3 alone', '3) ', true],
    ['a new item', '  1. one', true],
    ['an image', '![a](b.png)', false],
    ['a table', '| a |\n| - |', false],
  ])('asks about new text by its draft: %s', (_, draft, opens) => {
    expect(opensRendered('# Doc\n\n- a\n  - b', { kind: 'new text' }, draft)).toBe(opens);
  });

  it.each([
    ['its marker alone', undefined, true],
    ['items', '  2. c\n  3. d', true],
    ['an item and a paragraph after leaving the list', '  2. c\n\n  After.', true],
    ['a paragraph, leaving the list right away', '  After.', true],
    ['a diagram, which the doc draws once saved', '  ```mermaid\n  graph TD\n  ```', true],
    ['a table', '  | a |\n  | - |', false],
  ])('asks about a new nested item by its marker and draft: %s', (_, draft, opens) => {
    expect(opensRendered('- a\n  1. b', { kind: 'new text', marker: '  2. ' }, draft)).toBe(opens);
  });

  it('never opens a block holding a diagram rendered, which the editor doesn’t draw', () => {
    const source = '- a\n\n  ```mermaid\n  graph TD\n  ```';
    expect(opensRendered(source, target(pick(source)))).toBe(false);
  });

  it('writes what passes again', () => {
    for (const [, source, at] of blocks) {
      const b = pick(source, at);
      if (!['paragraph', 'heading', 'list item', 'quote'].includes(b.kind) || source.startsWith('---')) continue;
      const again = source.slice(0, b.range.start) + written(b.text, docBlock(source, target(b))) + source.slice(b.range.end);
      expect(opensRendered(again, target(blockAt(again, b.range.start) as PickedBlock)), again).toBe(true);
    }
  });
});

describe('a block of the doc and its markdown', () => {
  it.each<[string, string, Partial<DocBlock>, Node]>([
    ['a wrapped line, shown as a space', 'one\ntwo', {}, doc(p('one', soft(), 'two'))],
    ['a hard break with a backslash', 'one\\\ntwo', {}, doc(p('one', hard('\\'), 'two'))],
    ['a hard break with spaces', 'one   \ntwo', {}, doc(p('one', hard('   '), 'two'))],
    ['a link across a line end', '[one\ntwo](x.md)', {}, doc(p(t('one', link('x.md')), soft(link('x.md')), t('two', link('x.md'))))],
    ['bold across a hard break', '**one\\\ntwo**', {}, doc(p(t('one', strong), hard('\\', strong), t('two', strong)))],
    ['code across a line end', '`one\ntwo`', {}, doc(p(t('one', mono), soft(mono), t('two', mono)))],
    ['marks', '**bold** _em_ `code` [link](x.md)', {}, doc(p(t('bold', strong), ' ', t('em', em), ' ', t('code', mono), ' ', t('link', link('x.md'))))],
    ['italics with *', '*em*', { emphasis: '*' }, doc(p(t('em', em)))],
    ['a heading of level 5', '##### Five', {}, doc(h(5, 'Five'))],
    ['a quote', '> one\n> two', {}, doc(quote(p('one', soft(), 'two')))],
    ['a bullet with +', '+ one', { bullet: '+' }, doc(ul(li(p('one'))))],
    ['an item numbered from 7 with )', '7) seven', { delimiter: ')' }, doc(ol(7, li(p('seven'))))],
    ['a nested item without its indentation', '  - one\n    wrapped\n    - two', { indent: '  ' }, doc(ul(li(p('one', soft(), 'wrapped'), ul(li(p('two'))))))],
    ['a nested item with a tab', '\t- one', { indent: '\t' }, doc(ul(li(p('one'))))],
    ['a new item’s marker alone', '  3. ', { indent: '  ' }, doc(ol(3, li(p())))],
  ])('both ways: %s', (_, markdown, marks, content) => {
    const b = { ...NEW_BLOCK, ...marks };
    expect(read(markdown, b).toJSON()).toEqual(content.toJSON());
    expect(docToMarkdown(content, b)).toBe(markdown);
  });

  it.each<[string, Node, Partial<DocBlock>, string]>([
    ['text the parser reads as typed', doc(p('wait ~13s, [...] or snake_case')), {}, 'wait ~13s, [...] or snake_case'],
    ['text the parser reads as typed, after bold', doc(p(t('bold', strong), ' and [...] ~13s')), {}, '**bold** and [...] ~13s'],
    ['italics inside a word', doc(p('un', t('believ', em), 'able')), {}, 'un*believ*able'],
    ['bold italics inside a word', doc(p('un', t('believ', strong, em), 'able')), {}, 'un***believ***able'],
    ['italics before an escaped *', doc(p(t('em', em), '*x* y')), {}, '_em_\\*x* y'],
    ['italics before what would be HTML', doc(p(t('em', em), '<b> y')), {}, '_em_\\<b> y'],
    ['asterisks around a word', doc(p('a *word* here')), {}, 'a \\*word* here'],
    ['underscores around a word', doc(p('a _word_ here')), {}, 'a \\_word_ here'],
    ['what would be an image', doc(p('![a](b.png)')), {}, '!\\[a](b.png)'],
    ['what would be a diagram', read('```mermaid\ngraph TD\n```', NEW_BLOCK), {}, '\\```mermaid\ngraph TD\n\\```'],
    // The doc renders HTML, where the editor shows text.
    ['what would be HTML', doc(p('run <name>')), {}, 'run \\<name>'],
    ['brackets naming a definition', doc(p('see [spec]')), { definitions: '[spec]: #' }, 'see \\[spec]'],
    ['a line starting as a list', doc(p('one', soft(), '- two')), {}, 'one\n\\- two'],
    ['a line starting as a heading', doc(p('one', soft(), '# two')), {}, 'one\n\\# two'],
    ['a hard break typed', doc(p('one', schema.node('hard_break'), 'two')), {}, 'one\\\ntwo'],
    ['a hard break typed in code', doc(p(t('one', mono), hard('\\', mono), t('two', mono))), {}, '`one`\\\n`two`'],
    ['spaces around a wrapped line', doc(p('one  ', soft(), '  two')), {}, 'one\ntwo'],
    ['italics, written as the block has them', doc(p(t('em', em))), { emphasis: '*' }, '*em*'],
    ['a bullet, written as the block has it', doc(ul(li(p('a'), ul(li(p('b')))))), { bullet: '*' }, '* a\n  * b'],
    ['an indented item', doc(ul(li(p('a'), ul(li(p('b')))))), { indent: '    ' }, '    - a\n      - b'],
  ])('writes %s', (_, content, marks, markdown) => {
    expect(docToMarkdown(content, { ...NEW_BLOCK, ...marks })).toBe(markdown);
  });

  it('reads as plain text, as copied, with its line ends', () => {
    const content = read('wrapped\nat eighty\\\nnext', NEW_BLOCK);
    expect(content.textBetween(0, content.content.size, '\n\n')).toBe('wrapped at eighty\nnext');
  });

  // Where word first is in node's text, as document positions.
  function wordAt(node: Node, word: string): [number, number] {
    let found: [number, number] | undefined;
    node.descendants((n, pos) => {
      const i = n.isText ? n.text!.indexOf(word) : -1;
      if (!found && i >= 0) found = [pos + i, pos + i + word.length];
    });
    return found!;
  }

  it.each([
    ['a wrapped paragraph', 'A paragraph wrapped\nat eighty columns, with **bold words**,\na [link to it](x.md) and `some code`, which\nreads as the doc does.', 'eighty', 'ninety'],
    ['a word in bold', 'A paragraph with **bold words**,\na [link](x.md) and `code`.', 'bold', 'strong'],
    ['a word in a link', 'A paragraph with **bold**,\na [link to it](x.md) and `code`.', 'link', 'pointer'],
    ['a word in code', 'A paragraph with **bold**,\na [link](x.md) and `some code`.', 'some', 'more'],
    ['a link across a line end', 'A paragraph with a [link that is\nwrapped twice](x.md) in it.', 'wrapped', 'folded'],
    ['a nested item', '- one\n  - a nested item\n    on two lines\n    - deeper\n- two', 'nested', 'inner'],
  ])('changes only the word changed in %s', (_, source, word, replacement) => {
    const b = pick(source, source.includes('  - ') ? '  - ' : '');
    const style = docBlock(source, target(b));
    expect(opensRendered(source, target(b))).toBe(true);
    const content = read(b.text, style);
    const [from, to] = wordAt(content, word);
    const changed = EditorState.create({ doc: content }).tr.insertText(replacement, from, to).doc;
    expect(docToMarkdown(changed, style)).toBe(b.text.replace(word, replacement));
  });
});
