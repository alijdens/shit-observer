// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { liveChanges } from './liveChanges';

// The glows as the newer text they hold, and the removals with the newer text that follows where they were.
function changes(older: string, newer: string) {
  const { glows, removals } = liveChanges(older, newer);
  return {
    glows: glows.map((g) => newer.slice(g.start, g.end)),
    removals: removals.map((r) => ({ text: r.text, before: newer.slice(r.at), inline: r.inline })),
  };
}

const glows = (...texts: string[]) => ({ glows: texts, removals: [] });

describe('liveChanges', () => {
  it.each([
    ['nothing between equal docs', '# T\n\nText.\n', '# T\n\nText.\n'],
    ['nothing for a paragraph wrapped anew', 'one two\nthree\n', 'one\ntwo three\n'],
    ['nothing for a quote wrapped anew', '> one two\n> three\n', '> one\n> two three\n'],
    ['nothing for blank lines alone', 'a\n\nb\n', 'a\n\n\n\nb\n'],
    ['nothing for frontmatter written another way', '---\ntitle: "x"\ntags: [a, b]\n---\n', "---\ntitle: 'x'\ntags:\n  - a\n  - b\n---\n"],
    ['nothing for an empty item added to a list of the frontmatter', '---\ntags:\n  - a\n---\n', '---\ntags:\n  - a\n  -\n---\n'],
    ['nothing for markup that looks the same', '*x* and __y__\n', '_x_ and **y**\n'],
  ])('finds %s', (_, older, newer) => {
    expect(changes(older, newer)).toEqual(glows());
  });

  it.each([
    ['a word in place of another', 'The cat sat.\n', 'The dog sat.\n', ['dog']],
    ['words added', 'The cat sat.\n', 'The old cat sat down.\n', ['old', 'down']],
    ['fewer words in place of more', 'We use Redis for speed.\n', 'We use Valkey.\n', ['Valkey']],
    ['a word in a heading', '## The plan\n', '## The design\n', ['design']],
    ['a word in a list item, the others left', '- one\n- two\n', '- one\n- three\n', ['three']],
    ['a word on a later line of a list item', '- one\n  two cat\n', '- one\n  two dog\n', ['dog']],
    ['a word on a later line of a quote', '> one\n> two cat\n', '> one\n> two dog\n', ['dog']],
    ['a table cell', '| a | b |\n| - | - |\n| 1 | 2 |\n', '| a | b |\n| - | - |\n| 1 | 5 |\n', ['5']],
    ['an empty table cell filled', '| a | b |\n| - | - |\n| 1 |  |\n', '| a | b |\n| - | - |\n| 1 | 5 |\n', ['5']],
    ['a word now emphasized', 'say *x* now\n', 'say **x** now\n', ['x']],
    ['a word now struck', 'say x now\n', 'say ~~x~~ now\n', ['x']],
    ['a word now code', 'run make now\n', 'run `make` now\n', ['make']],
    ['a word now in an HTML element', 'x squared\n', 'x <sup>squared</sup>\n', ['squared']],
    ['the text of a link with another URL', 'see [the spec](a.md) here\n', 'see [the spec](b.md) here\n', ['the spec']],
    ['the text of a link whose definition changed', 'see [the spec][s]\n\n[s]: a.md\n', 'see [the spec][s]\n\n[s]: b.md\n', ['the spec']],
    ['an image with another source', 'a ![x](a.png) b\n', 'a ![x](b.png) b\n', ['![x](b.png)']],
    ['a word after an entity and an escape', 'a &amp; \\* cat\n', 'a &amp; \\* dog\n', ['dog']],
    ['the lines of a code block', '```js\nconst a = 1;\nkeep();\n```\n', '```js\nconst a = 2;\nkeep();\nmore();\n```\n', ['const a = 2;', 'more();']],
    ['a value of the frontmatter', '---\ntitle: x\ntags:\n  - a\n---\n\nText.\n', '---\ntitle: x\ntags:\n  - b\n---\n\nText.\n', ['b']],
    ['a key of the frontmatter in place of another', '---\ntitle: x\ndate: y\n---\n', '---\ntitle: x\nupdated: y\n---\n', ['updated: y']],
    ['a line of frontmatter that can’t be read', '---\ntitle: [x\nkind: a\n---\n', '---\ntitle: [x\nkind: b\n---\n', ['kind: b']],
    ['a line of an indented code block in a list', '- x\n\n  ```\n  a\n  ```\n', '- x\n\n  ```\n  b\n  ```\n', ['b']],
  ])('glows %s', (_, older, newer, want) => {
    expect(changes(older, newer)).toEqual(glows(...want));
  });

  it.each([
    ['a paragraph split in two', 'One. Two.\n', 'One.\n\nTwo.\n', ['One.', 'Two.']],
    ['two paragraphs made one', 'One.\n\nTwo.\n', 'One. Two.\n', ['One. Two.']],
    ['a paragraph turned into a list', 'One, two.\n', '- One\n- two\n', ['One', 'two']],
    ['a heading of another level', '# Title\n', '## Title\n', ['## Title']],
    ['a task ticked', '- [ ] ship\n', '- [x] ship\n', ['ship']],
    ['a paragraph added', 'a\n', 'a\n\nNew one.\n', ['New one.']],
    ['a table row added above one with the same first cell', '| h | i |\n| - | - |\n| A | p |\n', '| h | i |\n| - | - |\n| A | q |\n| A | p |\n', ['| A ', '| q |']],
    ['a diagram whose source changed', '```mermaid\ngraph TD; A-->B\n```\n', '```mermaid\ngraph TD; A-->C\n```\n', ['```mermaid\ngraph TD; A-->C\n```']],
    ['raw HTML that changed', '<div>old</div>\n', '<div>new</div>\n', ['<div>new</div>']],
  ])('glows whole %s, with no removal', (_, older, newer, want) => {
    expect(changes(older, newer)).toEqual(glows(...want));
  });

  it.each([
    ['words from a paragraph', 'The very old cat.\n', 'The cat.\n', 'very old', ' cat.\n'],
    ['the words a paragraph starts with', 'Well, the cat.\n', 'the cat.\n', 'Well,', 'the cat.\n'],
    ['marked up words, as they read', 'A **big** cat.\n', 'A cat.\n', 'big', ' cat.\n'],
    ['a line from a code block', '```\na\nb\nc\n```\n', '```\na\nc\n```\n', 'b', '\nc\n```\n'],
    // Where the lines were, before the closing fence.
    ['all the lines of a code block', '```\na\nb\n```\n', '```\n```\n', 'a\nb', '```\n'],
    // Inside the cell, past the pipe it starts at.
    ['the text of a table cell', '| a | b |\n| - | - |\n| 1 | 2 |\n', '| a | b |\n| - | - |\n| 1 |  |\n', '2', '  |\n'],
  ])('removes %s inline', (_, older, newer, text, before) => {
    expect(changes(older, newer)).toEqual({ glows: [], removals: [{ text, before, inline: true }] });
  });

  // Each run with its marks, the outermost first.
  it.each([
    ['with the space before them', 'The very old cat.\n', 'The cat.\n', [[' very old']]],
    ['with the space after them, at a paragraph’s start', 'Well, the cat.\n', 'the cat.\n', [['Well, ']]],
    ['with no space where there was none', 'cats, dogs.\n', 'cats.\n', [[', dogs']]],
    ['marked up', 'A **big *red*** `cat` here.\n', 'A here.\n', [[' '], ['big ', 'strong'], ['red', 'strong', 'emphasis'], [' '], ['cat', 'code']]],
    ['a link and a struck word', 'See [the doc](a.md) ~~now~~ please.\n', 'See please.\n', [[' '], ['the doc', 'link'], [' '], ['now', 'delete']]],
    ['an image as its alt text', 'A ![red dot](a.png) here.\n', 'A here.\n', [[' red dot']]],
    ['lines of code, each on its own', '```\na\n  b\nc\nd\n```\n', '```\na\nd\n```\n', [['\n  b\nc']]],
    ['lines of code at the block’s start', '```\na\nb\nc\n```\n', '```\nc\n```\n', [['a\nb\n']]],
  ])('reads struck words %s', (_, older, newer, want) => {
    expect(liveChanges(older, newer).removals.map((r) => r.struck?.runs.map((run) => [run.text, ...run.marks]))).toEqual([want]);
  });

  it('has nothing to strike for an image with no alt text', () => {
    expect(liveChanges('A ![](a.png) here.\n', 'A here.\n').removals).toMatchObject([{ inline: true, struck: undefined }]);
  });

  it.each([
    ['a paragraph', 'a\n\nGone.\n\nb\n', 'a\n\nb\n', 'Gone.\n', 'b\n'],
    ['the first paragraph', 'Gone.\n\nb\n', 'b\n', 'Gone.\n', 'b\n'],
    ['the last paragraph', 'a\n\nGone.\n', 'a\n', 'Gone.\n', ''],
    ['paragraphs next to each other, as one', 'a\n\nx\n\ny\n\nb\n', 'a\n\nb\n', 'x\n\ny\n', 'b\n'],
    ['a list item', '- a\n- gone\n- b\n', '- a\n- b\n', '- gone\n', '- b\n'],
    ['a nested item, without its indentation', '- a\n    - gone\n- b\n', '- a\n- b\n', '- gone\n', '- b\n'],
    ['a table row', '| h |\n| - |\n| 1 |\n| 2 |\n', '| h |\n| - |\n| 2 |\n', '| 1 |\n', '| 2 |\n'],
    ['a table row with the same first cell as the next', '| h | i |\n| - | - |\n| A | p |\n| A | q |\n', '| h | i |\n| - | - |\n| A | q |\n', '| A | p |\n', '| A | q |\n'],
  ])('removes %s as whole blocks', (_, older, newer, text, before) => {
    expect(changes(older, newer)).toEqual({ glows: [], removals: [{ text, before, inline: false }] });
  });

  // held is the block's source, when the removal is near the whole of it rather than a point in it.
  it.each([
    ['the last words of a list item', '- deploy on Friday after review\n- next\n', '- deploy on Friday\n- next\n', 'Friday\n- next\n', ''],
    ['the first words of a paragraph', 'Well, the cat.\n', 'the cat.\n', 'the cat.\n', ''],
    ['the last line of a code block', '```\na\nb\n```\n', '```\na\n```\n', 'a\n```\n', ''],
    ['the words after an image', 'see ![x](a.png) now\n', 'see ![x](a.png)\n', 'see ![x](a.png)\n', ''],
    ['all but an image', 'now ![x](a.png)\n', '![x](a.png)\n', '![x](a.png)\n', '![x](a.png)'],
    ['all the text of a table cell', '| a | b |\n| - | - |\n| 1 | 2 |\n', '| a | b |\n| - | - |\n| 1 |  |\n', '|  |\n', '|  |'],
  ])('places the removal of %s in the block that lost them', (_, older, newer, from, held) => {
    expect(liveChanges(older, newer).removals.map(({ near }) => ({ from: newer.slice(near.start), held: newer.slice(near.start, near.end) }))).toEqual([{ from, held }]);
  });

  it('has a key removed from the frontmatter go from its card, before the key after it or after the last', () => {
    const newer = '---\ntitle: x\ntags: [a]\n---\n\nText.\n';
    const removals = (older: string) => liveChanges(older, newer).removals.map((r) => [r.text, newer.slice(r.at), r.inline, r.property]);
    const row = (at: string, over: object) => ({ marks: [], removed: [{ part: 'row', at: newer.indexOf(at), ...over }] });
    expect(removals(newer.replace('tags', 'draft: true\ntags'))).toEqual([['draft: true', newer.slice(newer.indexOf('tags')), false, row('tags', { key: 'draft', text: 'true' })]]);
    expect(removals(newer.replace('[a]', '[a]\ndraft: true'))).toEqual([['draft: true', '---\n\nText.\n', false, row('tags', { after: true, key: 'draft', text: 'true' })]]);
  });

  it('keeps a removal and a replacement apart', () => {
    expect(changes('Gone.\n\nKept.\n\nThe cat.\n', 'Kept.\n\nThe dog.\n')).toEqual({
      glows: ['dog'],
      removals: [{ text: 'Gone.\n', before: 'Kept.\n\nThe dog.\n', inline: false }],
    });
  });

  it('counts offsets in UTF-16 code units', () => {
    expect(changes('😀 cat\n', '😀 dog\n')).toEqual(glows('dog'));
  });
});
