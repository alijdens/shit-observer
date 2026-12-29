// Where the open card and its lines go in the window. Its box
// is as high as the uncovered part of the window, and the card starts below spare room at the box's top, so
// scrolling the box down first uses up that room, which raises the card, and then scrolls the card's text.
// heldCard.ts measures and draws it.

// Where the open card is. The page keeps it, as the list takes the column's place while the card stays open.
export interface HeldPlace {
  // The card's top in the window, above it when scrolled past.
  card: number;
  // Where a card taller than the uncovered part of the window comes back down to.
  pinned: number;
  // The bottom of the uncovered part of the window as it was last laid out.
  bottom?: number;
  // How the box is laid out, none while the card is hidden or gone from the page. top: the box's. above: the room
  // above the card.
  laid?: { top: number; above: number; scroll: number };
}

// What is measured before laying the box out.
export interface Seen {
  // The uncovered part of the window.
  view: { top: number; bottom: number };
  // The card's height, and its bar's.
  height: number;
  bar: number;
  // How much was added to the card above the lines shown since it was last laid out, taken being negative.
  added: number;
  // Where the box is scrolled to.
  scroll: number;
}

export interface HeldLayout {
  // The room above and below the card.
  above: number;
  below: number;
  // Where to scroll the box to; none leaves it, as while it scrolls.
  scroll?: number;
  // The card shows whole, with nothing to scroll.
  whole: boolean;
  // The card or its box moved for something other than a scroll.
  moved: boolean;
}

// The room kept above and below the card when it is scrolled to its ends, in px, for what it draws outside itself:
// its count of new replies and its shadow.
export const ENDS_ROOM = 12;

const roomAround = (height: number, span: number) => (height <= span ? Math.min(ENDS_ROOM, (span - height) / 2) : ENDS_ROOM);

// The top a card opens with for its passage's: level with it, or as near as shows the card whole, one taller than
// view filling it.
export function opensAt(passage: number, height: number, view: Seen['view']): number {
  const room = roomAround(height, view.bottom - view.top);
  return Math.max(view.top + room, Math.min(passage, view.bottom - room - height));
}

// Lays out the box and updates place. The lines shown stay at their height, but for what a window that gets shorter
// would hide. settled: the box isn't being scrolled, so what it scrolls may turn into room above the card.
export function layHeld(place: HeldPlace, { view, height, bar, added, scroll }: Seen, settled: boolean): HeldLayout {
  const span = view.bottom - view.top;
  const fits = height <= span;
  const room = roomAround(height, span);
  const was = place.laid;
  const at = was ? was.top + was.above - scroll : place.card;
  let card = at - added;
  // By the least that shows what the window did, short of taking lines out of it at its top.
  const lifted = (top: number) => {
    const shown = Math.min(top + height + room, place.bottom ?? view.bottom);
    return Math.max(Math.min(top, view.top + room), top - Math.max(0, shown - view.bottom));
  };
  card = lifted(card);
  place.pinned = lifted(place.pinned);
  // So much shorter that none of it shows.
  if (card + height <= view.top + bar) card = Math.max(card, Math.min(view.top + room, view.bottom - room - height));

  const moved = !was || Math.abs(card - at) > 0.1 || view.top !== was.top;
  const gap = view.bottom - (card + height);
  const whole = card >= view.top - 0.5 && gap >= -0.5;
  if (was && !moved && !settled) {
    place.card = card;
    place.bottom = view.bottom;
    place.laid = { ...was, scroll };
    return { above: was.above, below: Math.max(room, Math.ceil(gap)), whole: false, moved };
  }

  if (fits) place.pinned = card;
  const down = card - view.top;
  const start = Math.max(place.pinned - view.top, down >= 0 ? down : room);
  // Browsers scroll to whole pixels, so the room takes the fraction.
  const to = whole ? 0 : Math.round(start - down);
  const above = Math.max(0, down + to);
  place.card = card;
  place.bottom = view.bottom;
  place.laid = { top: view.top, above, scroll: to };
  // A pixel short of what is left under a card that shows whole, so rounding leaves nothing to scroll.
  return { above, below: whole ? Math.max(0, gap - 1) : Math.max(room, Math.ceil(gap)), scroll: to, whole, moved };
}

// Which messages of a card stay in place as those hidden after its first show: the first, or the ones below them.
export type Side = 'first' | 'below';

// The message that stays in place, by its index among those the card shows, the first and then the ones below the
// hidden: the topmost of side in view, or of the other side when none of side is. None with no message in view.
export function keptMessage(side: Side, messages: { top: number; bottom: number }[], view: Seen['view']): number | undefined {
  // One that ends where the view starts may overlap it by a fraction.
  const inView = messages.flatMap((m, i) => (m.bottom > view.top + 1 && m.top < view.bottom - 1 ? [i] : []));
  return inView.find((i) => (i === 0) === (side === 'first')) ?? inView[0];
}

// The box was scrolled to scroll.
export function heldScrolled(place: HeldPlace, scroll: number): void {
  if (!place.laid) return;
  place.laid.scroll = scroll;
  place.card = place.laid.top + place.laid.above - scroll;
}
