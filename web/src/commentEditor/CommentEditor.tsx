// A comment box that renders markdown as it is typed: markdown in, markdown out.
// It submits the form it is in on Ctrl+Enter or Cmd+Enter.
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { EditorState, Selection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import type { Node } from 'prosemirror-model';

import { docToMarkdown, markdownToDoc } from './markdown';
import { pasteProps } from './paste';
import { typingPlugins } from './typing';
import { views } from './views';

export interface CommentEditorHandle {
  // Takes the focus, with the caret at the document position at, at the end, or where it was.
  focus: (at?: number | 'end') => void;
  // The box's document and the caret's position in it.
  caret: () => { doc: Node; at: number };
  // Puts markdown in the box in the place of what it holds, unless that is it, keeping the focus. Undo doesn't
  // bring back what it held: the box's owner put it there, not the person typing.
  replace: (markdown: string) => void;
}

interface CommentEditorProps {
  // The markdown it starts with; from then on the box holds its own, and tells it on each change.
  initial: string;
  onChange: (markdown: string) => void;
  label: string;
  placeholder: string;
  shortcut: string;
  describedBy?: string;
  autoFocus?: boolean;
  ref?: Ref<CommentEditorHandle>;
}

const isBlank = (doc: Node) => doc.childCount === 1 && doc.firstChild!.type.name === 'paragraph' && doc.firstChild!.childCount === 0;

export function CommentEditor({ initial, onChange, label, placeholder, shortcut, describedBy, autoFocus, ref }: CommentEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(undefined);
  const changed = useRef(onChange);
  useEffect(() => {
    changed.current = onChange;
  }, [onChange]);
  const attributes = (state: EditorState): Record<string, string> => ({
    class: isBlank(state.doc) ? 'rich-text empty' : 'rich-text',
    role: 'textbox',
    'aria-multiline': 'true',
    'aria-label': label,
    'aria-keyshortcuts': shortcut,
    'aria-placeholder': placeholder,
    'data-placeholder': placeholder,
    tabindex: '0',
    ...(describedBy && { 'aria-describedby': describedBy }),
  });
  const [first] = useState({ initial, attributes, autoFocus });

  // Before what measures the box's height, and focused then, as a field with autoFocus is.
  useLayoutEffect(() => {
    const v: EditorView = new EditorView(host.current!, {
      state: EditorState.create({ doc: markdownToDoc(first.initial), plugins: typingPlugins() }),
      attributes: first.attributes,
      ...pasteProps,
      // Not handleKeyDown, which ProseMirror never calls for Enter on Android Chrome.
      handleDOMEvents: {
        keydown: (_, e) => {
          // The page's, to close what the box is in: ProseMirror would mark it handled.
          if (e.key === 'Escape') return true;
          if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.isComposing) return false;
          e.preventDefault();
          v.dom.closest('form')?.requestSubmit();
          return true;
        },
      },
      dispatchTransaction: (tr) => {
        v.updateState(v.state.apply(tr));
        if (tr.docChanged) changed.current(docToMarkdown(v.state.doc));
      },
    });
    view.current = v;
    views.set(v.dom, v);
    v.dispatch(v.state.tr.setSelection(Selection.atEnd(v.state.doc)));
    if (first.autoFocus) v.focus();
    return () => {
      views.delete(v.dom);
      v.destroy();
    };
  }, [first]);

  useLayoutEffect(() => view.current!.setProps({ attributes }));

  useImperativeHandle(
    ref,
    () => ({
      focus: (at) => {
        const v = view.current!;
        const { doc } = v.state;
        if (at !== undefined) v.dispatch(v.state.tr.setSelection(at === 'end' ? Selection.atEnd(doc) : Selection.near(doc.resolve(at))));
        v.focus();
      },
      caret: () => ({ doc: view.current!.state.doc, at: view.current!.state.selection.head }),
      replace: (markdown) => {
        const v = view.current!;
        if (docToMarkdown(v.state.doc) === markdown) return;
        // A new state rather than a transaction, which the history would undo.
        const doc = markdownToDoc(markdown);
        v.updateState(EditorState.create({ doc, plugins: v.state.plugins, selection: Selection.atEnd(doc) }));
      },
    }),
    [],
  );

  return <div ref={host} />;
}
