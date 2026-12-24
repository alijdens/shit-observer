// How tests write in a comment box and read it, since it is no field with a value.
import { act } from '@testing-library/react';
import { Selection, TextSelection } from 'prosemirror-state';

import { docToMarkdown } from './markdown';
import { replaceMarkdown, views } from './views';

// Puts text in the box in the place of what it holds.
export function typeInBox(box: Element, text: string): void {
  act(() => replaceMarkdown(box, text));
}

export function boxMarkdown(box: Element): string {
  return docToMarkdown(views.get(box)!.state.doc);
}

export function caretAtEnd(box: Element): boolean {
  const { state } = views.get(box)!;
  return state.selection.head === Selection.atEnd(state.doc).head;
}

// Puts the box's caret at the position at of its document.
export function putCaret(box: Element, at: number): void {
  const view = views.get(box)!;
  act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at))));
}
