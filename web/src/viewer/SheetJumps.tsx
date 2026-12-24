// On a phone, the round buttons that come up over a thread's sheet while the owner scrolls it, to its first
// comment and to its reply box.
import { useEffect, useRef, useState, type RefObject } from 'react';

import { NEAR_FIRST } from './CardBar';
import { bringIntoView, ownerScrolls, partlyInView } from './scroll';
import { FirstIcon, ReplyIcon } from './StatusIcon';

// How long they stay once the sheet stops scrolling, in ms.
const STAYS_MS = 1500;

interface Jumps {
  first: boolean;
  reply: boolean;
}

const NONE: Jumps = { first: false, reply: false };

const firstComment = (sheet: Element) => sheet.querySelector('.comments > .comment');

// What of the thread is far enough from what sheet shows of it to have a button.
function away(sheet: HTMLElement): Jumps {
  const first = firstComment(sheet);
  const header = sheet.querySelector('.sheet-header');
  const reply = sheet.querySelector('.reply:not([hidden]) .reply-box');
  return {
    first: !!first && !!header && header.getBoundingClientRect().bottom - first.getBoundingClientRect().top >= NEAR_FIRST,
    reply: !!reply && !partlyInView(reply, sheet),
  };
}

interface SheetJumpsProps {
  // The sheet, which scrolls the thread.
  sheet: RefObject<HTMLElement | null>;
  // Puts the caret in the reply box and scrolls the sheet to it.
  onReply: () => void;
}

export function SheetJumps({ sheet, onReply }: SheetJumpsProps) {
  const [shows, setShows] = useState(NONE);
  const buttons = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = sheet.current;
    if (!node) return;
    let up = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stay = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // Hidden, a button would lose the focus to the page.
        if (buttons.current?.contains(document.activeElement)) return stay();
        up = false;
        setShows(NONE);
      }, STAYS_MS);
    };
    // A change of the sheet's size or its content's may scroll it too, which isn't the owner's scroll.
    const sizes = () => `${node.clientHeight} ${node.scrollHeight}`;
    let size = sizes();
    const scrolled = () => {
      const was = size;
      size = sizes();
      if (size === was && ownerScrolls(node)) {
        up = true;
        stay();
      }
      if (!up) return;
      const next = away(node);
      setShows((now) => (now.first === next.first && now.reply === next.reply ? now : next));
    };
    node.addEventListener('scroll', scrolled, { passive: true });
    return () => {
      node.removeEventListener('scroll', scrolled);
      clearTimeout(timer);
    };
  }, [sheet]);
  const toFirst = () => {
    const first = sheet.current && firstComment(sheet.current);
    if (!sheet.current || !first) return;
    if (buttons.current?.contains(document.activeElement)) first.closest<HTMLElement>('article')?.focus({ preventScroll: true });
    const { top } = first.getBoundingClientRect();
    bringIntoView(top, top + 1, sheet.current);
  };
  return (
    <div className="sheet-jumps" ref={buttons}>
      {/* A tap leaves the focus where it is, as in the reply being written, whose keyboard stays open. */}
      <button type="button" className={shows.first ? 'shows' : ''} aria-label="First message" onMouseDown={(e) => e.preventDefault()} onClick={toFirst}>
        <FirstIcon />
      </button>
      <button type="button" className={shows.reply ? 'shows' : ''} aria-label="Go to the reply box" onClick={onReply}>
        <ReplyIcon />
      </button>
    </div>
  );
}
