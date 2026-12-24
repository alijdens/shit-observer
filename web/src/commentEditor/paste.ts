// Plain text pasted into the rendered editor, read as the markdown it would be typed as: in the doc's flavour,
// a pasted paragraph wrapped at 80 columns stays wrapped. Pasted HTML and drops go through the schema
// (ProseMirror's own parsing), which holds none of their scripts, styles or images.
import { Fragment, Slice, type Node } from 'prosemirror-model';
import type { EditorProps } from 'prosemirror-view';

import { markdownToDoc } from './markdown';
import { commentFlavour, type Flavour } from './schema';

export function pastedText(text: string, flavour: Flavour = commentFlavour): Slice {
  const blocks: Node[] = [];
  markdownToDoc(text, { indentedCode: false, flavour }).forEach((n) => blocks.push(n));
  const { nodes } = flavour.schema;
  const end = blocks.length - 1;
  // Reading it as markdown drops the spaces at its end, which a snippet pasted into a line needs.
  const trail = text.trim() ? /[ \t]*$/.exec(text)![0] : '';
  if (trail && blocks[end].type === nodes.paragraph) blocks[end] = blocks[end].copy(blocks[end].content.append(Fragment.from(flavour.schema.text(trail))));
  // A paragraph at either end joins the text around the caret.
  const open = (n: Node) => (n.type === nodes.paragraph ? 1 : 0);
  return new Slice(Fragment.from(blocks), open(blocks[0]), open(blocks[end]));
}

// A code editor's HTML is a div that keeps spaces, with a div per line: as blocks, each line would be a
// paragraph and lose its indentation, so its plain text is pasted instead.
const CODE_EDITOR = /<div\b[^>]*white-space:\s*pre\s*[;"']/i;

export function pastePropsOf(flavour: Flavour): Pick<EditorProps, 'clipboardTextParser' | 'handlePaste'> {
  return {
    clipboardTextParser: (text) => pastedText(text, flavour),
    handlePaste: (view, e) => {
      const data = e.clipboardData;
      // A code box takes the plain text by itself.
      if (!data || view.state.selection.$from.parent.type.spec.code || !CODE_EDITOR.test(data.getData('text/html'))) return false;
      const text = data.getData('text/plain');
      if (!text) return false;
      view.dispatch(view.state.tr.replaceSelection(pastedText(text, flavour)).scrollIntoView());
      return true;
    },
  };
}

export const pasteProps = pastePropsOf(commentFlavour);
