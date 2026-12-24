import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { onBreakpoints, under } from './breakpoints';
import { COMMAND, frameAt, JOKE, nextChange, STILL, type Frame } from './homeDemoTimeline';

const LABEL = 'An agent is asked to share the plan via shit, prints a link, and the link is clicked';

/** A small terminal in which an agent is asked to share a plan and prints the link that gets clicked, on a
 * loop. Decoration: screen readers get its label alone. */
export function HomeDemo({ idleAfterMs = 60_000 }: { idleAfterMs?: number }) {
  const [still] = useState(reducedMotion);
  const touch = useSyncExternalStore(onBreakpoints, () => under(40));
  const ms = useElapsed(still ? null : { touch, idleAfterMs });
  const frame = still ? STILL : frameAt(ms, { touch, idleAfterMs });
  return (
    <div className="home-demo" role="img" aria-label={LABEL}>
      <div className="home-demo-bar" aria-hidden="true">
        <span className="home-demo-dots" />
        <span className="home-demo-title">~/checkout · your agent</span>
      </div>
      <div className={frame.fading ? 'home-demo-body fading' : 'home-demo-body'} aria-hidden="true">
        <Lines frame={frame} />
      </div>
    </div>
  );
}

// Every line of the fullest frame is laid out, the ones not shown yet hidden, so the terminal's height
// never changes.
function Lines({ frame }: { frame: Frame }) {
  const work = frame.work ?? 'thinking';
  const working = frame.work === 'thinking' || frame.work === 'running';
  return (
    <>
      <p className="home-demo-line">
        <span className="home-demo-prompt">›</span>
        <span>
          <Typed parts={[COMMAND]} count={frame.typed} caret={!frame.entered} />
        </span>
      </p>
      <p className={shown('home-demo-line', frame.work !== null)}>
        <span className="home-demo-dot">●</span>
        {/* Stacked, so the line is as tall as its longest text. */}
        <span className="home-demo-work">
          {(['thinking', 'running', 'ran'] as const).map((w) => (
            <span key={w} className={shown(w === work && working ? 'shimmer' : '', w === work)}>
              {WORK[w]}
            </span>
          ))}
        </span>
      </p>
      <p className={shown('home-demo-line reply', frame.reply)}>
        <span className="home-demo-dot">●</span>
        <span>Shared plan.md. Open it to review:</span>
      </p>
      <p className={shown('home-demo-line link', frame.link)}>
        <span className={frame.clicked ? 'home-demo-link clicked' : 'home-demo-link'}>
          app.shit.observer/i/q7f3/r/plan
          <span className="home-demo-target">
            {frame.mark && <span className={`home-demo-mark ${frame.mark}`} />}
            {frame.pointer && <Pointer state={frame.pointer} />}
          </span>
        </span>
      </p>
      <p className={shown('home-demo-line reply', frame.joke !== null)}>
        <span className="home-demo-dot">●</span>
        <span>
          <Typed parts={JOKE} count={frame.joke ?? 0} caret={frame.joke !== null} code={1} />
        </span>
      </p>
    </>
  );
}

const WORK = { thinking: 'Thinking…', running: 'Running shit share plan.md', ran: 'Ran shit share plan.md' };

function shown(className: string, visible: boolean): string {
  return visible ? className : `${className} unshown`.trim();
}

// The parts' first count characters, the rest laid out but hidden, and the caret after the last one typed.
// The part numbered code is inline code.
function Typed({ parts, count, caret, code }: { parts: readonly string[]; count: number; caret: boolean; code?: number }) {
  const starts = parts.map((_, i) => parts.slice(0, i).join('').length);
  const out: ReactNode[] = parts.map((part, i) => {
    const left = count - starts[i];
    const typed = part.slice(0, Math.max(0, left));
    const rest = part.slice(typed.length);
    const atCaret = caret && left >= 0 && (left < part.length || (left === part.length && i === parts.length - 1));
    const body = (
      <>
        {typed}
        {atCaret && <span className="home-demo-caret" />}
        {rest && <span className="unshown">{rest}</span>}
      </>
    );
    return i === code ? (
      <code key={i} className={typed ? undefined : 'unshown'}>
        {body}
      </code>
    ) : (
      <span key={i}>{body}</span>
    );
  });
  return <>{out}</>;
}

function Pointer({ state }: { state: NonNullable<Frame['pointer']> }) {
  return (
    <svg className={`home-demo-pointer ${state}`} viewBox="0 0 18 24">
      <path d="M1 1 L1 19 L5.5 15 L8.5 22 L11.5 20.7 L8.6 14 L14.5 14 Z" />
    </svg>
  );
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// The time since the component was first shown, moved on whenever the frame would change; null holds it
// at 0. One clock for the rounds and the idle line, counting time the tab spent in the background.
function useElapsed(options: { touch: boolean; idleAfterMs: number } | null): number {
  const [ms, setMs] = useState(0);
  const start = useRef<number | null>(null);
  const running = options !== null;
  const touch = options?.touch ?? false;
  const idleAfterMs = options?.idleAfterMs ?? 0;
  useEffect(() => {
    if (!running) return;
    const from = (start.current ??= Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const now = Date.now() - from;
      const next = nextChange(now, { touch, idleAfterMs });
      if (next !== null) timer = setTimeout(tick, next - now);
    };
    const tick = () => {
      setMs(Date.now() - from);
      schedule();
    };
    // A background tab's timers are throttled: catch up as soon as it's back.
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      clearTimeout(timer);
      tick();
    };
    schedule();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [running, touch, idleAfterMs]);
  return ms;
}
