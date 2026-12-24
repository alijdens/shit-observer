// A block of the doc as the owner edits it where it reads (field.ts): the
// comment box's editor in the doc's flavour, drawn with the doc's own elements, so the doc's styles lay its
// words out where they were. It reads and writes the block's markdown as editor/rendered.ts says. Loaded
// with the first such edit, as Mermaid is with the first diagram.
import { EditorState, Selection, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import type { Node } from 'prosemirror-model';

import { docToMarkdown, markdownToDoc, type DocBlock } from '../commentEditor/markdown';
import { pastePropsOf } from '../commentEditor/paste';
import { docFlavour } from '../commentEditor/schema';
import { typingPlugins } from '../commentEditor/typing';
import { docBlock, keeps, type EditTarget } from '../editor/rendered';
import { isMac } from '../shortcuts';
import type { FieldText, FieldTextHooks } from './field';

// How target in source, with draft, is read and written.
export function blockOf(source: string, target: EditTarget, draft: string): DocBlock {
  return docBlock(source, target, draft);
}

// Whether what was typed in the field, which the page may not have had, comes back as typed. The page
// decided on the passage itself, as it was when the field opened.
export function stillOpens(source: string, target: EditTarget, typed: string): boolean {
  return keeps(typed, blockOf(source, target, typed));
}

export function renderedText(block: DocBlock): (doc: Document, hooks: FieldTextHooks) => FieldText {
  return (doc, hooks) => {
    const element = doc.createElement('div');
    element.className = 'doc-editor-rich';
    let readOnly = false;
    // The markdown of the doc last written, which a draft reported and a save both ask for.
    let written: { doc: Node; markdown: string } | undefined;
    const read = (markdown: string) => markdownToDoc(markdown, { flavour: docFlavour, block });
    const view: EditorView = new EditorView(element, {
      state: EditorState.create({ doc: read(''), plugins: typingPlugins(docFlavour, { diagrams: block.diagrams }) }),
      attributes: { class: 'doc-editor-rich-text', role: 'textbox', 'aria-multiline': 'true' },
      ...pastePropsOf(docFlavour),
      editable: () => !readOnly,
      handleDOMEvents: {
        // The field's (field.ts): ProseMirror would take them for its own. Not handleKeyDown, which
        // ProseMirror never calls for Enter on Android Chrome.
        keydown: (_, e) => e.key === 'Escape' || (e.key === 'Enter' && (isMac() ? e.metaKey : e.ctrlKey)),
      },
      dispatchTransaction(tr) {
        view.updateState(view.state.apply(tr));
        if (tr.docChanged) hooks.typed();
      },
    });
    view.dom.addEventListener('blur', () => hooks.blurred());
    const atEnd = () => view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)));

    return {
      element,
      rendered: true,
      kind: (name) => name,
      setName(name) {
        view.dom.setAttribute('aria-label', name);
      },
      markdown() {
        const { doc } = view.state;
        if (written?.doc !== doc) written = { doc, markdown: docToMarkdown(doc, block) };
        return written.markdown;
      },
      // A new state, which undo doesn't go back past: the page put it there, not the owner's typing.
      setMarkdown(markdown) {
        view.updateState(EditorState.create({ doc: read(markdown), plugins: view.state.plugins }));
      },
      setReadOnly(on) {
        readOnly = on;
        view.setProps({});
      },
      focus: () => view.focus(),
      focused: () => view.hasFocus(),
      caretToEnd: atEnd,
      keepCaret() {
        const { anchor, head } = view.state.selection;
        return () => {
          const { doc } = view.state;
          const at = (n: number) => doc.resolve(Math.min(n, doc.content.size));
          view.dispatch(view.state.tr.setSelection(TextSelection.between(at(anchor), at(head))));
        };
      },
      // It grows with what it holds by itself.
      fit() {},
      caretLine() {
        const { top, bottom } = view.coordsAtPos(view.state.selection.head);
        return { top, bottom };
      },
    };
  };
}
