import { useCallback, useEffect, useRef, useState } from 'react';

import type { FrameBlock, FrameGap, Pointer } from '../frame/messages';
import type { DocHover } from './DocFrame';

// How long a button outlives the mouse leaving what it's beside, or the margin there: the mouse crosses from
// one to the other, and the page hears of each from a different document, in no set order.
export const MARGIN_LEAVES_MS = 100;

// What a button in the margin is beside: a block, whose is the pencil, or a gap between blocks, whose is the "+".
export type Place = { block: FrameBlock; gap?: undefined } | { gap: FrameGap; block?: undefined };

interface Hover {
  // What the places are offsets in.
  source?: string;
  mouse?: Place;
  // The mouse is in the margin beside its place, out of the frame.
  beside?: boolean;
  focused?: FrameGap;
  // Which of the two moved last, whose place the button is beside, unless it has none.
  last?: Pointer;
}

export function samePlace(a: Place | undefined, b: Place | undefined): boolean {
  return a?.block?.offset === b?.block?.offset && a?.gap?.offset === b?.gap?.offset;
}

// The block or gap the mouse is over or beside, the gap with the focus, and which of them has its button
// (MarginButtons.tsx) shown, while the doc shown opens blocks and source is the one drawn. field tells the
// field open, if any, from others.
export function useMarginButtons(on: boolean, source: string, field?: number) {
  const [hover, setHover] = useState<Hover>({});
  const [fieldBefore, setFieldBefore] = useState(field);
  // Dropped rather than hidden, so it doesn't come back as a field closes, the mouse gone elsewhere.
  if ((hover.mouse || hover.focused) && (!on || hover.source !== source)) setHover({ last: hover.last });
  // Its block turned into the field, or moved as one opened or closed. The frame says where the focus is then.
  if (field !== fieldBefore) {
    setFieldBefore(field);
    setHover(({ source, focused, last }) => ({ source, focused, last }));
  }
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const leave = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setHover((h) => (h.beside ? h : { ...h, mouse: undefined })), MARGIN_LEAVES_MS);
  }, []);
  const onHover = useCallback(
    ({ source, block, gap, focused, moved }: DocHover) => {
      const mouse: Place | undefined = gap ? { gap } : block ? { block } : undefined;
      if (mouse) window.clearTimeout(timer.current);
      else leave();
      setHover((h) => ({
        source,
        mouse: mouse ?? (h.source === source ? h.mouse : undefined),
        beside: !mouse && h.beside,
        focused: focused ?? undefined,
        last: moved ?? h.last,
      }));
    },
    [leave],
  );
  // A move in the margin, rather than entering it, which the page may not hear of (DocFrame.tsx, mouse-left).
  const onBeside = useCallback(
    (place: Place) => setHover((h) => (h.beside && h.last === 'mouse' && samePlace(h.mouse, place) ? h : { ...h, mouse: place, beside: true, last: 'mouse' })),
    [],
  );
  const onLeave = useCallback(() => {
    setHover((h) => ({ ...h, beside: false }));
    leave();
  }, [leave]);

  const focused: Place | undefined = hover.focused && { gap: hover.focused };
  const shown = focused && (hover.last === 'focus' || !hover.mouse) ? focused : hover.mouse;
  return { mouse: hover.mouse, beside: hover.beside, focused, shown, onHover, onBeside, onLeave };
}
