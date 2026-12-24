import { describe, expect, it } from 'vitest';

import { docToMarkdown, markdownToDoc } from '../commentEditor/markdown';
import { schema } from '../commentEditor/schema';
import { addQuote, emptyReply, hasText, removeQuote, serialise, started, written, type Part } from './replyParts';

const raw = 'so every instance of the API sees the same count.\nWe run one.\n> I noted that cost.';
const text = (t: string): Part => ({ kind: 'text', text: t });
const quote = (start: number, end: number, comment = 'c1'): Part => ({ kind: 'quote', comment, start, end, text: raw.slice(start, end) });
// The caret at the position at of the document an editor reads from markdown.
const caretIn = (part: number, markdown: string, at: number) => ({ part, doc: markdownToDoc(markdown), at });

describe('addQuote', () => {
  it('adds a quote at the end when there is no caret, focusing the text under it', () => {
    expect(addQuote([text('Hi')], { comment: 'c1', start: 0, end: 7 }, raw)).toEqual({
      parts: [text('Hi'), quote(0, 7), text('')],
      focus: { part: 2, at: 0 },
    });
  });

  it('splits the text part at the caret around a new quote', () => {
    // Positions in the text's document: 1 is the paragraph's start.
    expect(addQuote([text('before after')], { comment: 'c1', start: 0, end: 7 }, raw, caretIn(0, 'before after', 8))).toEqual({
      parts: [text('before'), quote(0, 7), text('after')],
      focus: { part: 2, at: 0 },
    });
  });

  it('splits the document the editor holds, which may show more than its markdown says', () => {
    const p = (t?: string) => schema.node('paragraph', null, t ? schema.text(t) : undefined);
    // "a", an empty paragraph, then the caret after "bc".
    const caret = { part: 0, doc: schema.node('doc', null, [p('a'), p(), p('bcdef')]), at: 8 };
    expect(addQuote([text('a\n\nbcdef')], { comment: 'c1', start: 0, end: 7 }, raw, caret).parts).toEqual([text('a\n\nbc'), quote(0, 7), text('def')]);
  });

  it.each([
    ['in bold text, each half keeping its marks', 'a **bold** b', 4, 'a **b**', '**old** b'],
    ['between blocks', 'one\n\ntwo', 5, 'one', 'two'],
    ['in a list item, after the list', 'x\n\n- one\n- two\n\ny', 6, 'x\n\n- one\n- two', 'y'],
    ['in a list nested in another, after the outer one', '- one\n  - two\n- three\n\ny', 9, '- one\n  - two\n- three', 'y'],
    ['in a code block, after the block', 'x\n\n```\ncode\nmore\n```\n\ny', 6, 'x\n\n```\ncode\nmore\n```', 'y'],
  ])('splits a text part %s', (_, written, at, before, after) => {
    expect(addQuote([text(written)], { comment: 'c1', start: 0, end: 7 }, raw, caretIn(0, written, at)).parts).toEqual([text(before), quote(0, 7), text(after)]);
  });

  it('puts a new quote at the caret in a text part under another quote', () => {
    const parts = [text('a'), quote(0, 7), text('b'), quote(9, 17), text('c')];
    expect(addQuote(parts, { comment: 'c1', start: 25, end: 28 }, raw, caretIn(2, 'b', 2)).parts).toEqual([
      text('a'),
      quote(0, 7),
      text('b'),
      quote(25, 28),
      text(''),
      quote(9, 17),
      text('c'),
    ]);
  });

  it.each([
    ['past the parts', caretIn(4, '', 0)],
    ['on a quote', caretIn(1, '', 0)],
  ])('puts a new quote at the end for a caret %s', (_, caret) => {
    expect(addQuote([text('a'), quote(0, 7), text('b')], { comment: 'c1', start: 25, end: 28 }, raw, caret).parts).toEqual([
      text('a'),
      quote(0, 7),
      text('b'),
      quote(25, 28),
      text(''),
    ]);
  });

  it('quotes the shown words of a quote block, without its > mark', () => {
    const at = raw.indexOf('I noted');
    expect(addQuote(emptyReply(), { comment: 'c1', start: at, end: raw.length }, raw).parts[1]).toMatchObject({ text: 'I noted that cost.' });
  });

  it('changes nothing for a selection inside a quote, focusing the end of the text under it', () => {
    const parts = [text(''), quote(0, 20), text('so?')];
    expect(addQuote(parts, { comment: 'c1', start: 3, end: 8 }, raw, caretIn(0, '', 0))).toEqual({ parts, focus: { part: 2, at: 'end' } });
  });

  it.each([
    ['overlapping it', 5, 12, 3, 12],
    ['touching its end', 7, 12, 3, 12],
    ['touching its start', 0, 3, 0, 7],
    ['around it', 0, 9, 0, 9],
  ])('extends a quote of the same comment for a selection %s, where it is', (_, start, end, from, to) => {
    const parts = [text('a'), quote(3, 7), text('b'), quote(40, 45), text('c')];
    expect(addQuote(parts, { comment: 'c1', start, end }, raw)).toEqual({
      parts: [text('a'), quote(from, to), text('b'), quote(40, 45), text('c')],
      focus: { part: 2, at: 'end' },
    });
  });

  it('merges every quote a selection overlaps into the first, keeping the text written between them under it', () => {
    const parts = [text('a'), quote(0, 4), text('b'), quote(9, 12), text(''), quote(20, 24), text('d')];
    expect(addQuote(parts, { comment: 'c1', start: 2, end: 21 }, raw)).toEqual({
      parts: [text('a'), quote(0, 24), text('b\n\nd')],
      focus: { part: 2, at: 'end' },
    });
  });

  it('keeps a quote of another comment between merged ones', () => {
    const parts = [text(''), quote(0, 4), text('b'), quote(5, 8, 'c2'), text('c'), quote(9, 12), text('d')];
    expect(addQuote(parts, { comment: 'c1', start: 2, end: 10 }, raw).parts).toEqual([text(''), quote(0, 12), text('b'), quote(5, 8, 'c2'), text('c\n\nd')]);
  });

  it('adds a new quote for a selection of another comment over the same range', () => {
    const parts = [text(''), quote(0, 7), text('')];
    expect(addQuote(parts, { comment: 'c2', start: 0, end: 7 }, raw).parts).toEqual([...parts, quote(0, 7, 'c2'), text('')]);
  });

  it('adds a new quote for a selection apart from the quotes of its comment', () => {
    const parts = [text(''), quote(0, 4), text('')];
    expect(addQuote(parts, { comment: 'c1', start: 5, end: 10 }, raw).parts).toEqual([...parts, quote(5, 10), text('')]);
  });

  it('extends a quote with a selection only markup separates from it, quoting the text shown', () => {
    const marked = 'Use **Redis** for `counts`, then.';
    const at = (s: string) => marked.indexOf(s);
    const redis: Part = { kind: 'quote', comment: 'c1', start: at('Redis'), end: at('** for'), text: 'Redis' };
    expect(addQuote([text(''), redis, text('')], { comment: 'c1', start: at(' for'), end: at('`,') }, marked).parts[1]).toEqual({
      ...redis,
      end: at('`,'),
      text: 'Redis for counts',
    });
  });

  it.each([
    ['a line break', 'First point.\nSecond point.'],
    ['a blank line', 'First point.\n\nSecond point.'],
    ['list items', '- First point.\n- Second point.'],
    ['a quote’s lines', '> First point.\n> Second point.'],
  ])('adds a new quote for a selection only %s separates from a quote', (_, raw) => {
    const first: Part = { kind: 'quote', comment: 'c1', start: raw.indexOf('First'), end: raw.indexOf('point.') + 6, text: 'First point.' };
    const sel = { comment: 'c1', start: raw.indexOf('Second'), end: raw.length };
    expect(addQuote([text(''), first, text('')], sel, raw).parts).toEqual([text(''), first, text(''), { kind: 'quote', ...sel, text: 'Second point.' }, text('')]);
  });
});

describe('removeQuote', () => {
  it.each([
    ['both have text', 'a', 'b', 'a\n\nb', 2],
    ['the text before is empty', '', 'b', 'b', 0],
    ['the text after is empty', 'a', '', 'a', 'end'],
    ['a list and a code block end and start them', '- one\n- two', '```\ncode\n```', '- one\n- two\n\n```\ncode\n```', 13],
  ])('joins the text parts around the quote when %s, focusing the join', (_, before, after, joined, at) => {
    expect(removeQuote([text('x'), quote(0, 4), text(before), quote(5, 9), text(after)], 3)).toEqual({
      parts: [text('x'), quote(0, 4), text(joined)],
      focus: { part: 2, at },
    });
  });

  it('keeps two lists that were apart as two', () => {
    const { parts } = removeQuote([text('- one'), quote(0, 4), text('- two')], 1);
    expect(parts).toEqual([text('- one\n\n* two')]);
  });
});

describe('written', () => {
  it('writes a kept text part as the box does, leaving quotes alone', () => {
    expect(written([text('Line one\nline two  '), quote(0, 4), text('*one*')])).toEqual([text('Line one\nline two'), quote(0, 4), text('_one_')]);
  });
});

describe('serialise', () => {
  it('sends the parts in order, quotes as > lines, separated by one blank line', () => {
    const parts = [text(''), { ...quote(0, 4), text: 'so every\ninstance' }, text('We run one.\nIs it worth it?'), quote(25, 28), text('')];
    expect(serialise(parts)).toBe('> so every\n> instance\n\nWe run one.\nIs it worth it?\n\n> API');
  });

  it('sends text parts as their editors write them, a list before a quote and a code block after one staying what they are', () => {
    const { nodes } = schema;
    const paragraph = (t: string) => nodes.paragraph.create(null, schema.text(t));
    const list = nodes.bullet_list.create(null, [nodes.list_item.create(null, paragraph('one')), nodes.list_item.create(null, paragraph('two'))]);
    const before = docToMarkdown(nodes.doc.create(null, [paragraph('Two things:'), list]));
    const after = docToMarkdown(nodes.doc.create(null, [nodes.code_block.create(null, schema.text('redis-cli ping')), paragraph('Then?')]));

    const sent = serialise([text(before), quote(0, 4), text(after)]);
    expect(sent).toBe('Two things:\n\n- one\n- two\n\n> so e\n\n```\nredis-cli ping\n```\n\nThen?');
    const read: string[] = [];
    markdownToDoc(sent).forEach((n) => read.push(n.type.name));
    expect(read).toEqual(['paragraph', 'bullet_list', 'blockquote', 'code_block', 'paragraph']);
  });

  it('marks a quote’s empty lines with > alone', () => {
    expect(serialise([text(''), { ...quote(0, 4), text: 'a\n\nb' }, text('c')])).toBe('> a\n>\n> b\n\nc');
  });

  it('trims blank lines at either end of a text part, keeping its indentation and inner blank lines', () => {
    expect(serialise([text('\n  \n  indented\n\nnext\n \n')])).toBe('  indented\n\nnext');
  });

  it('drops empty and whitespace-only text parts', () => {
    expect(serialise([text(' \n '), quote(0, 4), text('\n'), quote(5, 9), text('ok')])).toBe('> so e\n\n> ery \n\nok');
  });
});

describe('hasText', () => {
  it.each([
    [[text('')], false],
    [[text(' \n')], false],
    [[text(''), quote(0, 4), text('')], false],
    [[text(''), quote(0, 4), text('ok')], true],
  ])('is %j → %s', (parts, has) => {
    expect(hasText(parts)).toBe(has);
  });
});

describe('started', () => {
  it.each([
    [[text('')], false],
    [[text(' ')], true],
    [[text(''), quote(0, 4), text('')], true],
  ])('is %j → %s', (parts, is) => {
    expect(started(parts)).toBe(is);
  });
});
