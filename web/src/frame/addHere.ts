// The gaps between the doc's top-level blocks, before the first and after the last too, where the owner adds
// new text. The page draws a "+" in its margin beside the one under
// the mouse or with the focus. The frame draws nothing there, but has a button in each gap: the gap's Tab stop,
// in the doc's order, and its button for assistive technology. Pressing one reports the gap's source offset: the
// start of the block after it, or the end of the last block. The doc's frontmatter has none before it, since it
// is only that at the doc's start.
import { EDITED } from './field';
import type { FrameGap } from './messages';
import type { TopBlock } from './render';
import { LINE_CLASS } from './source';

// How far into a block a gap may reach, so a tight one is still easy to hover, and the least height around a
// block's middle that stays the block's, so its pencil is in reach.
export const REACH = 8;

export interface AddHere {
  // Lays a button out in each gap between blocks, or takes them all away without blocks. A gap before from, where
  // the frontmatter ends, has none, nor has the gap under one of fresh, a field of new text and its preview:
  // it's the gap that field is in.
  layout(blocks: TopBlock[] | undefined, article: Element, from: number, fresh?: Element[]): void;
  // The gap at y, from the frame's top.
  at(y: number): FrameGap | undefined;
  // The gap whose button has the focus.
  focused(): FrameGap | undefined;
}

interface Gap {
  line: HTMLElement;
  // Unset for a gap that takes no text.
  place?: FrameGap;
}

// onFocus: a gap's button got the focus, or lost it.
export function setupAddHere(doc: Document, onAdd: (offset: number) => void, onFocus: (got: boolean) => void): AddHere {
  const layer = doc.createElement('div');
  layer.className = 'add-here-layer';
  doc.body.append(layer);
  const gaps: Gap[] = [];
  let focused: Gap | undefined;

  const newGap = (): Gap => {
    const line = doc.createElement('div');
    line.className = 'add-here';
    const button = doc.createElement('button');
    button.type = 'button';
    button.textContent = 'Add here';
    const gap: Gap = { line };
    button.addEventListener('click', () => gap.place && onAdd(gap.place.offset));
    button.addEventListener('focus', () => {
      focused = gap;
      onFocus(true);
    });
    button.addEventListener('blur', () => {
      if (focused === gap) focused = undefined;
      onFocus(false);
    });
    line.append(button);
    return gap;
  };

  return {
    layout(blocks, article, from, fresh = []) {
      const shown = blocks?.filter((b) => b.node.isConnected) ?? [];
      const count = shown.length ? shown.length + 1 : 0;
      // Kept across layouts, so a focused button keeps its focus.
      while (gaps.length > count) {
        const gone = gaps.pop()!;
        if (focused === gone) focused = undefined;
        gone.line.remove();
      }
      while (gaps.length < count) {
        const g = newGap();
        gaps.push(g);
        layer.append(g.line);
      }
      if (!count) return;
      const height = doc.body.getBoundingClientRect().height;
      const half = (gaps[0].line.firstElementChild as HTMLElement).offsetHeight / 2;
      gaps.forEach((g, i) => {
        const next = shown.at(i);
        // From what's drawn last before the gap's next block: a passage Show changes shows as removed is
        // between blocks too, and the gap is under it, not across it.
        let last = next ? next.node.previousElementSibling : article.lastElementChild;
        // The source view's blank lines are the gap's, and what the field stands in for isn't drawn.
        while (last && (last.hasAttribute(EDITED) || (last.classList.contains(LINE_CLASS) && !last.textContent!.trim()))) last = last.previousElementSibling;
        const none = (!!next && next.start < from) || (!!last && fresh.includes(last));
        g.line.style.display = none ? 'none' : '';
        if (none) {
          g.place = undefined;
          return;
        }
        const above = last?.getBoundingClientRect();
        const below = next?.node.getBoundingClientRect();
        const [start, end] = [above?.bottom ?? 0, below?.top ?? height];
        const middle = (start + end) / 2;
        const middleOf = (r: DOMRect) => (r.top + r.bottom) / 2;
        g.place = {
          offset: next ? next.start : shown[i - 1].end,
          middle,
          top: Math.max(Math.min(start, middle - REACH), above ? middleOf(above) + REACH / 2 : -Infinity),
          bottom: Math.min(Math.max(end, middle + REACH), below ? middleOf(below) - REACH / 2 : Infinity),
        };
        // Inside the frame, which would scroll to a button past its edges as it takes the focus.
        g.line.style.top = `${Math.max(half, Math.min(height - half, middle))}px`;
      });
    },
    at: (y) => gaps.find(({ place }) => place && place.top <= y && y <= place.bottom)?.place,
    focused: () => focused?.place,
  };
}
