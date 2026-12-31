// The editor behind each comment box on the page, by its element, for what gives a box the focus from outside its
// thread, and what writes into one without a keyboard: the landing page's demo, and tests.
import { Selection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import { markdownToDoc } from './markdown';

export const views = new WeakMap<Element, EditorView>();

// Puts markdown in the box in the place of what it holds, the caret at its end.
export function replaceMarkdown(box: Element, markdown: string): void {
  const view = views.get(box)!;
  const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, markdownToDoc(markdown).content);
  view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)));
}
