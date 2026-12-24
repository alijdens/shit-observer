// On a desktop, a crowded column's circle, which lists its threads in a panel beside it while hovered or
// focused from the keyboard, so the owner tells them apart without opening each. The panel lies over the
// cards and never takes room in the column's stack. A click on a circle of several threads explodes it
// into their cards rather than open one of them, which nothing would tell from the others.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useAgentName } from './agentNameContext';
import { flatText } from './commentText';
import { Marker } from './Markers';
import { StatusIcon } from './StatusIcon';
import { statusLines } from './statusLines';
import { byPressing, newReplies, panelFit, threadState, type ShownPanels, type ShownThread } from './threadsModel';

export const HOVER_DELAY = 300;
// Long enough for the pointer to cross from the circle to the panel.
export const LEAVE_DELAY = 150;

// A comment as the panel shows it: plain text, as a preview flattens it, a device's report as it came.
function firstText(t: ShownThread): string {
  const first = t.comments[0];
  if (!first) return t.quote;
  return first.author === 'device' ? first.text : flatText(first.text);
}

interface CirclePreviewProps {
  top: number;
  threads: ShownThread[];
  panels: ShownPanels;
  // keyboard: the keyboard opened it, or exploded the circle, which takes what held the focus away.
  onOpen: (t: ShownThread, keyboard: boolean) => void;
  // A click on a circle of several threads: them from the most pressing, to show as cards with none open.
  onExplode: (threads: ShownThread[], keyboard: boolean) => void;
}

export function CirclePreview({ top, threads, panels, onOpen, onExplode }: CirclePreviewProps) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const shown = hovered || focused;
  const agent = useAgentName();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const wrap = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const hide = () => {
    clearTimeout(timer.current);
    setHovered(false);
    setFocused(false);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  // Captured, so the page's other uses of Escape, such as closing the versions, see it was taken. Hovered, the
  // panel may not hold the focus.
  useEffect(() => {
    if (!shown) return;
    const close = () => {
      clearTimeout(timer.current);
      setHovered(false);
      setFocused(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKey, true);
    panels.add(close);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      panels.delete(close);
    };
  }, [shown, panels]);

  useLayoutEffect(() => {
    const panel = box.current;
    const circle = wrap.current?.querySelector('.marker');
    if (!panel || !circle) return;
    const column = panel.closest('.threads-column')?.getBoundingClientRect();
    const area = { top: Math.max(0, column?.top ?? 0), bottom: Math.min(window.innerHeight, column?.bottom ?? Infinity) };
    const { up, max } = panelFit(circle.getBoundingClientRect(), area, panel.scrollHeight);
    panel.parentElement!.classList.toggle('up', up);
    panel.style.maxHeight = `${max}px`;
  });

  const open = (t: ShownThread) => {
    // An entry the keyboard opened unmounts with the panel: the focus goes to the thread's reply box, or its
    // card when it has none, rather than falling back to the page's top.
    const keyboard = !!box.current?.contains(document.activeElement) && document.activeElement!.matches(':focus-visible');
    hide();
    onOpen(t, keyboard);
  };
  const explode = () => {
    const keyboard = !!wrap.current?.querySelector('.marker:focus-visible');
    hide();
    onExplode(byPressing(threads, threadState), keyboard);
  };
  return (
    <div
      ref={wrap}
      className="circle-preview"
      // For the column to find the circle a card collapsed into.
      data-threads={threads.map((t) => t.key).join(' ')}
      onPointerEnter={(e) => {
        if (e.pointerType === 'touch') return;
        clearTimeout(timer.current);
        if (!hovered) timer.current = setTimeout(() => setHovered(true), HOVER_DELAY);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'touch') return;
        clearTimeout(timer.current);
        if (hovered) timer.current = setTimeout(() => setHovered(false), LEAVE_DELAY);
      }}
      // A click focuses the circle too, and opens its thread or explodes it: only the keyboard's focus shows
      // the panel.
      onFocus={(e) => e.target.matches(':focus-visible') && setFocused(true)}
      onBlur={(e) => !wrap.current?.contains(e.relatedTarget) && hide()}
    >
      <Marker top={top} threads={threads} onOpen={threads.length > 1 ? explode : open} />
      {shown && (
        <div className="circle-panel" style={{ top }}>
          <div ref={box} className="circle-panel-box" role="group" aria-label={threads.length === 1 ? 'Its thread' : `Its ${threads.length} threads`}>
            <ul>
              {threads.map((t) => (
                <li key={t.key}>
                  <button type="button" className="circle-entry" data-thread={t.key} onClick={() => open(t)}>
                    <span className="entry-head">
                      <span className="entry-text">{firstText(t)}</span>
                      {newReplies(t) > 0 && <span className="new-badge">New</span>}
                    </span>
                    {statusLines(t, agent).map((l) => (
                      <span key={l.text} className="status-line">
                        {l.icon && <StatusIcon state={l.icon} />}
                        {l.text}
                      </span>
                    ))}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
