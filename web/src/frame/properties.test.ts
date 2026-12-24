import { describe, expect, it } from 'vitest';

import { readProperties, type PropertyValue } from './properties';
import { renderMarkdown } from './render';

function read(yaml: string) {
  const source = `---\n${yaml}\n---`;
  return readProperties(source, { start: 0, end: source.length });
}

// What a value is and says, without where it is.
function plain(v: PropertyValue): unknown {
  if (v.kind === 'empty') return 'empty';
  if (v.kind === 'list') return v.items.map(plain);
  if (v.kind === 'map') return Object.fromEntries(v.properties.map((p) => [p.key.text, plain(p.value)]));
  return `${v.kind} ${v.text}`;
}

const value = (yaml: string) => plain(read(`key: ${yaml}`)![0].value);

// The value's markup, in the card.
function shown(yaml: string): string {
  const { fragment } = renderMarkdown(`---\nkey: ${yaml}\n---\n`, document);
  return fragment.querySelector('dd')!.innerHTML;
}

describe('readProperties', () => {
  it.each([
    ['some words', 'text some words'],
    ['"a: quoted one"', 'text a: quoted one'],
    ["'single'", 'text single'],
    ['"tab\\tbed"', 'block tab\tbed'],
    ['one\n  two', 'text one\n  two'],
    ['|\n  one\n    two\n', 'block one\n  two'],
    ['>-\n  one\n  two', 'block one two'],
    ['https://example.com/rfc/42', 'link https://example.com/rfc/42'],
    ['"http://example.com"', 'link http://example.com'],
    ['javascript:alert(1)', 'text javascript:alert(1)'],
    ['see https://example.com', 'text see https://example.com'],
    ['2026-11-14', 'date 2026-11-14'],
    ['2026-11-14T10:20:30Z', 'date 2026-11-14T10:20:30Z'],
    ['2026-11-14 10:20:30.5 +02:00', 'date 2026-11-14 10:20:30.5 +02:00'],
    ['2026-11-14 or so', 'text 2026-11-14 or so'],
    ['true', 'boolean true'],
    ['False', 'boolean False'],
    ['yes', 'text yes'],
    ['3', 'number 3'],
    ['1.50', 'number 1.50'],
    ['0x1F', 'number 0x1F'],
    ['"3"', 'text 3'],
    ['', 'empty'],
    ['~', 'empty'],
    ['""', 'empty'],
    ['[]', 'empty'],
    ['{}', 'empty'],
    ['[a, 2, [b], {c: d}]', ['text a', 'number 2', ['text b'], { c: 'text d' }]],
    ['\n  rfc: 42\n  more:\n    x: y', { rfc: 'number 42', more: { x: 'text y' } }],
  ])('reads %j by its type, as written', (yaml, is) => {
    expect(value(yaml)).toEqual(is);
  });

  it('keeps the keys in the file’s order, each with its value and their places', () => {
    const source = '---\nb: one # note\na: &x "two"\n---\n\nBody.';
    const ps = readProperties(source, { start: 0, end: source.indexOf('\n\nBody') })!;
    const at = (t: { source: { start: number; end: number } }) => source.slice(t.source.start, t.source.end);
    expect(ps.map((p) => [p.key.text, at(p.key), 'text' in p.value && at(p.value)])).toEqual([
      ['b', 'b', 'one'],
      ['a', 'a', 'two'],
    ]);
  });

  it('never resolves an alias, a merge key or a tag', () => {
    expect(read('base: &b\n  x: 1\nuse: *b\n<<: *b\nrun: !!js/function "function(){}"\nset: !!set {a, b}')!.map((p) => [p.key.text, plain(p.value)])).toEqual([
      ['base', { x: 'number 1' }],
      ['use', 'text *b'],
      ['<<', 'text *b'],
      ['run', 'text function(){}'],
      ['set', { a: 'empty', b: 'empty' }],
    ]);
  });

  it('shows a billion laughs as its nine lists of aliases', () => {
    const names = 'abcdefghi'.split('');
    const laughs = names.map((n, i) => `${n}: &${n} [${Array(9).fill(i ? `*${names[i - 1]}` : 'lol').join(', ')}]`).join('\n');
    const ps = read(laughs)!;
    expect(ps).toHaveLength(9);
    expect(plain(ps[8].value)).toEqual(Array(9).fill('text *h'));
  });

  it('gives up on nesting no metadata has, however deep, without running out of stack', () => {
    expect(read(`a: ${'['.repeat(20)}x${']'.repeat(20)}`)).toBeDefined();
    for (const n of [40, 200_000]) {
      expect(read(`a: ${'['.repeat(n)}x${']'.repeat(n)}`)).toBeUndefined();
      expect(read(`a:\n  ${'- '.repeat(n)}x`)).toBeUndefined();
    }
  });

  // Quadratic, it takes over a minute.
  it('reads as many keys as a doc holds, and still finds one repeated', { timeout: 20_000 }, () => {
    const keys = Array.from({ length: 120_000 }, (_, i) => `k${i}:`).join('\n');
    expect(read(keys)).toHaveLength(120_000);
    expect(read(`${keys}\nk7:`)).toBeUndefined();
  });
});

describe('a value in the card', () => {
  it.each([
    ['https://example.com/a?b=1', '<a href="https://example.com/a?b=1">https://example.com/a?b=1</a>'],
    ['2026-11-14', '<span class="frontmatter-date">2026-11-14</span>'],
    ['True', '<span data-value="true" class="frontmatter-boolean">True</span>'],
    ['3', '<span class="frontmatter-number">3</span>'],
    ['', '<span class="frontmatter-empty">Empty</span>'],
    ['[api, "rate limiting"]', '<ul class="frontmatter-chips"><li>api</li><li>rate limiting</li></ul>'],
    ['\n  rfc: a\n  ticket: b', '<dl><div><dt>rfc</dt><dd>a</dd></div><div><dt>ticket</dt><dd>b</dd></div></dl>'],
    ['\n  - name: a', '<ul class="frontmatter-list"><li><dl><div><dt>name</dt><dd>a</dd></div></dl></li></ul>'],
  ])('%j shows as its type', (yaml, html) => {
    expect(shown(yaml)).toBe(html);
  });

  it.each([
    ['a long item', `[api, ${'x'.repeat(25)}]`],
    ['an empty item', '\n  - api\n  -'],
    ['a nested list', '[api, [b]]'],
    ['an item over several lines', '\n  - api\n  - b\n    c'],
  ])('a list with %s is a row per item, not chips', (_, yaml) => {
    expect(shown(yaml)).toMatch(/^<ul class="frontmatter-list"><li>api<\/li><li>/);
  });
});
