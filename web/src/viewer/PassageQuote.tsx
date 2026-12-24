import { useLayoutEffect, useRef, useState, type HTMLAttributes } from 'react';

import { BOX, strokeBox, strokes } from '../frame/marker';

interface Line {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

// The lines of text that show, relative to box: those a line clamp cuts off are laid out below it. Each is
// measured from its words, as the space a line wraps at has a rect past its end.
function shownLines(text: Element, box: Element): Line[] {
  const { bottom } = text.getBoundingClientRect();
  const origin = box.getBoundingClientRect();
  const lines: Line[] = [];
  const range = document.createRange();
  for (const word of (text.textContent ?? '').matchAll(/\S+/g)) {
    range.setStart(text.firstChild!, word.index);
    range.setEnd(text.firstChild!, word.index + word[0].length);
    // jsdom's ranges have no rects.
    for (const r of range.getClientRects?.() ?? []) {
      const middle = r.top + r.height / 2;
      if (r.width === 0 || middle > bottom) continue;
      const [left, top, right] = [r.left - origin.left, r.top - origin.top, r.right - origin.left];
      const line = lines.find((l) => middle - origin.top > l.top && middle - origin.top < l.bottom);
      if (!line) lines.push({ left, top, right, bottom: top + r.height });
      else Object.assign(line, { left: Math.min(line.left, left), right: Math.max(line.right, right) });
    }
  }
  return lines;
}

// The doc's passage as a phone's sheet quotes it, with the marker strokes of an open thread's highlight
// behind each line. seed: the one the doc's strokes
// of the passage are drawn from.
export function PassageQuote({ quote, seed, className, ...props }: HTMLAttributes<HTMLQuoteElement> & { quote: string; seed: string }) {
  const box = useRef<HTMLQuoteElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  const [lines, setLines] = useState<Line[]>([]);
  useLayoutEffect(() => {
    const measure = () => setLines(shownLines(text.current!, box.current!));
    measure();
    // Its size changes whenever its lines wrap differently, or show after being hidden.
    const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    resized?.observe(text.current!);
    // A font that arrives late can move the words without resizing it.
    document.fonts?.addEventListener('loadingdone', measure);
    return () => {
      resized?.disconnect();
      document.fonts?.removeEventListener('loadingdone', measure);
    };
  }, [quote]);
  return (
    <blockquote ref={box} className={`quote passage-quote${className ? ` ${className}` : ''}`} {...props}>
      <svg className="passage-strokes" aria-hidden="true">
        {lines.map((line, i) => {
          const at = strokeBox({ left: line.left, top: line.top, width: line.right - line.left, height: line.bottom - line.top });
          return (
            <svg key={i} x={at.left} y={at.top} width={at.width} height={at.height} viewBox={`0 0 ${BOX.width} ${BOX.height}`} preserveAspectRatio="none">
              {strokes(seed, i, true).map((d, pass) => (
                <path key={pass} d={d} />
              ))}
            </svg>
          );
        })}
      </svg>
      <span ref={text} className="passage-text">
        {quote}
      </span>
    </blockquote>
  );
}
