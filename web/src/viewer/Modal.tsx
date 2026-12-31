// A dialog over the page: a card on a desktop, a sheet from the bottom on a phone.
// It takes the focus as it opens, keeps it, and gives it back as it closes to what had it. Escape,
// Back on a phone, a press outside it and Close close it.
import { useId, useLayoutEffect, useRef, useSyncExternalStore, type PointerEvent, type ReactNode, type SyntheticEvent } from 'react';

import { onBreakpoints, under } from '../breakpoints';
import { useBackCloses } from './backCloses';

// footer: what stays in sight as the rest scrolls.
export function Modal({ title, onClose, footer, children }: { title: ReactNode; onClose: () => void; footer?: ReactNode; children: ReactNode }) {
  const phone = useSyncExternalStore(onBreakpoints, () => under(40));
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useBackCloses(phone, onClose);
  useLayoutEffect(() => {
    const d = dialog.current!;
    const from = document.activeElement;
    d.showModal();
    heading.current!.focus();
    return () => {
      // Closed before it goes, for the page to take the focus again.
      d.close();
      if (from instanceof HTMLElement && from.isConnected) from.focus({ preventScroll: true });
    };
  }, []);
  // What had the focus may go, as a button does once pressed: it stays in the dialog.
  useLayoutEffect(() => {
    if (!dialog.current!.contains(document.activeElement)) heading.current!.focus();
  });
  // The dialog's own box is its backdrop: what it shows fills it. A press that starts in it, as one selecting its text
  // does, and ends outside isn't one outside it.
  const pressedOutside = useRef(false);
  const outside = (e: SyntheticEvent) => e.target === e.currentTarget;
  // The page's shortcuts and its clicks outside a card aren't this dialog's.
  const own = (e: SyntheticEvent) => e.stopPropagation();
  return (
    <dialog
      ref={dialog}
      className="modal"
      aria-labelledby={id}
      onKeyDown={own}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onPointerDown={(e: PointerEvent) => (pressedOutside.current = outside(e))}
      onClick={(e) => {
        own(e);
        if (outside(e) && pressedOutside.current) onClose();
      }}
    >
      <div className="modal-box">
        <header className="modal-header">
          <h2 ref={heading} id={id} tabIndex={-1}>
            {title}
          </h2>
          <button type="button" className="modal-close" aria-label="Close" onClick={onClose}>
            <span aria-hidden="true">×</span>
          </button>
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-footer">{footer}</footer>}
      </div>
    </dialog>
  );
}
