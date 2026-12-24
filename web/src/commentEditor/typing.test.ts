import { EditorState, Selection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { afterEach, describe, expect, it } from 'vitest';

import { docToMarkdown, markdownToDoc } from './markdown';
import { pasteProps } from './paste';
import { typingPlugins } from './typing';

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function box(markdown = ''): EditorView {
  const doc = markdownToDoc(markdown);
  const view = new EditorView(document.body, {
    state: EditorState.create({ doc, plugins: typingPlugins(), selection: Selection.atEnd(doc) }),
    ...pasteProps,
  });
  views.push(view);
  return view;
}

function press(view: EditorView, key: string, modifiers: KeyboardEventInit = {}) {
  view.someProp('handleKeyDown', (f) => f(view, new KeyboardEvent('keydown', { key, ...modifiers })));
}

// Types keys as a keyboard does: a newline is Enter, ⇧ Shift+Enter, ⌫ Backspace.
function type(view: EditorView, keys: string): EditorView {
  for (const key of keys) {
    if (key === '\n') press(view, 'Enter');
    else if (key === '⇧') press(view, 'Enter', { shiftKey: true });
    else if (key === '⌫') press(view, 'Backspace');
    else {
      const { from, to } = view.state.selection;
      const insert = () => view.state.tr.insertText(key, from, to);
      if (!view.someProp('handleTextInput', (f) => f(view, from, to, key, insert))) view.dispatch(insert());
    }
  }
  return view;
}

const written = (view: EditorView) => docToMarkdown(view.state.doc);
// jsdom has no ClipboardEvent, which pasting by hand makes without one.
const pasteText = (view: EditorView, text: string) => view.pasteText(text, new Event('paste') as ClipboardEvent);
const pasteHTML = (view: EditorView, html: string) => view.pasteHTML(html, new Event('paste') as ClipboardEvent);
// The blocks of the box, by their types and texts.
const blocks = (view: EditorView) => view.state.doc.content.content.map((n) => [n.type.name, n.textContent]);

describe('typing markdown in the box', () => {
  it.each([
    ['``` and Enter as a code box', '```\nx = *1*', 'code_block', '```\nx = *1*\n```'],
    ['``` with a language', '```js\nlet a', 'code_block', '```js\nlet a\n```'],
    ['# as a heading', '# Title', 'heading', '# Title'],
    ['## as a heading', '## Title', 'heading', '## Title'],
    ['### as a heading', '### Title', 'heading', '### Title'],
    ['- as a list, which Enter continues', '- a\nb', 'bullet_list', '- a\n- b'],
    ['* as a list', '* a', 'bullet_list', '- a'],
    ['1. as a numbered list', '1. a\nb', 'ordered_list', '1. a\n2. b'],
    ['> as a quote', '> a', 'blockquote', '> a'],
  ])('takes %s', (_, keys, node, markdown) => {
    const view = type(box(), keys);
    expect(view.state.doc.childCount).toBe(1);
    expect(view.state.doc.firstChild!.type.name).toBe(node);
    expect(written(view)).toBe(markdown);
  });

  it.each([
    ['bold', 'a **b c** d', 'a b c d', 'a **b c** d'],
    ['italics', 'a _b_ d', 'a b d', 'a _b_ d'],
    ['inline code', 'run `make x` now', 'run make x now', 'run `make x` now'],
    ['a link', 'see [the spec](docs/a_(b).md) now', 'see the spec now', 'see [the spec](docs/a_\\(b\\).md) now'],
  ])('takes %s, the marks going', (_, keys, text, markdown) => {
    const view = type(box(), keys);
    expect(view.state.doc.textContent).toBe(text);
    expect(markdownToDoc(written(view)).toJSON()).toEqual(view.state.doc.toJSON());
    expect(written(view).replace(/\\/g, '')).toBe(markdown.replace(/\\/g, ''));
  });

  it.each(['snake_case_', 'a*b*', '![x](y.png)', '`**a**`', '#### four', '2. two', '| a | b |'])('leaves %s as typed', (keys) => {
    const view = type(box(), keys);
    expect(blocks(view)).toEqual([['paragraph', keys === '`**a**`' ? '**a**' : keys]]);
  });

  it('leaves a list on Enter on an empty item', () => {
    expect(written(type(box(), '- a\n\nafter'))).toBe('- a\n\nafter');
    expect(blocks(type(box(), '- \nafter'))).toEqual([['paragraph', 'after']]);
  });

  it('starts a paragraph on Enter and breaks the line on Shift+Enter', () => {
    expect(written(type(box(), 'a\nb⇧c'))).toBe('a\n\nb\nc');
  });

  it('opens a code box on the line after a line break, and in a list item', () => {
    expect(written(type(box(), 'a⇧```\nx'))).toBe('a\n\n```\nx\n```');
    expect(written(type(box(), '- ```\nx'))).toBe('- ```\n  x\n  ```');
  });

  it('keeps a heading to one line, the lines after it a paragraph', () => {
    const view = type(box(), 'a⇧b');
    view.dispatch(view.state.tr.setSelection(Selection.atStart(view.state.doc)));
    expect(written(type(view, '# '))).toBe('# a\n\nb');
    const pasted = box();
    pasteHTML(pasted, '<h2>c<br>d</h2>');
    expect(written(pasted)).toBe('## c\n\nd');
  });

  it.each([
    ['a line of ```', '```\na\n```\nafter'],
    ['two empty lines', '```\na\n\n\nafter'],
  ])('leaves a code box on Enter after %s', (_, keys) => {
    expect(written(type(box(), keys))).toBe('```\na\n```\n\nafter');
  });

  it('keeps a code box’s newlines, and Down at its end leaves it', () => {
    const view = type(box(), '```\na\n\nb');
    press(view, 'ArrowDown');
    expect(written(type(view, 'after'))).toBe('```\na\n\nb\n```\n\nafter');
  });

  it.each([
    ['# ', '# '],
    ['- ', '- '],
    ['1. ', '1. '],
    ['> ', '> '],
    ['**b**', '**b**'],
    ['_b_', '_b_'],
    ['`b`', '`b`'],
    ['[a](b)', '[a](b)'],
    ['```js\n', '```js'],
  ])('takes %j back to its marks on Backspace right after', (keys, typed) => {
    const view = type(box(), `${keys}⌫`);
    expect(blocks(view)).toEqual([['paragraph', typed]]);
    expect(view.state.selection.head).toBe(typed.length + 1);
  });

  it('makes an empty code box or a heading’s start a paragraph on Backspace', () => {
    expect(blocks(type(box('```\n```'), '⌫'))).toEqual([['paragraph', '']]);
    const heading = box('# a');
    heading.dispatch(heading.state.tr.setSelection(Selection.atStart(heading.state.doc)));
    expect(blocks(type(heading, '⌫'))).toEqual([['paragraph', 'a']]);
  });

  it.each([
    'see [spec](docs/_drafts_/x.md)',
    'see [spec](docs/**a**/x.md)',
    'https://a.test/_next_/x',
    'www.a.test/**b**',
    'http://x.io**a**',
    'http://x.io[spec](x.md)',
  ])('leaves what is in an address or a link’s destination: %s', (keys) => {
    const view = type(box(), keys);
    const text = keys.startsWith('see') ? 'see spec' : keys;
    expect(view.state.doc.textContent).toBe(text);
    if (keys.startsWith('see')) expect(written(view)).toContain(keys.includes('_drafts_') ? 'docs/_drafts_/x.md' : 'docs/**a**/x.md');
  });

  it('marks what follows an address on the line after it', () => {
    expect(written(type(box(), 'https://a.test⇧**b**'))).toBe('https://a.test\n**b**');
  });
});

describe('pasting into the box', () => {
  it('reads plain text as the markdown it would be typed as', () => {
    const view = box('before ');
    pasteText(view, '**b** and\n\n- a\n- b\n\n| x |\n|---|');
    expect(written(view)).toBe('before**b** and\n\n- a\n- b\n\n\\| x |\n\\|---|');
    expect(view.dom.querySelector('strong')).toHaveTextContent('b');
  });

  it.each([
    ['a function', 'def f(x):\n    if x:\n        return 1', 'def f(x):\n&#x20;   if x:\n&#x20;       return 1'],
    ['a blank line in it', 'def f():\n    a = 1\n\n    return a', 'def f():\n&#x20;   a = 1\n\n&#x20;   return a'],
    ['every line indented', '  at f (a.js:1)\n  at g (a.js:2)', '&#x20; at f (a.js:1)\n&#x20; at g (a.js:2)'],
    ['an indented comment', 'def f():\n    # add one\n    return 1', 'def f():\n&#x20;   \\# add one\n&#x20;   return 1'],
    ['an indented comment after a blank line', 'a:\n\n    # b', 'a:\n\n&#x20;   \\# b'],
    ['a snippet indented throughout, with a blank line', '    a = 1\n\n    b = 2', '&#x20;   a = 1\n\\\n&#x20;   b = 2'],
    ['the end of a block', '        return 1\n    }\n}', '&#x20;       return 1\n&#x20;   }\n}'],
    ['an indented line before a blank line', '    a\n\nb', 'a\n\nb'],
  ])('keeps the indentation of %s', (_, text, markdown) => {
    const view = box();
    pasteText(view, text);
    expect(view.state.doc.content.content.map((n) => n.textBetween(0, n.content.size, '', '\n')).join('\n\n')).toBe(text);
    expect(written(view)).toBe(markdown);
  });

  it('takes a code editor’s plain text, not its line per block', () => {
    const view = box();
    const code = type(box(), '```\n');
    const data: Record<string, string> = {
      'text/html': '<div style="color: #000;white-space: pre;"><div><span>a:</span></div><div><span>  b: 1</span></div></div>',
      'text/plain': 'a:\n  b: 1',
    };
    const event = Object.assign(new Event('paste'), { clipboardData: { getData: (type: string) => data[type] ?? '' } });
    view.pasteHTML(data['text/html'], event as unknown as ClipboardEvent);
    expect(written(view)).toBe('a:\n&#x20; b: 1');
    // A code box is pasted the plain text.
    code.pasteText(data['text/plain'], event as unknown as ClipboardEvent);
    expect(written(code)).toBe('```\na:\n  b: 1\n```');
  });

  it('keeps a code box’s info to one line', () => {
    const view = box();
    pasteHTML(view, '<pre data-info="a b&#10;c">x</pre>');
    expect(written(view)).toBe('```a b c\nx\n```');
  });

  it('keeps the spaces at the ends of a snippet pasted into a line', () => {
    const view = box('ab');
    view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(2))));
    pasteText(view, ' x ');
    expect(written(view)).toBe('a x b');
  });

  it('doesn’t double the spaces at the end of an indented snippet', () => {
    const view = box();
    pasteText(view, '    x ');
    expect(view.state.doc.textContent).toBe('    x ');
  });

  it('pastes into a code box as it is', () => {
    const view = type(box(), '```\n');
    pasteText(view, '**a**\n  b');
    expect(written(view)).toBe('```\n**a**\n  b\n```');
  });

  it('keeps of HTML its paragraphs, lists, code, emphasis and links, and none of its scripts, styles or images', () => {
    const view = box();
    pasteHTML(
      view,
      '<script>window.pwned = 1</script><style>body { color: red }</style>' +
        '<p onclick="x()">a <b>bold</b> <i>it</i> <code>c</code> <a href="https://x.test/">link</a><img src="https://x.test/i.png" onerror="x()"></p>' +
        '<ul><li>one</li></ul><pre><code class="language-js">let a;</code></pre>' +
        '<iframe src="https://x.test/"></iframe><table><tbody><tr><td>cell</td></tr></tbody></table>',
    );
    expect(written(view)).toBe('a **bold** _it_ `c` [link](https://x.test/)\n\n- one\n\n```js\nlet a;\n```\n\ncell');
    expect(document.querySelectorAll('script, style, iframe, table, img[src], [onclick], [onerror], a[href]')).toHaveLength(0);
    expect(view.dom.textContent).not.toMatch(/pwned|color: red/);
  });
});
