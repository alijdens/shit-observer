// The header's text size control: a button that opens the steps to choose from. A choice shows at once,
// and the menu stays open to try another. A review bar's ⋯ shows the steps alone.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';

import { Switch } from './Switch';
import { onTextSize, setTextSize, TEXT_SCALES, TEXT_SIZES, textSize, type TextSize } from './textSize';

const LABELS: Record<TextSize, string> = { smaller: 'Smaller', default: 'Default', larger: 'Larger', largest: 'Largest' };

export function TextSizeMenu() {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const title = useId();

  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLInputElement>('input:checked')?.focus();
    const close = () => setOpen(false);
    const pressed = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) close();
    };
    document.addEventListener('pointerdown', pressed);
    // A press in the doc's frame, which the page doesn't see, takes the window's focus.
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', pressed);
      window.removeEventListener('blur', close);
    };
  }, [open]);

  return (
    <span
      ref={box}
      className="text-size"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !open) return;
        // The page's other Escape handlers leave a handled one alone.
        e.preventDefault();
        setOpen(false);
        button.current?.focus();
      }}
      onBlur={(e) => {
        // Focus that goes nowhere stays the menu's: Safari focuses nothing on a press of one of its steps.
        if (e.relatedTarget && !box.current?.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button ref={button} type="button" className="text-size-button" aria-label="Text size" title="Text size" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">
          <small>A</small>A
        </span>
      </button>
      {open && (
        <span id={id} className="text-size-menu">
          <span id={title} className="text-size-title">
            Text size
          </span>
          <TextSizeSteps labelledBy={title} />
        </span>
      )}
    </span>
  );
}

/** The four steps as a switch of As, each at its size. labelledBy: the element naming it. */
export function TextSizeSteps({ labelledBy }: { labelledBy: string }) {
  const size = useSyncExternalStore(onTextSize, textSize);
  return (
    <Switch
      radio
      labelledBy={labelledBy}
      value={size}
      onChange={setTextSize}
      options={TEXT_SIZES.map((s) => ({
        value: s,
        name: LABELS[s],
        content: (
          <span aria-hidden="true" style={{ fontSize: `${TEXT_SCALES[s]}em` }}>
            A
          </span>
        ),
      }))}
    />
  );
}
