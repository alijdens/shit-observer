import { EditorState, Selection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { afterEach, describe, expect, it } from 'vitest';

import { docToMarkdown, markdownToDoc, NEW_BLOCK, type DocBlock } from './markdown';
import { pastePropsOf } from './paste';
import { docFlavour } from './schema';
import { typingPlugins } from './typing';

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function editor(markdown = '', block: DocBlock = NEW_BLOCK): EditorView {
  const doc = markdownToDoc(markdown, { flavour: docFlavour, block });
  const view = new EditorView(document.body, {
    state: EditorState.create({ doc, plugins: typingPlugins(docFlavour, { diagrams: block.diagrams }), selection: Selection.atEnd(doc) }),
    ...pastePropsOf(docFlavour),
  });
  views.push(view);
  return view;
}

function press(view: EditorView, key: string, modifiers: KeyboardEventInit = {}) {
  view.someProp('handleKeyDown', (f) => f(view, new KeyboardEvent('keydown', { key, ...modifiers })));
}

// Types keys as a keyboard does: a newline is Enter, ⇧ Shift+Enter.
function type(view: EditorView, keys: string): EditorView {
  for (const key of keys) {
    if (key === '\n') press(view, 'Enter');
    else if (key === '⇧') press(view, 'Enter', { shiftKey: true });
    else {
      const { from, to } = view.state.selection;
      const insert = () => view.state.tr.insertText(key, from, to);
      if (!view.someProp('handleTextInput', (f) => f(view, from, to, key, insert))) view.dispatch(insert());
    }
  }
  return view;
}

describe('typing in a block of the doc', () => {
  it.each<[string, string, Partial<DocBlock>, string]>([
    ['#### as a heading of level 4', '#### Four', {}, '#### Four'],
    ['###### as a heading of level 6', '###### Six', {}, '###### Six'],
    ['3. as a list numbered from 3', '3. a\nb', {}, '3. a\n4. b'],
    ['3) as a list numbered from 3', '3) a', {}, '3. a'],
    ['a number, written as the block has it', '5. a', { delimiter: ')' }, '5) a'],
    ['+ as a list', '+ a', {}, '- a'],
    ['a bullet, written as the block has it', '- a', { bullet: '*' }, '* a'],
    ['*x* as italics', 'some *word*', {}, 'some _word_'],
    ['italics, written as the block has them', 'some _word_', { emphasis: '*' }, 'some *word*'],
    ['**x** as bold', 'some **word**', {}, 'some **word**'],
    ['text with no escape it doesn’t need', 'wait ~13s, [...] or snake_case', {}, 'wait ~13s, [...] or snake_case'],
    ['Shift+Enter as a break written with a backslash', 'one⇧two', {}, 'one\\\ntwo'],
    ['``` and a language as code', '```js\nlet a', {}, '```js\nlet a\n```'],
    ['```mermaid as text, since the doc would draw it', '```mermaid\ngraph', {}, '\\```mermaid\n\ngraph'],
    ['```mermaid in new text as a code box, which the doc draws once saved', '```mermaid\ngraph TD', { diagrams: true }, '```mermaid\ngraph TD\n```'],
    ['paragraphs as blocks of their own', 'one\ntwo', {}, 'one\n\ntwo'],
  ])('takes %s', (_, keys, marks, markdown) => {
    const block = { ...NEW_BLOCK, ...marks };
    expect(docToMarkdown(type(editor('', block), keys).state.doc, block)).toBe(markdown);
  });

  it.each<[string, string, string]>([
    ['another item on Enter after text, and a paragraph after an empty one', '3. ', '3. a\n4. b\n\nAfter.'],
    ['the same at a nested item’s indent', '  - ', '  - a\n  - b\n\n  After.'],
  ])('takes in a new item %s', (_, marker, markdown) => {
    const block = { ...NEW_BLOCK, indent: /^ */.exec(marker)![0], diagrams: true };
    expect(docToMarkdown(type(editor(marker, block), 'a\nb\n\nAfter.').state.doc, block)).toBe(markdown);
  });

  it('leaves a new item’s list on Enter right away, what follows a paragraph', () => {
    const block = { ...NEW_BLOCK, diagrams: true };
    expect(docToMarkdown(type(editor('3. ', block), '\nAfter.').state.doc, block)).toBe('After.');
  });

  it('keeps a pasted paragraph’s line breaks where they are', () => {
    const view = editor('Before.');
    view.pasteText(' A pasted paragraph\nwrapped at 80 columns.', new Event('paste') as ClipboardEvent);
    expect(docToMarkdown(view.state.doc)).toBe('Before. A pasted paragraph\nwrapped at 80 columns.');
  });

  it('draws blocks with the doc’s own elements', () => {
    const view = editor('## Title\n\n> quoted\n> lines\n\n- item\n\n1. one');
    expect(view.dom.innerHTML).toBe(
      '<h2>Title</h2><blockquote><p>quoted<span class="soft-break" contenteditable="false"> </span>lines</p></blockquote><ul><li><p>item</p></li></ul><ol><li><p>one</p></li></ol>',
    );
  });
});
