// How the rendered editor takes keys: markdown typed turns into what it renders as, the marks going as they
// apply, and Backspace right after brings them back.
import { baseKeymap, chainCommands, exitCode, newlineInCode, setBlockType } from 'prosemirror-commands';
import { history, redo, undo } from 'prosemirror-history';
import { InputRule, inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from 'prosemirror-inputrules';
import { keymap } from 'prosemirror-keymap';
import type { MarkType, Node } from 'prosemirror-model';
import { liftListItem, splitListItem } from 'prosemirror-schema-list';
import { Plugin, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { canSplit } from 'prosemirror-transform';

import { ENDS_IN_ADDRESS } from './markdown';
import { commentFlavour, docFlavour, flavourOf, type Flavour } from './schema';

// A rule for marks written inline. It puts the text being typed, which isn't in the doc yet, in first, so
// that undoing the rule takes it back with the rest, and then edit marks the match, which starts at start
// and ends at end. Not after a backtick still open, as what follows it is code, nor in a bare address or a
// link's destination, whose characters aren't marks.
function inlineRule(match: RegExp, edit: (tr: Transaction, m: RegExpMatchArray, start: number, end: number) => Transaction): InputRule {
  return new InputRule(
    match,
    // The typed text comes as a fifth argument, which the type leaves out.
    (state, m, start, to, typed: string = '') => {
      const $start = state.doc.resolve(start);
      const before = $start.parent.textBetween(0, $start.parentOffset, '', '\n');
      if (before.split('`').length % 2 === 0 || /\]\(\S*$/.test(before) || ENDS_IN_ADDRESS.test(before)) return null;
      const end = start + m[0].length;
      return edit(state.tr.insertText(typed, end - typed.length, to), m, start, end);
    },
    { inCodeMark: false },
  );
}

// The match's group 1, between delimiters, takes the mark, and the delimiters go.
function markRule(match: RegExp, delimiter: number, mark: MarkType): InputRule {
  return inlineRule(match, (tr, m, _, end) => {
    const inner = end - delimiter - m[1].length;
    tr.delete(end - delimiter, end).delete(inner - delimiter, inner);
    const at = inner - delimiter;
    return tr.addMark(at, at + m[1].length, mark.create()).removeStoredMark(mark);
  });
}

// The doc's headings go to six levels and its numbered lists start anywhere, as its source has them.
function rules({ name, schema: { nodes, marks } }: Flavour): InputRule[] {
  const doc = name === 'doc';
  return [
    textblockTypeInputRule(doc ? /^(#{1,6})\s$/ : /^(#{1,3})\s$/, nodes.heading, (m) => ({ level: m[1].length })),
    wrappingInputRule(doc ? /^[-*+]\s$/ : /^[-*]\s$/, nodes.bullet_list),
    doc
      ? wrappingInputRule(/^(\d{1,9})[.)]\s$/, nodes.ordered_list, (m) => ({ start: Number(m[1]) }))
      : wrappingInputRule(/^1\.\s$/, nodes.ordered_list, { start: 1 }),
    wrappingInputRule(/^>\s$/, nodes.blockquote),
    markRule(/(?<!\*)\*\*([^*\s](?:[^*]*[^*\s])?)\*\*$/, 2, marks.strong),
    // Not inside a word, as in snake_case_.
    markRule(/(?<![\p{L}\p{N}_])_([^_\s](?:[^_]*[^_\s])?)_$/u, 1, marks.em),
    // Not inside a word either, nor one of the asterisks bold opens with.
    ...(doc ? [markRule(/(?<![\p{L}\p{N}_*])\*([^*\s](?:[^*]*[^*\s])?)\*$/u, 1, marks.em)] : []),
    markRule(/(?<!`)`([^`]+)`$/, 1, marks.code),
    // Not an image, which the schema lacks.
    inlineRule(/(?<!!)\[([^[\]]+)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)$/, (tr, m, start, end) => {
      tr.delete(start + 1 + m[1].length, end).delete(start, start + 1);
      return tr.addMark(start, start + m[1].length, marks.link.create({ href: m[2] })).removeStoredMark(marks.link);
    }),
  ];
}

const FENCE = /^```([^\s`]*)$/;

// A line break, or in the doc a line ending in a paragraph's source.
const isBreak = (n: Node | null | undefined) => !!n?.type.name.endsWith('_break');

// The line the caret ends, in the paragraph it is in: where it starts, and its text.
function lineAt(state: EditorState): { from: number; text: string } | undefined {
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset !== $from.parent.content.size || $from.parent.type !== state.schema.nodes.paragraph) return undefined;
  const text = $from.parent.textBetween(0, $from.parentOffset, '', '\n');
  const line = text.slice(text.lastIndexOf('\n') + 1);
  return { from: $from.pos - line.length, text: line };
}

// ``` then Enter, with a language after it or not, opens a code box. Undone as an input rule is.
function openFence(rulesPlugin: Plugin, diagrams: boolean): Command {
  return (state, dispatch) => {
    const line = lineAt(state);
    const fence = line && FENCE.exec(line.text);
    if (!line || !fence) return false;
    // The doc draws a diagram, which its flavour lacks: it stays text, but in new text, drawn once saved.
    if (fence[1] === 'mermaid' && flavourOf(state.schema) === docFlavour && !diagrams) return false;
    const { nodes } = state.schema;
    const tr = state.tr.delete(line.from, state.selection.from);
    let at = line.from;
    // After a line break, the lines before stay a paragraph of their own.
    if (isBreak(tr.doc.resolve(at).nodeBefore)) {
      tr.delete(at - 1, at);
      at -= 1;
      if (!canSplit(tr.doc, at)) return false;
      tr.split(at);
      at += 2;
    }
    const $at = tr.doc.resolve(at);
    // A list item starts with a paragraph, so its code box comes after one.
    if (!$at.node(-1).canReplaceWith($at.index(-1), $at.indexAfter(-1), nodes.code_block)) {
      if (!canSplit(tr.doc, at)) return false;
      tr.split(at);
      at += 2;
    }
    tr.setBlockType(at, at, nodes.code_block, { info: fence[1] });
    tr.setSelection(TextSelection.create(tr.doc, at));
    if (dispatch) dispatch(tr.setMeta(rulesPlugin, { transform: tr, from: state.selection.from, to: state.selection.from, text: '' }).scrollIntoView());
    return true;
  };
}

// In a code box, Enter after a line of ``` or after two empty lines, at its end, leaves it.
const closeFence: Command = (state, dispatch) => {
  const { nodes } = state.schema;
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== nodes.code_block || $from.parentOffset !== $from.parent.content.size) return false;
  const end = /(^|\n)```$/.exec($from.parent.textContent) ?? /\n\n$/.exec($from.parent.textContent);
  if (!end) return false;
  if (dispatch) {
    const tr = state.tr.delete($from.pos - end[0].length, $from.pos);
    const after = tr.mapping.map($from.after());
    tr.insert(after, nodes.paragraph.create());
    dispatch(tr.setSelection(TextSelection.create(tr.doc, after + 1)).scrollIntoView());
  }
  return true;
};

// Down from the end of a code box that nothing follows.
const downOutOfCode: Command = (state, dispatch) => {
  const { $head } = state.selection;
  if ($head.parent.type !== state.schema.nodes.code_block || $head.parentOffset !== $head.parent.content.size || $head.index(-1) !== $head.node(-1).childCount - 1) return false;
  return exitCode(state, dispatch);
};

// Backspace at the start of an empty code box, or of a heading, makes it a paragraph.
const backToParagraph: Command = (state, dispatch) => {
  const { nodes } = state.schema;
  const { $from, empty } = state.selection;
  const { type, content } = $from.parent;
  if (!empty || $from.parentOffset !== 0 || !(type === nodes.heading || (type === nodes.code_block && content.size === 0))) return false;
  return setBlockType(nodes.paragraph)(state, dispatch);
};

const lineBreak: Command = (state, dispatch) => {
  const { nodes } = state.schema;
  // A heading is one line.
  if (state.selection.$from.parent.type === nodes.heading) return false;
  // In the doc's flavour, written with a backslash, as the break's form defaults to.
  dispatch?.(state.tr.replaceSelectionWith(nodes.hard_break.create()).scrollIntoView());
  return true;
};

// An empty item leaves its list, rather than making another.
const leaveList: Command = (state, dispatch) => {
  const { nodes } = state.schema;
  const { $from, empty } = state.selection;
  if (!empty || $from.depth < 2 || $from.node(-1).type !== nodes.list_item || $from.node(-1).childCount > 1 || $from.parent.content.size > 0) return false;
  return liftListItem(nodes.list_item)(state, dispatch);
};

// A heading is one line, as in markdown: what follows a line break in one, as after `# ` typed before several
// lines, is a paragraph.
const oneLineHeadings = new Plugin({
  appendTransaction: (trs, _, state) => {
    if (!trs.some((tr) => tr.docChanged)) return null;
    const { nodes } = state.schema;
    const tr = state.tr;
    state.doc.descendants((node, pos) => {
      if (node.type !== nodes.heading) return true;
      let at: number | undefined;
      node.forEach((child, offset) => {
        if (isBreak(child)) at ??= pos + 1 + offset;
      });
      if (at !== undefined) {
        const from = tr.mapping.map(at);
        tr.delete(from, from + 1).split(from, 1, [{ type: nodes.paragraph }]);
      }
      return false;
    });
    return tr.docChanged ? tr : null;
  },
});

// diagrams: a diagram's fence opens a code box, as markdownToDoc's block reads one.
export function typingPlugins(flavour: Flavour = commentFlavour, { diagrams = false } = {}): Plugin[] {
  const rulesPlugin = inputRules({ rules: rules(flavour) });
  // Escape and Mod-Enter are the form's: close and send.
  const base = { ...baseKeymap };
  delete base.Escape;
  delete base['Mod-Enter'];
  // ProseMirror leaves Android's Enter to the browser, and takes it for Enter only from the blocks that
  // makes: in a code box it makes a newline, so leaving one is caught before it does.
  const androidEnter = new Plugin({
    props: {
      handleDOMEvents: {
        beforeinput: (view, e) => {
          if (e.inputType !== 'insertParagraph' && e.inputType !== 'insertLineBreak') return false;
          if (!closeFence(view.state, view.dispatch)) return false;
          e.preventDefault();
          return true;
        },
      },
    },
  });
  return [
    rulesPlugin,
    androidEnter,
    oneLineHeadings,
    history(),
    keymap({
      Enter: chainCommands(openFence(rulesPlugin, diagrams), closeFence, leaveList, splitListItem(flavour.schema.nodes.list_item), baseKeymap.Enter),
      'Shift-Enter': chainCommands(newlineInCode, lineBreak, baseKeymap.Enter),
      Backspace: chainCommands(undoInputRule, backToParagraph, baseKeymap.Backspace),
      ArrowDown: downOutOfCode,
      'Mod-z': undo,
      'Shift-Mod-z': redo,
      'Mod-y': redo,
    }),
    keymap(base),
  ];
}
