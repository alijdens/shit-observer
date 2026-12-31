import { useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

// How far, in pixels, a finger goes before the toast follows it.
const DRAG_SLOP = 8;
// In pixels per millisecond: a swipe let go of faster than this slides the toast off however short it was.
const FLICK_SPEED = 0.5;

interface Swipe {
  pointer: number;
  startX: number;
  x: number;
  at: number;
  speed: number;
  swiping: boolean;
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

interface Drawn {
  text: string;
  shown?: ReactNode;
  // A new one for each toast that comes once the last one has gone, which plays the entrance again.
  n: number;
  going: boolean;
}

/** A toast in the Comment button's style, shown while there is text, whose text is the button acting on it,
 * with a dismiss × inside it at its right end. It rises in from below the window's bottom, and once its text
 * is gone it stays drawn, out of reach, sliding down until it is out of sight. A sideways swipe, either way,
 * slides it off and dismisses it without acting; one let go short of a third of its width springs back.
 * shown: the text as elements, which draw the same for the same text. */
export function SwipeToast({ text, shown, onAct, onDismiss }: { text?: string; shown?: ReactNode; onAct: () => void; onDismiss: () => void }) {
  // The last toast shown, kept here rather than by whoever shows it, so a toast going is not showing for the
  // rest of the page.
  const [drawn, setDrawn] = useState<Drawn | undefined>(() => (text === undefined ? undefined : { text, shown, n: 0, going: false }));
  if (text !== undefined && (text !== drawn?.text || drawn.going)) {
    setDrawn({ text, shown, n: drawn && !drawn.going ? drawn.n : (drawn?.n ?? 0) + 1, going: false });
  } else if (text === undefined && drawn && !drawn.going) {
    setDrawn(reducedMotion() ? undefined : { ...drawn, going: true });
  }
  if (!drawn) return null;
  return (
    <Card
      key={drawn.n}
      text={drawn.shown ?? drawn.text}
      going={drawn.going}
      onAct={onAct}
      onDismiss={onDismiss}
      onSwipedOff={() => {
        // Already out of sight: it doesn't slide down too.
        setDrawn(undefined);
        onDismiss();
      }}
      onGone={() => setDrawn(undefined)}
    />
  );
}

function Card({
  text,
  going,
  onAct,
  onDismiss,
  onSwipedOff,
  onGone,
}: {
  text: ReactNode;
  going: boolean;
  onAct: () => void;
  onDismiss: () => void;
  onSwipedOff: () => void;
  onGone: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  const swipe = useRef<Swipe>(undefined);
  const swiped = useRef(false);

  const release = (e: ReactPointerEvent<HTMLElement>) => {
    const s = swipe.current;
    if (s?.pointer !== e.pointerId) return;
    swipe.current = undefined;
    if (!s.swiping) return;
    swiped.current = true;
    const node = card.current!;
    const moved = s.x - s.startX;
    const far = Math.abs(moved) > node.getBoundingClientRect().width / 3;
    const flick = Math.abs(s.speed) > FLICK_SPEED && Math.sign(s.speed) === Math.sign(moved);
    const off = e.type === 'pointerup' && (far || flick);
    if (off && reducedMotion()) {
      onSwipedOff();
    } else if (off) {
      node.classList.add('leaving');
      node.style.transform = `translateX(${Math.sign(moved) * window.innerWidth}px)`;
    } else {
      node.classList.add('settling');
      node.style.removeProperty('transform');
    }
  };

  useLayoutEffect(() => {
    const node = card.current!;
    // Out of reach, it gives up the focus as it would going out of the page.
    if (going && node.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    if (reducedMotion()) return;
    // Measured from where it rests, above whatever covers the window's bottom: it comes from, and goes to,
    // under it. One that goes while still rising goes from where it got to.
    // Read before any is set: the computed style is live, and the entrance moves with --toast-below.
    const { translate, opacity } = getComputedStyle(node);
    const rising = parseFloat(translate?.split(' ')[1]) || 0;
    node.style.setProperty('--toast-below', `${window.innerHeight - node.getBoundingClientRect().top + rising}px`);
    node.style.setProperty('--toast-from', translate);
    node.style.setProperty('--toast-from-opacity', opacity);
    node.classList.add(going ? 'going' : 'arriving');
  }, [going]);

  return (
    <div
      ref={card}
      className="toast"
      inert={going}
      aria-hidden={going || undefined}
      onPointerDown={(e) => {
        swiped.current = false;
        if (!e.isPrimary || e.button !== 0 || card.current!.classList.contains('leaving')) return;
        swipe.current = { pointer: e.pointerId, startX: e.clientX, x: e.clientX, at: e.timeStamp, speed: 0, swiping: false };
      }}
      onPointerMove={(e) => {
        const s = swipe.current;
        if (s?.pointer !== e.pointerId) return;
        const moved = e.clientX - s.startX;
        if (!s.swiping) {
          if (Math.abs(moved) < DRAG_SLOP) return;
          s.swiping = true;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          card.current!.classList.remove('settling');
        }
        if (e.timeStamp > s.at) s.speed = (e.clientX - s.x) / (e.timeStamp - s.at);
        s.x = e.clientX;
        s.at = e.timeStamp;
        card.current!.style.transform = `translateX(${moved}px)`;
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onClickCapture={(e: MouseEvent) => {
        // A touch that swiped may make no click, and a click from a key or assistive technology (detail 0)
        // is never the swipe's.
        if (!swiped.current || e.detail === 0) return;
        swiped.current = false;
        e.stopPropagation();
      }}
      onTransitionEnd={(e) => {
        if (e.target === card.current && card.current.classList.contains('leaving')) onSwipedOff();
      }}
      onAnimationEnd={(e) => {
        if (e.target === card.current && card.current.classList.contains('going')) onGone();
      }}
    >
      <button type="button" className="toast-open" onClick={onAct}>
        {text}
      </button>
      <button type="button" className="toast-dismiss" aria-label="Dismiss" onClick={onDismiss}>
        ×
      </button>
    </div>
  );
}
