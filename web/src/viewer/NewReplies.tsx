// The button over the open thread's text that says replies came further down than what shows of it and goes to them.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import { DownIcon } from './StatusIcon';

// How much of the sheet's bottom a toast covers, as over one at full screen, while on.
function useToastRoom(button: RefObject<HTMLElement | null>, on: boolean): number {
  const [room, setRoom] = useState(0);
  useEffect(() => {
    const sheet = on && button.current?.closest<HTMLElement>('.sheet');
    if (!sheet || typeof ResizeObserver === 'undefined') return;
    const regions = [...document.querySelectorAll('.toast-region')];
    const measure = () => {
      // Where it rests, though it slides there.
      const bottom = sheet.offsetTop + sheet.offsetHeight;
      const taken = regions.map((region) => {
        const { top, bottom: end } = region.getBoundingClientRect();
        // A toast over an open sheet ends at the sheet's top.
        if (!region.querySelector('.toast') || end < bottom - 2) return 0;
        return bottom - top - parseFloat(getComputedStyle(region).paddingTop);
      });
      setRoom(Math.max(0, ...taken));
    };
    const observer = new ResizeObserver(measure);
    for (const seen of [sheet, ...regions]) observer.observe(seen);
    return () => observer.disconnect();
  }, [button, on]);
  return on ? room : 0;
}

interface NewRepliesProps {
  // How many replies it says came, none while it doesn't show.
  count: number;
  // The card it is in, which takes the focus it had as it goes.
  card: RefObject<HTMLElement | null>;
  onGo: () => void;
}

export function NewReplies({ count, card, onGo }: NewRepliesProps) {
  const button = useRef<HTMLButtonElement>(null);
  const shows = count > 0;
  // What it says as it fades out.
  const [said, setSaid] = useState(count);
  if (shows && said !== count) setSaid(count);
  useLayoutEffect(() => {
    if (!shows && button.current === document.activeElement) card.current?.focus({ preventScroll: true });
  }, [shows, card]);
  const room = useToastRoom(button, shows);
  return (
    <div className="new-below" style={room ? { bottom: room } : undefined}>
      {/* A click leaves the focus where it is, as in the reply being written. */}
      <button ref={button} type="button" className={shows ? 'shows' : ''} onMouseDown={(e) => e.preventDefault()} onClick={onGo}>
        <DownIcon />
        {said > 0 && (said === 1 ? 'New reply' : `${said} new replies`)}
      </button>
    </div>
  );
}
