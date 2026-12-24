// Where a selection or a tap in a thread card is in the raw text of the comment it lies in, and back, read
// from the data-offset of the shown pieces (commentText.ts).
import type { Selected } from './replyParts';

export type CardSelection = Selected & { top: number; left: number };

// The selection when it lies inside the text of one comment of card, with the point under it relative to
// the card; otherwise undefined.
export function selectionInCard(selection: Selection, card: Element): CardSelection | undefined {
  if (selection.rangeCount === 0 || selection.isCollapsed) return undefined;
  const range = selection.getRangeAt(0);
  const comment = commentOf(range.startContainer);
  if (!comment || comment !== commentOf(range.endContainer) || !card.contains(comment)) return undefined;
  const start = rawOffset(comment, range.startContainer, range.startOffset, 'start');
  const end = rawOffset(comment, range.endContainer, range.endOffset, 'end');
  if (start === undefined || end === undefined || start >= end) return undefined;
  const rect = range.getBoundingClientRect();
  const at = card.getBoundingClientRect();
  return { comment: comment.getAttribute('data-comment')!, start, end, top: rect.bottom - at.top, left: Math.max(0, rect.left - at.left) };
}

// The comment of card at the point (x, y) of the viewport, and the caret position there in its raw text.
export function caretInCard(card: Element, x: number, y: number): { comment: Element; offset: number } | undefined {
  const caret = caretAt(x, y);
  const comment = caret && commentOf(caret.node);
  if (!caret || !comment || !card.contains(comment)) return undefined;
  const offset = rawOffset(comment, caret.node, caret.offset, 'start');
  return offset === undefined ? undefined : { comment, offset };
}

function caretAt(x: number, y: number): { node: Node; offset: number } | undefined {
  if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(x, y);
    return p ? { node: p.offsetNode, offset: p.offset } : undefined;
  }
  // Older Safari has only the non-standard one.
  const r = document.caretRangeFromPoint?.(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : undefined;
}

// Makes the document's selection the raw range [start, end) of comment, which lies within one shown piece.
export function selectInComment(comment: Element, start: number, end: number) {
  const from = domPoint(comment, start);
  const to = domPoint(comment, end);
  if (!from || !to) return;
  const range = document.createRange();
  range.setStart(...from);
  range.setEnd(...to);
  const s = document.getSelection();
  s?.removeAllRanges();
  s?.addRange(range);
}

function domPoint(comment: Element, raw: number): [Node, number] | undefined {
  for (const p of comment.querySelectorAll('[data-offset]')) {
    let left = raw - Number(p.getAttribute('data-offset'));
    if (left < 0 || left > (p.textContent ?? '').length) continue;
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const length = n.textContent!.length;
      if (left <= length) return [n, left];
      left -= length;
    }
    return [p, 0];
  }
  return undefined;
}

function commentOf(node: Node): Element | null {
  return (node instanceof Element ? node : node.parentElement)?.closest('[data-comment]') ?? null;
}

// A boundary between shown pieces goes to the next piece's start for a range's start and to the previous
// piece's end for its end.
function rawOffset(comment: Element, node: Node, offset: number, side: 'start' | 'end'): number | undefined {
  const pieces = [...comment.querySelectorAll('[data-offset]')];
  const base = (p: Element) => Number(p.getAttribute('data-offset'));
  const within = pieces.find((p) => p.contains(node));
  if (within) {
    const before = document.createRange();
    before.selectNodeContents(within);
    before.setEnd(node, offset);
    return base(within) + before.toString().length;
  }
  const point = document.createRange();
  point.setStart(node, offset);
  if (side === 'start') {
    const next = pieces.find((p) => point.comparePoint(p, 0) >= 0);
    return next && base(next);
  }
  const prev = pieces.findLast((p) => point.comparePoint(p, p.childNodes.length) <= 0);
  return prev && base(prev) + (prev.textContent ?? '').length;
}
