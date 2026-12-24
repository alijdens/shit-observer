// A thread card's reply box: quotes of the thread's comments and the owner's text around them, as in an
// email reply. The quotes live only in the box: what is sent
// is the markdown `serialise` makes of it. Each text part is the markdown of a rendered editor, so text parts
// are split and joined as that editor's documents.
import type { Node, NodeType } from 'prosemirror-model';
import { Selection } from 'prosemirror-state';

import { docToMarkdown, markdownToDoc } from '../commentEditor/markdown';
import { schema } from '../commentEditor/schema';
import { shownText, showsNothing } from './commentText';

// A raw range [start, end) of a comment's text.
export type Selected = { comment: string; start: number; end: number };

export type TextPart = { kind: 'text'; text: string };
export type QuotePart = { kind: 'quote'; text: string } & Selected;
export type Part = TextPart | QuotePart;

// Parts start and end with a text part and alternate, so text parts are at the even indices.
export type Parts = readonly Part[];

// A text part, the document its editor holds and the caret's position in it. The document, not one read
// back from the part's markdown, which drops what the editor shows but writes as nothing (an empty paragraph).
export type Caret = { part: number; doc: Node; at: number };

// The text part to focus, and where in its editor's document.
export type Focus = { part: number; at: number | 'end' };

export type Change = { parts: Part[]; focus: Focus };

export const emptyReply = (): Part[] => [{ kind: 'text', text: '' }];

const textAt = (parts: Parts, i: number) => (parts[i] as TextPart).text;

// A text part with something besides whitespace: without one a reply, quotes and all, says nothing.
export const hasText = (parts: Parts) => parts.some((p) => p.kind === 'text' && p.text.trim() !== '');

// Anything put in the box since it was last emptied.
export const started = (parts: Parts) => parts.length > 1 || textAt(parts, 0) !== '';

// The parts with their text as the box writes it, which may not be how a kept draft was written.
export const written = (parts: Parts): Part[] => parts.map((p) => (p.kind === 'text' ? { kind: 'text', text: docToMarkdown(markdownToDoc(p.text)) } : p));

const uncut: NodeType[] = [schema.nodes.bullet_list, schema.nodes.ordered_list, schema.nodes.code_block];

// A text part's document split at the position at, or after the outermost list or code block at is in, so
// that neither is cut in two.
function split(doc: Node, at: number): [string, string] {
  const $at = doc.resolve(Math.min(Math.max(at, 0), doc.content.size));
  let cut = $at.pos;
  for (let d = 1; d <= $at.depth; d++) {
    if (uncut.includes($at.node(d).type)) {
      cut = $at.after(d);
      break;
    }
  }
  return [docToMarkdown(doc.cut(0, cut)), docToMarkdown(doc.cut(cut))];
}

// One text part of what two held, in order, and the caret where the first ended.
function join(before: string, after: string): { text: string; at: number | 'end' } {
  if (!after) return { text: before, at: 'end' };
  if (!before) return { text: after, at: 0 };
  const first: Node = markdownToDoc(before);
  const doc = schema.node('doc', null, first.content.append(markdownToDoc(after).content));
  return { text: docToMarkdown(doc), at: Selection.atEnd(first).head };
}

// Adds the selection of a comment whose raw text is raw: one overlapping or touching quotes of the same
// comment grows the first of them over them all, which leaves a quote it falls inside as it was, and
// anything else is a new quote at the caret, or at the end without one. Ranges touch when nothing shown lies
// between them, such as the marks of the emphasis one ends at.
export function addQuote(parts: Parts, sel: Selected, raw: string, caret?: Caret): Change {
  const touches = (q: QuotePart) =>
    q.comment === sel.comment && ((q.start <= sel.end && sel.start <= q.end) || showsNothing(raw, Math.min(q.end, sel.end), Math.max(q.start, sel.start)));
  const touching = parts.flatMap((q, i) => (q.kind === 'quote' && touches(q) ? [{ q, i }] : []));
  if (touching.length > 0) {
    const start = Math.min(sel.start, ...touching.map(({ q }) => q.start));
    const end = Math.max(sel.end, ...touching.map(({ q }) => q.end));
    let next = [...parts];
    // From the last, so the indices of the ones before stay put.
    for (const { i } of touching.slice(1).reverse()) next = removeQuote(next, i).parts;
    const at = touching[0].i;
    next[at] = { kind: 'quote', comment: sel.comment, start, end, text: shownText(raw, start, end) };
    return { parts: next, focus: { part: at + 1, at: 'end' } };
  }

  const valid = caret && caret.part % 2 === 0 && caret.part < parts.length;
  const at = valid ? caret.part : parts.length - 1;
  const text = textAt(parts, at);
  const [before, after] = valid ? split(caret.doc, caret.at) : [text, ''];
  const quote: QuotePart = { kind: 'quote', ...sel, text: shownText(raw, sel.start, sel.end) };
  return {
    parts: [...parts.slice(0, at), { kind: 'text', text: before }, quote, { kind: 'text', text: after }, ...parts.slice(at + 1)],
    focus: { part: at + 2, at: 0 },
  };
}

// Removes the quote at index i, joining the text parts on either side of it: typed text is never dropped.
export function removeQuote(parts: Parts, i: number): Change {
  const { text, at } = join(textAt(parts, i - 1), textAt(parts, i + 1));
  return { parts: [...parts.slice(0, i - 1), { kind: 'text', text }, ...parts.slice(i + 2)], focus: { part: i - 1, at } };
}

// The markdown sent: the parts in order, quotes as `> ` lines, separated by a blank line, text parts without
// their blank lines at either end, and empty ones dropped.
export function serialise(parts: Parts): string {
  return parts
    .map((p) => (p.kind === 'quote' ? p.text.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n') : trimBlankLines(p.text)))
    .filter((block) => block.trim() !== '')
    .join('\n\n');
}

function trimBlankLines(text: string): string {
  return text.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
}
