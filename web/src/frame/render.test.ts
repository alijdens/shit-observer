import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it } from 'vitest';

import { foldProperties, LINE_CLASS } from './properties';
import { DIAGRAM_CLASS, FRONTMATTER_CLASS, headingAnchors, IMAGE_SRC, MERMAID_CLASS, renderMarkdown, TABLE_CLASS } from './render';
import type { SourceMap } from './sourceMap';

const source = [
  'Intro with **bold text** and a [link here](other.md) and `inline code` and an escaped \\* star.',
  '',
  '- first item',
  '- second item',
  '  continued',
  '',
  '| Name | Value |',
  '|------|-------|',
  '| alpha | beta |',
  '',
  '```js',
  'const x = 1;',
  '```',
  '',
  '1. step',
  '',
  '   ```py',
  '   print("hi")',
  '   ```',
  '',
  '<div class="raw">',
  '<p>raw <b>html</b> here</p>',
  '</div>',
  '',
  '```mermaid',
  'graph TD; A-->B',
  '```',
  '',
  'Last &amp; final.',
  '',
  '- [x] done ~~struck~~[^1]',
  '',
  '[^1]: A footnote.',
].join('\n');

let root: HTMLElement;
let map: SourceMap;

beforeEach(() => {
  document.body.replaceChildren();
  root = document.createElement('article');
  document.body.append(root);
  const r = renderMarkdown(source, document);
  root.append(r.fragment);
  map = r.map;
});

// The text node whose text is exactly text.
function textNode(text: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if ((n as Text).data === text) return n as Text;
  throw new Error(`no text node ${JSON.stringify(text)}`);
}

// Shows a Mermaid block's drawn diagram in place of its code, as the frame does once it's drawn.
function showDiagram(block: Element) {
  block.querySelector<HTMLElement>('.diagram-view')!.hidden = false;
  block.querySelector('pre')!.hidden = true;
}

// Selects from offset a of the text node from to offset b of the text node to, and returns the source
// range's quote.
function quote(from: string, a: number, to: string, b: number): string | undefined {
  const r = document.createRange();
  r.setStart(textNode(from), a);
  r.setEnd(textNode(to), b);
  const s = map.toSource(r);
  return s && source.slice(s.start, s.end);
}

describe('selections', () => {
  it('map one to one where the text equals its source, across bold and a link', () => {
    expect(quote('Intro with ', 6, 'bold text', 4)).toBe('with **bold');
    expect(quote('bold text', 5, 'link here', 4)).toBe('text** and a [link');
  });

  it('map inline code inside its backticks', () => {
    expect(quote('inline code', 0, 'inline code', 6)).toBe('inline');
    expect(quote(' and ', 1, 'inline code', 6)).toBe('and `inline');
  });

  it('snap to the edges of a text node that differs from its source, as with an escaped character', () => {
    expect(quote(' and an escaped * star.', 8, ' and an escaped * star.', 15)).toBe(' and an escaped \\* star.');
    expect(quote('Last & final.', 0, 'Last & final.', 4)).toBe('Last &amp; final.');
  });

  it('map within and across list items, past a soft line break whose indentation was removed', () => {
    expect(quote('first item', 0, 'first item', 5)).toBe('first');
    expect(quote('first item', 6, 'second item\ncontinued', 6)).toBe('item\n- second');
    expect(quote('second item\ncontinued', 7, 'second item\ncontinued', 21)).toBe('item\n  continued');
    const at = source.indexOf('continued');
    expect(map.toRange(at, at + 'cont'.length, document)!.range.toString()).toBe('cont');
  });

  it('map within and across table cells', () => {
    expect(root.querySelector(`.${TABLE_CLASS} > .table-view > table`)).not.toBeNull();
    expect(quote('alpha', 0, 'alpha', 5)).toBe('alpha');
    expect(quote('alpha', 2, 'beta', 2)).toBe('pha | be');
  });

  it('map code blocks one to one inside the fence, across highlighting and indentation', () => {
    expect(root.querySelector('code.hljs span')).not.toBeNull();
    expect(quote(' x = ', 1, '1', 1)).toBe('x = 1');
    const r = document.createRange();
    const code = root.querySelectorAll('pre code')[1];
    r.selectNodeContents(code);
    const s = map.toSource(r)!;
    expect(source.slice(s.start, s.end)).toBe('print("hi")');
  });

  it('take a raw HTML block whole', () => {
    expect(quote('html', 1, 'html', 3)).toBe('<div class="raw">\n<p>raw <b>html</b> here</p>\n</div>');
  });

  it('map a Mermaid diagram’s code exactly while it shows, and take the drawn diagram whole', () => {
    const block = root.querySelector(`.${MERMAID_CLASS}`)!;
    expect(quote('graph TD; A-->B\n', 2, 'graph TD; A-->B\n', 5)).toBe('aph');

    showDiagram(block);
    const drawn = block.querySelector(`.${DIAGRAM_CLASS}`)!;
    drawn.innerHTML = '<svg><text>A</text></svg>';
    const r = document.createRange();
    r.selectNodeContents(drawn.querySelector('text')!);
    const s = map.toSource(r)!;
    expect(source.slice(s.start, s.end)).toBe('```mermaid\ngraph TD; A-->B\n```');
  });

  it('start and end at the nearest mapped text when a boundary is between blocks', () => {
    const r = document.createRange();
    r.setStart(root, 0);
    r.setEnd(textNode('first item'), 5);
    const s = map.toSource(r)!;
    expect(source.slice(s.start, s.end)).toBe(source.slice(0, source.indexOf('first item') + 5));
  });

  it('map GitHub flavoured extras: task lists, strikethrough, footnotes', () => {
    expect(root.querySelector('input[type=checkbox]')).not.toBeNull();
    expect(quote('struck', 0, 'struck', 6)).toBe('struck');
    // The renderer adds a space before the back link, so the text differs from its source.
    expect(quote('A footnote. ', 2, 'A footnote. ', 10)).toBe('A footnote.');
  });

  it('cover nothing when collapsed', () => {
    expect(quote('alpha', 2, 'alpha', 2)).toBeUndefined();
  });
});

describe('frontmatter', () => {
  const md = '---\ntitle: Rate limits\nstages:\n  - api\n---\n# Body\n';

  function rendered(source: string, fromStart?: boolean) {
    const r = renderMarkdown(source, document, fromStart);
    root.replaceChildren(r.fragment);
    return { ...r, tags: Array.from(root.children, (c) => c.tagName) };
  }

  const source = (range: { start: number; end: number } | undefined, of: string) => range && of.slice(range.start, range.end);

  it('renders as one block, a line naming its keys over a closed card, under the heading the body starts with', () => {
    const { blocks, properties, tags } = rendered(md);
    expect(tags).toEqual(['H1', 'DIV']);
    const block = root.querySelector(`.${FRONTMATTER_CLASS}`)!;
    expect(blocks[0]).toEqual({ node: block, start: 0, end: md.indexOf('\n# Body') });
    expect(blocks[1].node.tagName).toBe('H1');
    expect(properties).toMatchObject({ start: 0, end: blocks[0].end });
    expect(properties!.node).toBe(block);
    const [line, card] = Array.from(block.children) as HTMLElement[];
    expect(line.tagName).toBe('BUTTON');
    expect(Array.from(line.children, (c) => c.textContent)).toEqual(['Properties', '2', 'title,stages']);
    expect([line.hidden, card.hidden]).toEqual([false, true]);
  });

  it('marks what lies in the closed card on its line, whole, and in the open card its own text', () => {
    const { map, properties } = rendered(md);
    const line = root.querySelector('button')!;
    const at = md.indexOf('api');
    expect(map.toRange(at, at + 3, document)!.blocks).toEqual([line]);
    foldProperties(properties!.node, true);
    const open = map.toRange(at, at + 3, document)!;
    expect(open.blocks).toEqual([]);
    expect(open.range.toString()).toBe('api');
    foldProperties(properties!.node, false);
    expect(map.toRange(at, at + 3, document)!.blocks).toEqual([line]);
  });

  it('takes the focus from the button pressed to the one in its place', () => {
    const { properties } = rendered(md);
    const [line, close] = root.querySelectorAll('button');
    line.focus();
    foldProperties(properties!.node, true);
    expect(document.activeElement).toBe(close);
    foldProperties(properties!.node, false);
    expect(document.activeElement).toBe(line);
  });

  it.each([
    ['\\n', md],
    ['\\r\\n', md.replace(/\n/g, '\r\n')],
  ])('maps a key or value selected in the open card to its exact text in the source, and back, with %s line ends', (_, source) => {
    const { map, properties } = rendered(source);
    foldProperties(properties!.node, true);
    for (const value of ['title', 'Rate limits', 'limits', 'api']) {
      const at = source.indexOf(value);
      const range = map.toRange(at, at + value.length, document)!.range;
      expect(range.toString()).toBe(value);
      expect(map.toSource(range)).toEqual({ start: at, end: at + value.length });
    }
  });

  it('maps a quoted value inside its quotes, and one with escapes or a block of text whole', () => {
    const md = '---\nplain: "two words"\nescaped: "a \\"b\\" c"\nsingle: \'it\'\'s\'\nblock: |\n  one\n    two\n---\n';
    const { map, properties } = rendered(md);
    foldProperties(properties!.node, true);
    const from = (text: string, a: number, b: number) => {
      const r = document.createRange();
      r.setStart(textNode(text), a);
      r.setEnd(textNode(text), b);
      return source(map.toSource(r), md);
    };
    expect(from('two words', 4, 9)).toBe('words');
    expect(from('a "b" c', 2, 5)).toBe('"a \\"b\\" c"');
    expect(from("it's", 0, 2)).toBe("'it''s'");
    expect(from('one\n  two', 0, 3)).toBe('|\n  one\n    two');
  });

  it('sets keys and values as text, never as HTML or markdown', () => {
    const { properties } = rendered('---\n"<b>k</b>": <img src=x onerror=alert(1)>\nbold: "**bold**"\nlist: [<i>a</i>]\n---\n');
    expect(properties!.node.querySelector('img, b, i, strong')).toBeNull();
    expect(Array.from(properties!.node.querySelectorAll('dt, dd'), (e) => e.textContent)).toEqual([
      '<b>k</b>',
      '<img src=x onerror=alert(1)>',
      'bold',
      '**bold**',
      'list',
      '<i>a</i>',
    ]);
  });

  it('shows open, with nothing to press, where it doesn’t fold', () => {
    root.replaceChildren(renderMarkdown(md, document, true, false).fragment);
    expect(root.querySelector('button, [hidden]')).toBeNull();
    expect(root.querySelector('dd')!.textContent).toBe('Rate limits');
  });

  it.each([
    ['a heading of any level', '### Body\n\nText.', ['H3', 'DIV', 'P']],
    ['a heading underlined', 'Body\n---\n', ['H2', 'DIV']],
    ['anything else', 'Text.\n\n# Body', ['DIV', 'P', 'H1']],
    ['nothing', '', ['DIV']],
  ])('goes by whether the body starts with %s', (_, body, tags) => {
    expect(rendered(`---\ntitle: a\n---\n\n${body}`).tags).toEqual(tags);
  });

  describe('with the author, last update and tags under the title', () => {
    const md = '---\ntags: [api, "relay"]\nupdated: 2026-12-02\nauthors:\n  - name: Dana\n  - name: Sam\nother: yes\n---\n\n# Title words\n\nBody text.\n';
    const place = (text: string) => ({ start: md.indexOf(text), end: md.indexOf(text) + text.length });
    const marked = (map: SourceMap, { start, end }: { start: number; end: number }) => {
      const r = map.toRange(start, end, document)!;
      return { texts: r.ranges.map((r) => r.toString()), blocks: r.blocks };
    };
    const date = () => root.querySelector('[title="2026-12-02"]')!.firstChild as Text;

    it('shows them over the line, and only the line without them', () => {
      rendered(md);
      const block = root.querySelector(`.${FRONTMATTER_CLASS}`)!;
      expect(Array.from(block.children, (c) => c.className)).toEqual(['frontmatter-byline', 'frontmatter-chips', 'frontmatter-line', 'frontmatter-card']);
      expect(block.children[0].textContent).toBe(`Dana, Sam · Updated ${date().data}`);
      expect(Array.from(block.children[1].children, (c) => c.textContent)).toEqual(['api', 'relay']);
      rendered('---\nother: yes\n---\n\n# Title\n');
      expect(Array.from(root.querySelector(`.${FRONTMATTER_CLASS}`)!.children, (c) => c.className)).toEqual(['frontmatter-line', 'frontmatter-card']);
    });

    it('maps each name, tag and the date to its value, and "Updated" and the separators to nothing', () => {
      const { map } = rendered(md);
      const within = (node: Text, a: number, b: number) => {
        const r = document.createRange();
        r.setStart(node, a);
        r.setEnd(node, b);
        return source(map.toSource(r), md);
      };
      expect(within(textNode('Dana'), 1, 3)).toBe('an');
      expect(within(textNode('relay'), 0, 5)).toBe('relay');
      expect(within(date(), 1, 3)).toBe('2026-12-02');
      for (const text of [', ', ' · ', 'Updated ']) expect(map.isText(textNode(text))).toBe(false);
    });

    it('keeps the part of a selection between the title and the properties on the side it was started from', () => {
      const { map } = rendered(md);
      const r = document.createRange();
      r.setStart(textNode('Title words'), 6);
      r.setEnd(textNode('Dana'), 2);
      expect(source(map.toSource(r), md)).toBe('words');
      expect(source(map.toSource(r, true), md)).toBe('Da');
    });

    it('marks a value shown there, not the closed card’s line, unless the passage holds more than it', () => {
      const { map } = rendered(md);
      const line = root.querySelector(`.${LINE_CLASS}`);
      expect(marked(map, place('Dana'))).toEqual({ texts: ['Dana'], blocks: [] });
      expect(marked(map, place('2026-12-02'))).toEqual({ texts: [date().data], blocks: [] });
      expect(marked(map, place('[api, "relay"]')).blocks).toEqual([]);
      expect(marked(map, place('tags: [api')).blocks).toEqual([line]);
      expect(marked(map, place('yes')).blocks).toEqual([line]);
    });

    it('marks a value in both places with the card open, and nothing between them', () => {
      const { map, properties } = rendered(md);
      foldProperties(properties!.node, true);
      expect(marked(map, place('relay'))).toEqual({ texts: ['relay', 'relay'], blocks: [] });
      expect(marked(map, place('2026-12-02'))).toEqual({ texts: [date().data, '2026-12-02'], blocks: [] });
    });

    it.each([false, true])('puts a point in the frontmatter in the properties, not on the title, the card open: %s', (open) => {
      const { map, properties } = rendered(md);
      foldProperties(properties!.node, open);
      for (const at of [0, md.indexOf('Dana'), md.indexOf('other'), md.indexOf('yes')]) {
        expect(properties!.node.contains(map.toPoint(at, document)!.range.startContainer)).toBe(true);
      }
      // A value shown over the closed card is there, not on the line.
      expect(map.toPoint(md.indexOf('Dana'), document)!.range.startContainer).toBe(textNode('Dana'));
    });

    it('puts text next to the date at either end of it, as it’s in other words than its source', () => {
      const { map } = rendered(md);
      const { start, end } = place('2026-12-02');
      expect(map.textPoint(start)).toEqual({ node: date(), offset: 0 });
      expect(map.textPoint(end)).toEqual({ node: date(), offset: date().length });
    });
  });

  it.each([
    ['invalid YAML', 'title: [a'],
    ['a repeated key', 'title: a\ntitle: b'],
    ['a key repeated in a group', 'links:\n  a: 1\n  a: 2'],
    ['nothing', ''],
    ['only a comment', '# nothing'],
    ['a list', '- a\n- b'],
    ['a text', 'just text'],
    ['an empty map', '{}'],
  ])('shows its source with a note when it holds %s, and the body after it', (_, yaml) => {
    const { map, tags } = rendered(`---\n${yaml}${yaml && '\n'}---\n# Body\n`);
    expect(tags).toEqual(['DIV', 'H1']);
    const block = root.querySelector(`.${FRONTMATTER_CLASS}`)!;
    expect(Array.from(block.children, (c) => c.textContent!.trimEnd())).toEqual(['Properties', yaml, "Couldn't read these properties"]);
    if (yaml) expect(map.toRange(4, 4 + yaml.length, document)!.range.toString()).toBe(yaml);
  });

  it('is markdown past the doc’s start, and in a passage from elsewhere', () => {
    expect(rendered(`Intro.\n\n${md}`).tags).toEqual(['P', 'HR', 'P', 'UL', 'HR', 'H1']);
    expect(rendered(md, false).tags).toEqual(['HR', 'P', 'UL', 'HR', 'H1']);
  });
});

describe('checklist items', () => {
  const checklist = [
    '- [ ] plain item text',
    '- [x] done with **bold** and `code` after',
    '- [ ]\ttabbed',
    '  - [x] nested item',
    '',
    '1. [ ] numbered item',
    '',
    '- outer',
    '  - inner',
  ].join('\n');

  let list: SourceMap;
  beforeEach(() => {
    root.replaceChildren();
    const r = renderMarkdown(checklist, document);
    root.append(r.fragment);
    list = r.map;
  });

  function quoted(r: Range): string | undefined {
    const s = list.toSource(r);
    return s && checklist.slice(s.start, s.end);
  }

  function within(text: string, a: number, b: number): string | undefined {
    const r = document.createRange();
    r.setStart(textNode(text), a);
    r.setEnd(textNode(text), b);
    return quoted(r);
  }

  it('map the text after the checkbox one to one, checked, unchecked, nested and numbered', () => {
    expect(within(' plain item text', 1, 11)).toBe('plain item');
    expect(within(' done with ', 1, 5)).toBe('done');
    expect(within('\ttabbed\n', 1, 7)).toBe('tabbed');
    expect(within(' nested item', 8, 12)).toBe('item');
    expect(within(' numbered item', 1, 9)).toBe('numbered');
  });

  it('map across the inline parts of an item', () => {
    const r = document.createRange();
    r.setStart(textNode(' done with '), 6);
    r.setEnd(textNode(' after'), 6);
    expect(quoted(r)).toBe('with **bold** and `code` after');
  });

  it('leave the checkbox and the whitespace around the text out of a selection of the whole line', () => {
    for (const [text, item] of [
      [' plain item text', 'plain item text'],
      ['\ttabbed\n', 'tabbed'],
      ['outer\n', 'outer'],
    ]) {
      const r = document.createRange();
      r.setStart(textNode(text).parentElement!, 0);
      r.setEndAfter(textNode(text));
      expect(quoted(r)).toBe(item);
    }
  });

  it('map a source range back to the text after the checkbox', () => {
    const start = checklist.indexOf('item text');
    expect(list.toRange(start, start + 4, document)!.range.toString()).toBe('item');
  });
});

describe('heading ids', () => {
  function ids(md: string): string[] {
    const div = document.createElement('div');
    div.append(renderMarkdown(md, document).fragment);
    return Array.from(div.querySelectorAll('h1, h2, h3, h4, h5, h6'), (h) => h.id);
  }

  it('follow GitHub’s slugs: lowercase, spaces to hyphens, punctuation dropped, under GitHub’s prefix', () => {
    expect(ids('# Getting Started')).toEqual(['user-content-getting-started']);
    expect(ids('## What’s new? (v2.0) & more!')).toEqual(['user-content-whats-new-v20--more']);
    expect(ids('### snake_case and kebab-case')).toEqual(['user-content-snake_case-and-kebab-case']);
    expect(ids('# Café Ünïcode 日本語')).toEqual(['user-content-café-ünïcode-日本語']);
    expect(ids('#  Trailing spaces  ')).toEqual(['user-content-trailing-spaces']);
    expect(ids('# 🚀 Launch')).toEqual(['user-content--launch']);
  });

  it('take the text as it reads, through inline markup and raw HTML, leaving out images', () => {
    expect(ids('# The `render()` *call* and **more** [link](x.md)')).toEqual(['user-content-the-render-call-and-more-link']);
    expect(ids('# A <b>bold</b> word ![pic](p.png)')).toEqual(['user-content-a-bold-word-']);
  });

  it('number repeats from -1, skipping an id another heading already has', () => {
    expect(ids('# Notes\n\n# Notes\n\n# Notes')).toEqual(['user-content-notes', 'user-content-notes-1', 'user-content-notes-2']);
    expect(ids('# Notes 1\n\n# Notes\n\n# Notes')).toEqual(['user-content-notes-1', 'user-content-notes', 'user-content-notes-2']);
  });

  it('are given to setext headings and those in lists and quotes, and not to raw HTML headings', () => {
    expect(ids('Title\n=====\n\n- ## In a list\n\n> ### In a quote\n\n<h2>Raw</h2>')).toEqual([
      'user-content-title',
      'user-content-in-a-list',
      'user-content-in-a-quote',
      '',
    ]);
  });

  it('are the same for the source view, with where each heading starts', () => {
    const md = 'Intro\n\n## Usage\n\n- ## Usage\n';
    expect(headingAnchors(md)).toEqual([
      { id: 'user-content-usage', start: md.indexOf('## Usage') },
      { id: 'user-content-usage-1', start: md.lastIndexOf('## Usage') },
    ]);
  });

  it('link footnote references and their footnotes both ways', () => {
    const div = document.createElement('div');
    div.append(renderMarkdown('Text[^note].\n\n[^note]: A footnote.', document).fragment);
    const ref = div.querySelector('a[data-footnote-ref]')!;
    const back = div.querySelector('a[data-footnote-backref]')!;
    expect(div.querySelector(ref.getAttribute('href')!)).toBe(div.querySelector('li'));
    expect(div.querySelector(back.getAttribute('href')!)).toBe(ref);
  });
});

describe('source ranges', () => {
  function rendered(text: string) {
    const start = source.indexOf(text);
    return map.toRange(start, start + text.length, document);
  }

  it('map back to the rendered text', () => {
    expect(rendered('bold text')!.range.toString()).toBe('bold text');
    expect(rendered('x = 1')!.range.toString()).toBe('x = 1');
    expect(rendered('ha | be')!.range.toString()).toBe('ha\nbe');
  });

  it('cover a block whole and name it', () => {
    const r = rendered('<b>html</b>')!;
    expect(r.blocks).toEqual([root.querySelector('div.raw')]);
    expect(r.range.toString()).toContain('raw html here');
  });

  it('cover the view of a Mermaid diagram that shows: its code exactly, or the drawn diagram whole', () => {
    const block = root.querySelector(`.${MERMAID_CLASS}`)!;
    let r = rendered('TD; A')!;
    expect(r.range.toString()).toBe('TD; A');
    expect(r.blocks).toEqual([]);

    showDiagram(block);
    r = rendered('TD; A')!;
    expect(r.blocks).toEqual([block.querySelector(`.${DIAGRAM_CLASS}`)]);
    expect(r.range.toString()).not.toContain('graph');
  });

  it('cover nothing outside the rendered text', () => {
    expect(map.toRange(source.length, source.length + 5, document)).toBeUndefined();
  });
});

it('gives no image a src to load but a data: URL, keeping the src the doc wrote for the frame to draw', () => {
  const md = '![a](diagram.png) ![b](https://example.com/b.png "B") <img src="raw.png" srcset="raw-2x.png 2x" alt="c"> ![d](data:image/png;base64,iVBO)';
  const root = document.createElement('div');
  root.append(renderMarkdown(md, document).fragment);
  const imgs = [...root.querySelectorAll('img')].map((i) => [i.getAttribute('src'), i.getAttribute(IMAGE_SRC), i.getAttribute('srcset')]);
  expect(imgs).toEqual([
    [null, 'diagram.png', null],
    [null, 'https://example.com/b.png', null],
    [null, 'raw.png', null],
    ['data:image/png;base64,iVBO', null, null],
  ]);
});

// The cases the instance runs too, which gives a guest the images the doc embeds and no other file, so both find
// the same ones.
describe('the images a doc embeds', () => {
  const { cases } = JSON.parse(readFileSync('../internal/reviews/testdata/embedded-images.json', 'utf8')) as {
    cases: { name: string; doc: string; images: string[] }[];
  };
  it.each(cases)('$name', ({ doc, images }) => {
    const found = [...renderMarkdown(doc, document).fragment.querySelectorAll(`img[${IMAGE_SRC}]`)].map((i) => i.getAttribute(IMAGE_SRC));
    expect([...new Set(found)]).toEqual(images);
  });
});
